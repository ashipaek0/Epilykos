'use strict';
/**
 * Turns an uploaded backup into a plain SQLite file the restore can check.
 *
 * A backup may arrive gzipped (`.db.gz`). It is expanded into a private staging folder, and the
 * expansion is metered byte by byte against the free-space budget: the size a gzip file claims
 * for itself is never trusted, so a "zip bomb" stops as soon as it outgrows the space we have.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { syncPath } = require('./fsSync');
const { restoreUploadAdmission, statOrNull, sameFile, invalid } = require('./restorePreflight');
const { createRestoreStaging } = require('./restoreStaging');
const { logger } = require('./logger');

const GZIP_MAGIC = [0x1f, 0x8b];
const SMALLEST_SQLITE = 512;   // an SQLite file is at least one 512-byte page

function isGzip(file) {
  const header = Buffer.alloc(2), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header, 0, 2, 0); } finally { fs.closeSync(fd); }
  return header[0] === GZIP_MAGIC[0] && header[1] === GZIP_MAGIC[1];
}

/**
 * Returns `{ filePath, format, cleanup }`: the backup itself when it is already SQLite, or the
 * expanded copy (plus `bytes` and the staging `leaseFd`) when it was gzipped.
 */
async function normalizeRestoreInput(source, db, liveFile, { signal } = {}) {
  signal?.throwIfAborted();
  const before = statOrNull(source);
  if (!before?.isFile() || sameFile(before, statOrNull(liveFile))) throw invalid('Restore requires a separate regular backup file');
  if (!isGzip(source)) return { filePath: source, format: 'sqlite', cleanup() {} };
  if (['-wal', '-shm', '-journal'].some(suffix => statOrNull(source + suffix))) {
    throw invalid('Gzip restore requires a self-contained archive without sidecars');
  }

  const directory = path.dirname(liveFile);
  let job;
  const cleanup = () => {
    if (!job) return;
    try { job.cleanup(); } catch (error) { logger.warn('Restore expansion cleanup deferred: ' + error.message); }
  };

  try {
    job = await createRestoreStaging(directory, { role: 'restore-expand' });
    signal?.throwIfAborted();
    const maximum = restoreUploadAdmission(db, directory, null).maxBytes;
    if (!Number.isSafeInteger(maximum) || maximum < SMALLEST_SQLITE) {
      throw invalid('Not enough usable DATA space to expand the gzip backup', 507);
    }

    const destination = path.join(job.directory, 'expanded.db');
    let received = 0;
    // Counts the expanded bytes as they pass, and stops the moment they would not fit.
    const meter = new Transform({
      transform(chunk, encoding, done) {
        try {
          signal?.throwIfAborted();
          const next = received + chunk.length;
          if (!Number.isSafeInteger(next) || next > maximum) throw invalid('Gzip backup exceeds its admitted expanded size', 507);
          // Check the space for the size we are about to reach (not for the whole ceiling), and
          // never count removing the live database or kept copies as space freed.
          restoreUploadAdmission(db, directory, next, Math.min(received, statOrNull(destination)?.size || 0));
          received = next;
          done(null, chunk);
        } catch (error) { done(error); }
      },
    });
    await pipeline(fs.createReadStream(source), zlib.createGunzip(), meter,
      fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
    signal?.throwIfAborted();

    const after = statOrNull(source);
    if (!sameFile(before, after) || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw invalid('The gzip backup changed during expansion');
    }
    if (received < SMALLEST_SQLITE) throw invalid('Expanded gzip backup is too small for SQLite');
    syncPath(destination);
    return { filePath: destination, format: 'gzip', bytes: received, leaseFd: job.leaseFd, cleanup };
  } catch (error) {
    cleanup();
    if (signal?.aborted || error.restorePreflight) throw error;
    throw invalid('Gzip backup expansion failed: ' + error.message, error.code === 'ENOSPC' ? 507 : 400);
  }
}

module.exports = { normalizeRestoreInput };
