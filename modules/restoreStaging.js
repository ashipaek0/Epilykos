'use strict';
/**
 * Private staging folders for backups, snapshots and restores, kept next to the live database.
 *
 * Each job gets its own hidden folder (`.restore-xxxxxx`, `.backup-owned-xxxxxx`, ...) holding:
 *   - `.owner-lock`  a file the running job holds a Linux file lease on, so another process can
 *                    tell a live job from one left behind by a crash;
 *   - `owner.json`   what kind of job made the folder;
 *   - the job's own files (listed per role below), and an SQLite `scratch` folder.
 *
 * Clean-up is deliberately cautious: a folder is only removed when it is ours, of a known kind,
 * holds only the files that kind of job makes, isn't named by a restore still in progress, and
 * no live job holds its lease. Anything unexpected is left on disk rather than deleted.
 */
const fs = require('node:fs');
const path = require('node:path');
const { acquireFileLease } = require('./maintenanceFileLock');
const { syncPath: sync } = require('./fsSync');
const { logger } = require('./logger');

const PREPARE = /^\.restore-[A-Za-z0-9]{6}$/;
const JOB = /^(?:\.restore-(?:(?:upload|expand)-)?|\.snapshot-owned-|\.backup-owned-)[A-Za-z0-9]{6}$/;
const LOCK = '.owner-lock', OWNER = 'owner.json';
const SQLITE_TEMP_FILE = /^etilqs_[A-Za-z0-9]+$/;   // the names SQLite gives its temporary files on Unix
const onWindows = process.platform === 'win32';

// The kinds of job, the folder prefix each uses and every file it may leave in its folder.
const ROLES = {
  'backup-download': { prefix: '.backup-owned-', files: [LOCK, OWNER, 'energy.db', 'energy.db-wal', 'energy.db-shm', 'energy.db-journal', 'scratch'] },
  'snapshot-capture': { prefix: '.snapshot-owned-', files: [LOCK, OWNER, 'snapshot.db', 'snapshot.db-wal', 'snapshot.db-shm', 'snapshot.db-journal', 'snapshot.db.gz', 'scratch'] },
  'restore-prepare': { prefix: '.restore-', files: [LOCK, OWNER, 'candidate.db', 'candidate.db-wal', 'candidate.db-shm', 'candidate.db-journal', 'scratch'] },
  'restore-expand': { prefix: '.restore-expand-', files: [LOCK, OWNER, 'expanded.db', 'expanded.db-wal', 'expanded.db-shm', 'expanded.db-journal'] },
  'restore-upload': { prefix: '.restore-upload-', files: [LOCK, OWNER, 'input.db', 'input.db-wal', 'input.db-shm', 'input.db-journal'] }
};
// Folder name → kind of job. Checked in this order (`.restore-` alone is the prepare job).
const ROLE_PATTERNS = [
  ['restore-prepare', PREPARE],
  ['restore-upload', /^\.restore-upload-[A-Za-z0-9]{6}$/],
  ['restore-expand', /^\.restore-expand-[A-Za-z0-9]{6}$/],
  ['snapshot-capture', /^\.snapshot-owned-[A-Za-z0-9]{6}$/],
  ['backup-download', /^\.backup-owned-[A-Za-z0-9]{6}$/],
];
function roleOf(job) {
  const name = path.basename(job);
  const match = ROLE_PATTERNS.find(([, pattern]) => pattern.test(name));
  return match ? match[0] : null;
}

/** File details without following links, or null when the file isn't there. */
function stat(file) { try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }

/** The folder's owner.json, when it is small, a plain file and matches the folder's kind; else null. */
function ownerOf(job) {
  const meta = stat(path.join(job, OWNER));
  if (!meta?.isFile() || meta.nlink !== 1 || meta.size > 1024) return null;
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(job, OWNER), 'utf8'));
    return owner?.schema === 1 && owner.kind === roleOf(job) && typeof owner.leased === 'boolean' ? owner : null;
  } catch (_) { return null; }
}
/**
 * Whether a restore in progress still needs this folder. The restore journal names the folder it
 * is swapping in; a journal we can't read or trust protects every folder, to be safe.
 */
function protectedByJournal(root, name) {
  const file = path.join(root, '.restore-transaction.json');
  const info = stat(file);
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1 || info.size > 4096) return true;
  try {
    const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (journal?.schema !== 1 || !['pending', 'confirmed'].includes(journal.phase) || !PREPARE.test(journal.job)
        || ![journal.oldInode, journal.newInode].every(value => typeof value === 'string' && /^[1-9][0-9]{0,39}$/.test(value))
        || journal.oldInode === journal.newInode) return true;
    return journal.job === name;
  } catch (_) { return true; }
}
/**
 * Whether the scratch folder holds only SQLite's own temporary files (or doesn't exist). Anything
 * else in it — an unknown file, a sub-folder — means we don't delete it.
 */
function knownScratch(scratch) {
  const directory = stat(scratch);
  if (!directory) return true;
  if (!directory.isDirectory()) return false;
  return fs.readdirSync(scratch).every(name => {
    const info = stat(path.join(scratch, name));
    return SQLITE_TEMP_FILE.test(name) && info?.isFile() && info.nlink === 1;
  });
}

/** Whether a job folder holds only the files its kind of job makes, each a plain, unlinked file. */
function knownContents(job) {
  const role = roleOf(job);
  const files = ROLES[role]?.files;
  if (!files) return false;
  for (const name of fs.readdirSync(job)) {
    if (!files.includes(name)) return false;   // anything else (an original.db, say) is never removed
    const info = stat(path.join(job, name));
    if (!info) return false;
    if (name === 'scratch') {
      if (!info.isDirectory() || !knownScratch(path.join(job, name))) return false;
      continue;
    }
    // A finished snapshot is hard-linked once into the snapshots folder, so it may have two links.
    const linksAllowed = role === 'snapshot-capture' && name === 'snapshot.db.gz' ? [1, 2] : [1];
    if (!info.isFile() || !linksAllowed.includes(info.nlink)) return false;
  }
  return true;
}

/**
 * Removes a job folder's bookkeeping (scratch folder, lock, owner.json), called by the restore
 * transaction while the job still holds its lease. The owner file goes last, so a crash part-way
 * through still leaves proof of whose folder it was. Older folders without an owner file are left.
 */
function removeRestoreStagingMetadata(job) {
  if (!JOB.test(path.basename(job))) throw new Error('Invalid restore staging directory');
  if (!stat(path.join(job, OWNER))) return;
  if (!ownerOf(job)) throw new Error('Unknown restore staging ownership');
  if (!knownScratch(path.join(job, 'scratch'))) throw new Error('Unknown SQLite scratch contents; preserving files');
  for (const name of ['scratch', LOCK, OWNER]) {
    const file = path.join(job, name), info = stat(file);
    if (!info) continue;
    if (name === LOCK && !onWindows) sync(job);
    if (name === 'scratch') {
      if (!info.isDirectory()) throw new Error('Invalid SQLite scratch directory');
      for (const entry of fs.readdirSync(file)) fs.unlinkSync(path.join(file, entry));
      fs.rmdirSync(file);
    } else {
      if (name === OWNER && !onWindows) sync(job);   // everything else is gone from disk first
      if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid restore ownership file');
      fs.unlinkSync(file);
    }
  }
}

/** Deletes a job folder already checked to be ours: the big files first, then the bookkeeping. */
function removeKnownStaging(job) {
  for (const name of ROLES[roleOf(job)].files.filter(name => ![LOCK, OWNER, 'scratch'].includes(name))) {
    const file = path.join(job, name);
    if (stat(file)) fs.unlinkSync(file);
  }
  removeRestoreStagingMetadata(job);
  fs.rmdirSync(job);
  if (!onWindows) sync(path.dirname(job));
}

/**
 * Makes a new private job folder next to the database and returns
 * `{ directory, leaseFd, release, cleanup }`. On Linux the job holds a lease on its lock file;
 * where leases are required (on an Epilykos box) and can't be had, the job is refused (503).
 */
async function createRestoreStaging(root, { requireLease = Boolean(process.env.EPILYKOS_MAINTENANCE_LOCK), role = 'restore-prepare' } = {}) {
  root = path.resolve(root);
  if (!Object.hasOwn(ROLES, role)) throw new Error('Invalid restore staging role');
  const directory = fs.mkdtempSync(path.join(root, ROLES[role].prefix));
  fs.chmodSync(directory, 0o700);
  let lease, released = false;
  const release = () => { if (!released) { released = true; lease?.release(); } };
  try {
    if (process.platform === 'linux') {
      try { lease = await acquireFileLease(path.join(directory, LOCK), 0, 0o600); }
      catch (error) {
        if (requireLease) throw Object.assign(new Error('Restore staging ownership is unavailable: ' + error.message), { restorePreflight: true, status: 503 });
        logger.warn('Restore staging has no kernel lease; automatic orphan cleanup is disabled for this job: ' + error.message);
      }
    } else if (requireLease) {
      throw Object.assign(new Error('Restore staging requires Linux file leases on this appliance'), { restorePreflight: true, status: 503 });
    }
    if (lease) {
      const held = fs.fstatSync(lease.fd), named = stat(path.join(directory, LOCK));
      if (!named?.isFile() || held.dev !== named.dev || held.ino !== named.ino || held.nlink !== 1) throw new Error('Staging ownership changed during acquisition');
    }
    // Write down whose folder this is, safely on disk, before any of the job's files go in.
    const meta = path.join(directory, OWNER);
    fs.writeFileSync(meta, JSON.stringify({ schema: 1, kind: role, leased: Boolean(lease) }) + '\n', { flag: 'wx', mode: 0o600 });
    if (!onWindows) { sync(meta); sync(directory); sync(root); }
    return {
      directory, leaseFd: lease?.fd,
      release,
      // Removes the folder when the job is done with it. Returns false while a restore still needs it.
      cleanup() {
        try {
          if (protectedByJournal(root, path.basename(directory))) return false;
          if (stat(directory)) {
            if (released) throw new Error('Staging lease was already released; preserving files');
            if (!ownerOf(directory) || !knownContents(directory)) throw new Error('Unknown restore staging contents; preserving files');
            removeKnownStaging(directory);
          }
          return true;
        } finally { release(); }
      }
    };
  } catch (error) {
    lease?.release();
    // Nothing else has used the folder yet, so everything in it is ours to remove.
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    throw error;
  }
}

/**
 * Removes job folders left behind by jobs that died (a crash, a restart). Only on Linux, where a
 * dead job's lease can be taken over: elsewhere we can't tell a dead job from a slow one, and age
 * alone is never a reason to delete. Returns the names of the folders removed.
 */
async function reapRestoreStaging(root, { signal } = {}) {
  if (process.platform !== 'linux') return [];
  root = path.resolve(root);
  if (!stat(root)) return [];
  const removed = []; let scanned = 0;
  for (const name of fs.readdirSync(root).filter(name => JOB.test(name))) {
    if (++scanned % 64 === 0) await new Promise(resolve => setImmediate(resolve));   // let other work run
    if (signal?.aborted) return removed;
    const job = path.join(root, name); let lease;
    try {
      if (stat(job)?.isDirectory() && !protectedByJournal(root, name)) {
        const names = fs.readdirSync(job);
        // A crash during clean-up can leave an empty folder, or one with only its owner file:
        // there's nothing in it to lose.
        if (names.length === 0 || (names.length === 1 && names[0] === OWNER && ownerOf(job)?.leased)) {
          if (names.length) fs.unlinkSync(path.join(job, OWNER));
          fs.rmdirSync(job); sync(root); removed.push(name); continue;
        }
      }
      const lock = stat(path.join(job, LOCK));
      if (!stat(job)?.isDirectory() || !lock?.isFile() || lock.nlink !== 1 || protectedByJournal(root, name) || !ownerOf(job)?.leased || !knownContents(job)) continue;
      // Getting the lease means no live job holds it. Then check everything again: things may
      // have changed while we waited for the lease.
      lease = await acquireFileLease(path.join(job, LOCK), 0, 0o600);
      const held = fs.fstatSync(lease.fd), named = stat(path.join(job, LOCK));
      if (signal?.aborted || !named || held.dev !== named.dev || held.ino !== named.ino || protectedByJournal(root, name) || !ownerOf(job)?.leased || !knownContents(job)) continue;
      removeKnownStaging(job); removed.push(name);
    } catch (error) {
      if (!['LOCK_BUSY', 'ENOENT'].includes(error.code)) logger.warn('Restore staging cleanup skipped ' + name + ': ' + error.message);
    } finally { lease?.release(); }
  }
  return removed;
}
/** Clears dead jobs' folders now and then every hour, under the maintenance lock. Returns a stop function. */
function startRestoreStagingCleanup(root) {
  if (process.platform !== 'linux') return async () => {};
  const controller = new AbortController(); let running;
  const tick = () => {
    if (controller.signal.aborted || running) return;
    running = require('./maintenanceLock').withLock('maintenance', () => reapRestoreStaging(root, { signal: controller.signal }), { allowPendingOsUpdate: true })
      .catch(error => logger.warn('Restore staging cleanup deferred: ' + error.message))
      .finally(() => { running = null; });
  };
  tick();
  const timer = setInterval(tick, 60 * 60 * 1000); timer.unref();
  return async () => { controller.abort(); clearInterval(timer); await running; };
}
module.exports = { createRestoreStaging, reapRestoreStaging, removeRestoreStagingMetadata, startRestoreStagingCleanup };
