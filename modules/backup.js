'use strict';
/**
 * Backups, restores and the daily snapshots.
 *
 *   backupDatabase       streams a consistent copy of the database to the browser
 *   restoreDatabase      replaces the live database with a backup, safely (see below)
 *   snapshot scheduler   a compressed copy every day into data/snapshots, kept for a while
 *
 * All of these take the "maintenance" lock, so only one runs at a time (and none during an update).
 *
 * A restore goes: expand the file if gzipped → check it → ask for its passphrase if it has one →
 * prepare a migrated private copy → pause polling → close the live database → swap the files
 * (restoreTransaction.js) → reopen → check → confirm. If anything fails after the swap, the
 * original database is put back and the app carries on as before.
 */
const { logger } = require('./logger');
const fs = require('fs');
const path = require('path');
const { getDb, DB_PATH, openPreparedDatabase, flushMetrics, setConfig } = require('./database');
const { setupMqtt, mqttClients } = require('./mqtt');
const { acquireLock } = require('./maintenanceLock');
const { emitEvent } = require('./notifications/events');
const { createBackupSnapshot } = require('./sqliteSnapshot');
const { prepareRestore } = require('./restorePreparation');
const { createRestoreStaging, reapRestoreStaging } = require('./restoreStaging');
const { beginRestoreSwap, recoverRestore, recoveryError } = require('./restoreTransaction');
const databaseWork = require('./databaseWork');
const backupSecrets = require('./backupSecrets');

const MAINTENANCE_TIMEOUT_MS = 5000;
const SNAPSHOT_DIR = path.join(path.dirname(DB_PATH), 'snapshots');

/** The file-lease handles of these lock holders, for child processes that must keep them alive. */
function leaseFdsOf(...holders) {
  return holders.filter(holder => holder && holder.leaseFd !== undefined).map(holder => holder.leaseFd);
}

/**
 * Checkpoint WAL so the main DB file is self-consistent.
 * Swallows errors — caller decides what to do with a corrupt DB.
 */
function checkpointWal() {
  try {
    const db = getDb();
    // TRUNCATE fully checkpoints and resets the WAL to 0 bytes
    db.pragma('wal_checkpoint(TRUNCATE)');
    return true;
  } catch (err) {
    logger.warn('Backup: WAL checkpoint failed:', err.message);
    return false;
  }
}

// At most two downloads at once: each keeps a full copy of the database on disk until the browser
// has it. Making the copy takes the maintenance lock; sending it doesn't.
const MAX_BACKUP_DOWNLOADS = 2;
let activeDownloads = 0;

/**
 * Sends a backup as a download. With `passphrase`, the saved passwords in the copy are locked with
 * it (so the backup can be restored on another box); without, they stay locked to this box's key.
 */
async function backupDatabase(res, { passphrase } = {}) {
  if (activeDownloads >= MAX_BACKUP_DOWNLOADS) {
    return res.status(503).json({ error: 'Two backup downloads are already active. Finish or cancel one before trying again.' });
  }
  activeDownloads++;
  const controller = new AbortController();
  const disconnect = () => controller.abort(new Error('Backup download disconnected'));
  res.once('close', disconnect);
  if (res.destroyed) disconnect();
  let release, job, handedOff = false, cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    res.removeListener('close', disconnect);
    if (job) {
      try { if (!job.cleanup()) logger.warn('Backup: staging retained for restore recovery'); }
      catch (error) { logger.warn('Backup: staging cleanup deferred: ' + error.message); }
    }
    activeDownloads--;
  };
  try {
    release = await acquireLock('maintenance', { timeoutMs: MAINTENANCE_TIMEOUT_MS, allowPendingOsUpdate: true });
    controller.signal.throwIfAborted();
    await reapRestoreStaging(path.dirname(DB_PATH), { signal: controller.signal });
    controller.signal.throwIfAborted();
    job = await createRestoreStaging(path.dirname(DB_PATH), { role: 'backup-download' });
    controller.signal.throwIfAborted();
    const tmpPath = path.join(job.directory, 'energy.db'), scratch = path.join(job.directory, 'scratch');
    fs.mkdirSync(scratch, { mode: 0o700 });
    try { flushMetrics(); } catch (e) { logger.warn(`Backup: metric flush failed: ${e.message}`); }
    await createBackupSnapshot(getDb(), tmpPath, { signal: controller.signal, scratch, leaseFds: leaseFdsOf(job, release) });
    fs.chmodSync(tmpPath, 0o600);
    // With a passphrase, the copy's saved passwords are locked with it instead of this box's key.
    if (passphrase) { await backupSecrets.protect(tmpPath, passphrase); controller.signal.throwIfAborted(); }
    // The copy is finished and private to this download, so the lock can go now: holding it while a
    // slow browser downloads would block restores and snapshots for as long. The copy's own folder
    // stays held until the download ends.
    release(); release = null;
    res.download(tmpPath, `energy-dashboard-backup-${Date.now()}.db`, { dotfiles: 'allow' }, (err) => {
      if (cleaned) return;
      cleanup();
      if (err) {
        logger.error('Backup download error:', err);
        if (!res.headersSent && !res.destroyed) res.status(500).json({ error: 'Backup download failed' });
      }
      else { try { setConfig('backup_downloaded_at', new Date().toISOString()); } catch (e) { logger.warn('Cannot record backup download: ' + e.message); } }
    });
    handedOff = true;
  } catch (err) {
    if (!controller.signal.aborted) {
      if (err.code === 'LOCK_BUSY') {
        logger.info('Backup deferred: maintenance is already running');
        if (!res.headersSent) res.status(503).json({ error: 'A snapshot, backup or restore is already running. Wait for it to finish, then try again.' });
      } else if (err.code === 'PASSPHRASE_INVALID') {
        if (!res.headersSent) res.status(400).json({ error: err.message });
      } else {
        logger.error('Backup failed:', err);
        if (!res.headersSent) res.status(err.code === 'INSUFFICIENT_STORAGE' ? 507 : 500).json({ error: 'Backup failed: ' + err.message });
      }
    }
  } finally {
    if (release) release();
    if (!handedOff) cleanup();
  }
}

/** The restore, for a caller already holding the maintenance lock. */
async function restoreDatabaseUnlocked(filePath, lifecycle, options) {
  const input = await require('./restoreInput').normalizeRestoreInput(filePath, getDb(), DB_PATH, options);
  let prepared;
  try {
    // A backup made with a passphrase asks for it before anything else happens.
    const marker = backupSecrets.inspect(input.filePath);
    let passphrase;
    if (marker) {
      if (!options.askPassphrase) throw Object.assign(new Error('This backup\'s saved passwords are protected by a passphrase. Restore it from Settings → Backup and restore, where you can enter it.'), { status: 400, restorePreflight: true });
      passphrase = await options.askPassphrase(marker);   // a string, or null to restore without the saved passwords
      options.signal?.throwIfAborted();
    }
    prepared = await prepareRestore(input.filePath, getDb(), DB_PATH, { ...options, leaseFds: [...options.leaseFds, ...leaseFdsOf(input)] });
    // The candidate is a private copy: lock its secrets with this box's key before it can be selected.
    if (marker) await backupSecrets.unlock(prepared.filePath, marker, passphrase);
    return restorePreparedDatabaseUnlocked(prepared.filePath, lifecycle, options);
  } finally { prepared?.cleanup(); input.cleanup(); }
}

/** Disconnects MQTT and Home Assistant publishing, which keep working on the database we are replacing. */
function stopRestoreMqtt() {
  for (const client of mqttClients.values()) {
    client.removeAllListeners('message');
    try { client.end(true); } catch (_) { /* already closed */ }
  }
  mqttClients.clear();
  require('./haDiscoveryService').stop();
}

/** Calls a pause/resume hook. They must be synchronous: nothing may run between them and the swap. */
function lifecycleCall(lifecycle, name) {
  const result = lifecycle[name]?.();
  if (result && typeof result.then === 'function') throw new Error('Restore runtime hooks must be synchronous');
}

/**
 * Pauses the app and closes the live database cleanly, then swaps in the prepared copy. If the
 * live database can't be closed cleanly, nothing is swapped and the app resumes.
 */
function restorePreparedDatabaseUnlocked(filePath, lifecycle, options) {
  const original = getDb();
  // No awaits from here on: the whole app shares one database connection on this thread, so as
  // long as we don't yield, nothing else can touch the database mid-swap.
  try {
    options.signal?.throwIfAborted();
    lifecycleCall({ beforeActivate: () => options.beforeActivate?.({ liveFile: DB_PATH, preparedFile: filePath }) }, 'beforeActivate');
    databaseWork.run(() => lifecycleCall(lifecycle, 'pause'));
    flushMetrics();
    // Leaving WAL mode folds everything into the main file (and fails if anything is still reading),
    // so the original is one complete file before it is moved aside.
    if (original.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') throw new Error('Cannot checkpoint the live database');
    original.close();
  } catch (error) {
    if (original.open) { try { original.pragma('journal_mode = WAL'); } catch (_) { /* stays as it is */ } }
    try { databaseWork.run(() => lifecycleCall(lifecycle, 'resume')); }
    catch (resumeError) { throw recoveryError(resumeError); }
    throw Object.assign(new Error('Restore cannot quiesce the live database: ' + error.message), {
      restorePreflight: true, status: error.code === 'SQLITE_BUSY' ? 409 : 500
    });
  }
  databaseWork.retire();
  return databaseWork.run(() => activatePreparedDatabase(filePath, lifecycle, options));
}

/**
 * The swap itself: move the files, open the new database, restart what uses it, prove it works,
 * then confirm. Any failure puts the original back and reopens it.
 */
function activatePreparedDatabase(filePath, lifecycle, options) {
  let transaction;
  try {
    stopRestoreMqtt();
    transaction = beginRestoreSwap(DB_PATH, filePath);
    openPreparedDatabase();
    setupMqtt();
    require('./haDiscoveryService').start();
    lifecycleCall(lifecycle, 'resume');
    lifecycleCall(options, 'afterActivate');
    // Prove the new database works, and get it safely onto disk, before confirming.
    const restoredDb = getDb();
    restoredDb.prepare('SELECT 1 FROM metrics LIMIT 1').get();
    const synchronous = restoredDb.pragma('synchronous', { simple: true });
    restoredDb.pragma('synchronous = FULL');
    const check = restoredDb.pragma('wal_checkpoint(TRUNCATE)');
    if (check[0].busy) throw new Error('Restored database checkpoint is busy');
    restoredDb.pragma('synchronous = ' + synchronous);
    const result = transaction.commit();
    if (result.cleanupPending) logger.warn('Restore confirmed; old-file cleanup will retry on startup');
    return { success: true };
  } catch (error) {
    try { lifecycleCall(lifecycle, 'pause'); } catch (pauseError) { logger.warn('Restore: runtime pause failed:', pauseError.message); }
    try { if (getDb().open) getDb().close(); } catch (_) { /* already closed */ }
    stopRestoreMqtt();
    databaseWork.retire();
    return databaseWork.run(() => {
      try {
        if (transaction) transaction.rollback();
        else recoverRestore(DB_PATH);
        openPreparedDatabase();
        setupMqtt();
        require('./haDiscoveryService').start();
        lifecycleCall(lifecycle, 'resume');
      } catch (recovery) {
        try { if (getDb().open) getDb().close(); } catch (_) { /* already closed */ }
        databaseWork.retire();
        throw recoveryError(recovery);
      }
      throw new Error('Restore failed, original database restored. ' + error.message);
    });
  }
}

/**
 * Restores `filePath` over the live database. `lifecycle.pause/resume` stop and restart polling;
 * `maintenanceLease` is passed when the caller already holds the lock (the upload manager does).
 */
async function restoreDatabase(filePath, { lifecycle = {}, signal, maintenanceLease, leaseFds = [], beforeActivate, afterActivate, askPassphrase } = {}) {
  const release = maintenanceLease || await acquireLock('maintenance', { timeoutMs: MAINTENANCE_TIMEOUT_MS });
  try {
    return await restoreDatabaseUnlocked(filePath, lifecycle, {
      signal, beforeActivate, afterActivate, askPassphrase, leaseFds: [...leaseFds, ...leaseFdsOf(release)],
    });
  } finally { databaseWork.refresh(); if (!maintenanceLease) release(); }
}

// ── Daily Snapshot Scheduler ──────────────────────────────────────

let snapshotInterval = null, snapshotScheduler = null;
const snapshotFiles = require('./compressedSnapshots');
function getSnapshots() { return snapshotFiles.getSnapshots(SNAPSHOT_DIR); }
/** Starts the daily snapshot: checked every minute, taken when one is due and the app is healthy. */
function startSnapshotScheduler() {
  if (snapshotScheduler) return;
  snapshotScheduler = require('./snapshotScheduler').createSnapshotScheduler({
    stateFile: path.join(path.dirname(DB_PATH), '.snapshot-retry.json'),
    latest: () => getSnapshots().find(s => s.managed) || null,
    healthy() { try { require('../routes/health').checkHealth(); return true; } catch (_) { return false; } },
    acquire: () => acquireLock('maintenance', { timeoutMs: 0, allowPendingOsUpdate: true }),
    async run(release, signal) {
      flushMetrics();
      const result = await snapshotFiles.createCompressedSnapshot(getDb(), SNAPSHOT_DIR, { signal, leaseFds: leaseFdsOf(release) });
      logger.info('Snapshot: created ' + result.name);
      return result;
    },
    warn(type, message) { logger.warn(message); emitEvent(type, { message }); }
  });
  const tick = () => databaseWork.run(() => snapshotScheduler?.tick());
  tick();
  snapshotInterval = setInterval(tick, 60000);
  snapshotInterval.unref();
}
async function stopSnapshotScheduler() {
  clearInterval(snapshotInterval); snapshotInterval = null;
  const scheduler = snapshotScheduler;
  if (scheduler) await scheduler.stop();
  if (snapshotScheduler === scheduler) snapshotScheduler = null;
}
// Newest verified snapshot, and a fresh one on request (used by the remote backup).
function latestManagedSnapshot() { return getSnapshots().find(s => s.managed && s.format === 'gzip') || null; }
async function snapshotNow() {
  const release = await acquireLock('maintenance', { timeoutMs: MAINTENANCE_TIMEOUT_MS, allowPendingOsUpdate: true });
  try {
    flushMetrics();
    const result = await snapshotFiles.createCompressedSnapshot(getDb(), SNAPSHOT_DIR, { leaseFds: leaseFdsOf(release) });
    logger.info('Snapshot: created ' + result.name + ' for a remote backup');
    return { name: result.name, path: result.path, size: result.size, time: Date.now() };
  } finally { release(); }
}
function snapshotStatus() { return snapshotScheduler?.status() || { phase: 'stopped', overdue: false, error: null }; }

// ── Snapshot API ──────────────────────────────────────────────────

/** The snapshots for Settings → Backup and restore, newest first. */
function listSnapshots() {
  return getSnapshots().map(s => ({
    name: s.name,
    time: new Date(s.time).toISOString(),
    size: s.size,
    format: s.format
  }));
}

async function restoreFromSnapshot(snapshotName, options) {
  const snaps = getSnapshots();
  const match = snaps.find(s => s.name === snapshotName);
  if (!match) throw new Error(`Snapshot "${snapshotName}" not found`);
  return restoreDatabase(match.path, options);
}

module.exports = { backupDatabase, restoreDatabase, startSnapshotScheduler, stopSnapshotScheduler, listSnapshots, restoreFromSnapshot, checkpointWal, snapshotStatus, latestManagedSnapshot, snapshotNow };
