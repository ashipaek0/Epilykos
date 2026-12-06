'use strict';
/**
 * Restoring a backup through the browser, from upload to swap.
 *
 * The browser sends the backup in 4 MiB chunks (so a big file survives a flaky connection and the
 * server never holds it all in memory). When the last chunk arrives, the restore runs: checks,
 * an optional passphrase for saved passwords, preparation, then the swap (backup.restoreDatabase).
 *
 * Only one restore runs at a time, under the maintenance lock. Its progress is written to a small
 * status file, so after a restart the page can still say how it ended. A restore left idle
 * (no chunk for a minute, no passphrase for five) is cancelled and the original is kept.
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getDb, DB_PATH } = require('./database');
const databaseWork = require('./databaseWork');
const { acquireLock } = require('./maintenanceLock');
const { createRestoreStaging, reapRestoreStaging } = require('./restoreStaging');
const { restoreUploadAdmission } = require('./restorePreflight');
const { restoreDatabase } = require('./backup');
const { logger } = require('./logger');
const backupSecrets = require('./backupSecrets');
const { syncPath: sync } = require('./fsSync');

const CHUNK_BYTES = 4 * 1024 * 1024;
const STATUS_MAX_BYTES = 8192;
// Where a restore can be. "selected" = the backup is now the live database; "recovered" = the
// restore was undone and the original is back; "unknown" = we couldn't tell after a restart.
const PHASES = new Set(['uploading', 'passphrase', 'preparing', 'activating', 'recovering', 'selected', 'recovered', 'failed', 'cancelled', 'unknown']);

/** An error with the HTTP status the route should answer with. */
function problem(status, message) { return Object.assign(new Error(message), { status }); }

/** A file's identity (device + inode), as strings so it can be saved in the status file. */
function identity(file) {
  const info = fs.statSync(file, { bigint: true });
  return { dev: info.dev.toString(), ino: info.ino.toString() };
}
function same(a, b) { return a && b && a.dev === b.dev && a.ino === b.ino; }

/** Reads the status file left by the last restore, or null. Throws when it isn't trustworthy. */
function readStatusFile(statusFile) {
  const info = fs.lstatSync(statusFile);
  if (!info.isFile() || info.nlink !== 1 || info.size > STATUS_MAX_BYTES) throw new Error('Unknown restore status file');
  const record = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  const valid = record.schema === 1 && /^[0-9a-f-]{36}$/.test(record.id) && PHASES.has(record.phase)
    && Number.isSafeInteger(record.bytes) && Number.isSafeInteger(record.received)
    && record.bytes >= 1 && record.received >= 0 && record.received <= record.bytes
    && (record.name === undefined || (typeof record.name === 'string' && record.name.length <= 160));
  if (!valid) throw new Error('Invalid restore status');
  return record;
}

/**
 * The restore manager used by routes/restoreUploads.js. Options are there for the tests:
 * `restore` (the swap itself), `captureSession` / `restoreSession` (keep the person signed in
 * across the swap, since the session store lives in the database being replaced), `onFatal`
 * (a restore that needs recovery stops the server), and the idle timeouts.
 */
function createRestoreUploadManager({ directory = path.dirname(DB_PATH), liveFile = DB_PATH, lifecycle = {},
  captureSession = () => null, restoreSession = () => {}, onFatal = () => {},
  idleMs = 60000, passphraseMs = 5 * 60000, restore = restoreDatabase } = {}) {
  directory = path.resolve(directory); liveFile = path.resolve(liveFile);
  const statusFile = path.join(directory, '.restore-upload-status.json');
  let active = null;   // the restore in progress: { record, staging, release, file, controller, ... }
  let last = null;     // the latest status record, also kept after the restore ends
  let closed = false;

  /** Saves a status record: written to a temporary file, then renamed over the old one. */
  function persist(record) {
    const bytes = JSON.stringify(record) + '\n';
    if (Buffer.byteLength(bytes) > STATUS_MAX_BYTES) throw new Error('Restore status is too large');
    const temporary = statusFile + '.tmp';
    // A left-over temporary file is removed only when it is a small plain file: anything else
    // (a link put there, say) is refused rather than written through.
    try {
      const info = fs.lstatSync(temporary);
      if (!info.isFile() || info.nlink !== 1 || info.size > STATUS_MAX_BYTES) throw new Error('Unknown restore status temporary file');
      fs.unlinkSync(temporary);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    sync(temporary); fs.renameSync(temporary, statusFile);
    if (process.platform !== 'win32') sync(directory);
  }
  /** Moves a restore to its next phase and saves the status. */
  function update(job, phase, extra = {}) {
    Object.assign(job.record, extra, { phase, updatedAt: new Date().toISOString() });
    last = job.record; persist(last);
  }
  /** What the browser is told: the status without file identities or session details. */
  function publicStatus(record) {
    if (!record) return null;
    const { id, phase, bytes, received, name, createdAt, updatedAt, error } = record;
    return { id, phase, bytes, received, name, createdAt, updatedAt, error, chunkBytes: CHUNK_BYTES };
  }
  // After a restart: settle the status of a restore that was running when the server stopped.
  // Mid-swap, the live database's identity tells which file won; earlier, nothing was changed.
  try {
    const record = readStatusFile(statusFile);
    last = record;
    if (['activating', 'recovering'].includes(record.phase)) {
      const selected = identity(liveFile);
      record.phase = same(selected, record.prepared) ? 'selected' : same(selected, record.original) ? 'recovered' : 'unknown';
      record.error = record.phase === 'unknown' ? 'Selected database identity could not be matched; inspect restore recovery before retrying.' : undefined;
      record.updatedAt = new Date().toISOString(); persist(record);
    } else if (['uploading', 'passphrase', 'preparing'].includes(record.phase)) {
      record.phase = 'failed'; record.error = 'Restore was interrupted before activation. The original database was retained.';
      record.updatedAt = new Date().toISOString(); persist(record);
    }
  } catch (error) { if (error.code !== 'ENOENT') logger.warn('Restore upload status unavailable: ' + error.message); }

  /** The restore with this id (the latest one; ids from earlier restores are not found). */
  function find(id) {
    if (!last || (id !== undefined && id !== last.id)) throw problem(404, 'Restore upload was not found');
    return last;
  }
  /** Ends a restore: saves its outcome, removes its staging folder and frees the lock. */
  function finish(job, phase, error) {
    if (job.finished) return;
    job.finished = true; clearTimeout(job.timer);
    try { update(job, phase, { error: error ? String(error.message || error).slice(0, 512) : undefined }); }
    catch (failure) { logger.warn('Restore result persistence failed: ' + failure.message); }
    finally {
      try { job.staging.cleanup(); } catch (failure) { logger.warn('Restore upload cleanup deferred: ' + failure.message); }
      job.release(); if (active === job) active = null;
    }
  }
  /** (Re)starts the idle timer: a restore with no activity for `ms` is cancelled. */
  function armIdle(job, ms = idleMs) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => { cancel(job.record.id).catch(error => logger.warn('Restore expiry: ' + error.message)); }, ms);
    job.timer.unref();
  }
  // A backup made with a passphrase waits here, after the upload, for the person to type it (or to
  // restore without the saved passwords). The passphrase is kept in memory only, never saved.
  function askPassphrase(job, marker) {
    return new Promise((resolve, reject) => {
      job.waiting = { marker, resolve, reject, checking: false };
      job.controller.signal.addEventListener('abort', () => reject(job.controller.signal.reason), { once: true });
      update(job, 'passphrase', { error: undefined });
      armIdle(job, passphraseMs);
    });
  }
  /** The passphrase from the browser (or `skip: true` to restore without saved passwords). */
  async function passphrase(id, { passphrase: text, skip } = {}) {
    const record = find(id), job = active, waiting = job && job.record === record ? job.waiting : null;
    if (!waiting || record.phase !== 'passphrase') throw problem(409, 'This restore is not waiting for a passphrase');
    if (waiting.checking) throw problem(409, 'The passphrase is already being checked');
    let value = null;
    if (skip !== true) {
      waiting.checking = true;
      try { await backupSecrets.verify(waiting.marker, text); value = text; }
      catch (error) {
        armIdle(job, passphraseMs);
        if (error.code === 'PASSPHRASE_WRONG') update(job, 'passphrase', { error: error.message });
        throw error.status ? error : problem(400, error.message);
      } finally { waiting.checking = false; }
    }
    job.waiting = null; clearTimeout(job.timer);
    update(job, 'preparing', { error: undefined });
    waiting.resolve(value);
    return publicStatus(job.record);
  }
  /** Starts a restore: takes the lock, checks the space for `bytes` and makes an empty file to fill. */
  async function create({ bytes, name, sessionId } = {}) {
    if (closed) throw problem(503, 'Restore uploads are stopping');
    if (active) throw problem(409, 'A restore upload is already active');
    if (!Number.isSafeInteger(bytes) || bytes < 1) throw problem(400, 'Invalid restore upload size');
    const reservation = {};   // holds the slot while we wait for the lock, so a second start is refused
    active = reservation;
    let release, staging;
    try {
      release = await acquireLock('maintenance', { timeoutMs: 5000 });
      if (closed) throw problem(503, 'Restore uploads are stopping');
      await reapRestoreStaging(directory);
      restoreUploadAdmission(getDb(), directory, bytes);
      staging = await createRestoreStaging(directory, { role: 'restore-upload' });
      const file = path.join(staging.directory, 'input.db');
      fs.closeSync(fs.openSync(file, 'wx', 0o600));
      const now = new Date().toISOString();
      const job = { staging, release, file, sessionId, controller: new AbortController(), record: {
        schema: 1, id: randomUUID(), phase: 'uploading', bytes, received: 0,
        name: typeof name === 'string' ? path.basename(name).slice(0, 160) : 'backup.db', createdAt: now, updatedAt: now
      } };
      update(job, 'uploading');
      active = job;
      armIdle(job);
      return publicStatus(job.record);
    } catch (error) {
      try { staging?.cleanup(); } finally { release?.(); if (active === reservation) active = null; }
      throw error;
    }
  }
  /** Runs the restore once the whole file has arrived. Never throws: the outcome goes in the status. */
  async function prepare(job) {
    let savedSession;
    try {
      await restore(job.file, {
        lifecycle, signal: job.controller.signal, maintenanceLease: job.release,
        leaseFds: job.staging.leaseFd === undefined ? [] : [job.staging.leaseFd],
        askPassphrase: marker => askPassphrase(job, marker),
        beforeActivate({ liveFile: live, preparedFile }) {
          job.controller.signal.throwIfAborted();
          savedSession = captureSession(job.sessionId);
          // Nothing has been swapped yet. This status is for the page only: if the swap is
          // interrupted, the restore journal (restoreTransaction.js) is what puts things right.
          update(job, 'activating', { original: identity(live), prepared: identity(preparedFile) });
        },
        afterActivate() { restoreSession(savedSession); }
      });
      finish(job, 'selected');
    } catch (error) {
      // A file that is not a database is found while it is checked, before anything is swapped.
      const notBackup = !error.restoreRecoveryRequired && /^SQLITE_(NOTADB|CORRUPT)/.test(String(error.code || ''));
      finish(job, error.restoreRecoveryRequired ? 'recovering' : job.controller.signal.aborted ? 'cancelled' : 'failed',
        notBackup ? new Error('That file is not an Epilykos backup, or it is damaged. Nothing was changed.') : error);
      if (error.restoreRecoveryRequired) onFatal(error);
    }
  }
  /** Writes one chunk at its place in the file, checking its length and the free space as it goes. */
  async function receiveChunk(job, stream, length) {
    const expected = Math.min(CHUNK_BYTES, job.record.bytes - job.record.received), offset = job.record.received;
    let handle, count = 0;
    const abort = () => stream.destroy(job.controller.signal.reason);
    try {
      if (length !== undefined && length !== expected) throw problem(400, 'Incorrect restore chunk length');
      handle = await fs.promises.open(job.file, 'r+');
      job.controller.signal.addEventListener('abort', abort, { once: true });
      job.controller.signal.throwIfAborted(); armIdle(job);
      for await (const chunk of stream) {
        job.controller.signal.throwIfAborted();
        if (count + chunk.length > expected) throw problem(400, 'Restore chunk exceeds its declared length');
        restoreUploadAdmission(getDb(), directory, job.record.bytes, offset + count);
        let written = 0;
        while (written < chunk.length) {
          const result = await handle.write(chunk, written, chunk.length - written, offset + count + written);
          if (!result.bytesWritten) throw new Error('Restore upload write made no progress');
          written += result.bytesWritten;
        }
        count += chunk.length; armIdle(job);
      }
      if (count !== expected) throw problem(400, 'Restore chunk ended before its declared length');
      job.controller.signal.throwIfAborted();
      await handle.sync(); await handle.close(); handle = null;
      update(job, 'uploading', { received: offset + count });
      if (job.record.received === job.record.bytes) {   // the last chunk: start the restore
        clearTimeout(job.timer); update(job, 'preparing');
        job.preparation = databaseWork.run(() => prepare(job));
      } else armIdle(job);
      return publicStatus(job.record);
    } catch (error) {
      if (handle) { await handle.close(); handle = null; }
      finish(job, job.controller.signal.aborted ? 'cancelled' : 'failed', error);
      throw error;
    } finally { job.controller.signal.removeEventListener('abort', abort); if (handle) await handle.close(); job.busy = false; }
  }
  /** Accepts the next chunk. Chunks come one at a time, in order. */
  function receive(id, offset, stream, length) {
    const record = find(id), job = active;
    if (!job || job.record !== record || record.phase !== 'uploading' || job.busy) return Promise.reject(problem(409, 'Restore upload is not ready for a chunk'));
    if (!Number.isSafeInteger(offset) || offset !== record.received) return Promise.reject(problem(409, 'Restore chunk offset does not match accepted bytes'));
    job.busy = true;
    job.chunk = receiveChunk(job, stream, length);
    return job.chunk;
  }
  /** Cancels a restore. Once the swap has started it can't be cancelled (409). */
  async function cancel(id) {
    const record = find(id), job = active;
    if (!job || job.record !== record) return publicStatus(record);
    if (record.phase === 'activating') throw problem(409, 'Restore activation is already in progress');
    job.controller.abort(problem(400, 'Restore upload cancelled'));
    await job.chunk?.catch(() => {}); await job.preparation;
    finish(job, 'cancelled');
    return publicStatus(job.record);
  }
  return {
    create, receive, cancel, passphrase,
    status(id) { return id === undefined && !last ? null : publicStatus(find(id)); },
    capacity() { return { ...restoreUploadAdmission(getDb(), directory, null), chunkBytes: CHUNK_BYTES }; },
    async close() { closed = true; if (active?.record) await cancel(active.record.id); }
  };
}
module.exports = { createRestoreUploadManager, CHUNK_BYTES };
