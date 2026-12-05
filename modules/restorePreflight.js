'use strict';
/**
 * Restore checks that run before anything is replaced: is the uploaded file a real, separate,
 * self-contained SQLite backup, and is there enough free disk for the restore to finish and to
 * be rolled back if it fails?
 *
 * Every error thrown here carries `restorePreflight: true` and an HTTP status (400 for a bad
 * file, 507 for not enough space), so the routes can answer without guessing.
 */
const fs = require('node:fs');
const path = require('node:path');
const host = require('./hostActions');
const { readSpace } = require('./storageStatus');
const { inspectSqliteFile } = require('./sqliteCheck');

const MiB = 1024 * 1024;
const SIDECARS = ['-wal', '-shm', '-journal'];   // files SQLite keeps next to a database
const HEADROOM = 32 * MiB;                         // slack for SQLite's own temporary files

/** An error the restore routes pass straight to the browser. */
function invalid(message, status = 400) {
  return Object.assign(new Error(message), { restorePreflight: true, status });
}

/** File details without following links, or null when the file isn't there. */
function statOrNull(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** Whether two stat results are the very same file (not just the same name). */
function sameFile(a, b) { return Boolean(a && b && a.dev === b.dev && a.ino === b.ino); }

/** How many bytes the live database takes up now. */
function liveDatabaseBytes(db) {
  return db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true });
}

/**
 * Free bytes we may use. On an Epilykos box (or under the maintenance lock) a floor is kept free
 * for updates and repairs, so a restore can never fill the disk to the brim.
 */
function usableSpace(directory) {
  const space = readSpace(directory);
  if (!space.available) return { known: false, bytes: -1 };
  const appliance = Boolean(process.env.EPILYKOS_MAINTENANCE_LOCK) || host.available();
  const floor = appliance ? space.maintenance_floor_bytes : 0;
  return { known: true, bytes: space.available_bytes - floor };
}

/**
 * A space check for restoring a backup of `candidateBytes`, to call before and during the work.
 * The peak need is: the live database (kept as the rollback copy) + the restored copy + room for
 * a migration of it + headroom. Freeing the live database is never counted as space gained.
 */
function restoreBudget(db, candidateBytes, directory) {
  return () => {
    const currentBytes = liveDatabaseBytes(db);
    const peak = currentBytes + 2 * candidateBytes + HEADROOM;
    if (![currentBytes, candidateBytes, peak].every(Number.isSafeInteger) || currentBytes < 0 || candidateBytes <= 0) {
      throw invalid('Cannot determine a safe restore allocation');
    }
    const usable = usableSpace(directory);
    if (!usable.known || usable.bytes < peak) {
      throw invalid('Not enough usable DATA space for restore, rollback and migration allowance', 507);
    }
  };
}

/**
 * The same budget while the backup is still uploading. Each byte of the upload needs about three
 * bytes of disk in the end (the upload, the restored copy, its migration), less what has already
 * arrived. Returns `maxBytes`, the largest backup that could fit at all.
 */
function restoreUploadAdmission(db, directory, declaredBytes, received = 0) {
  const currentBytes = liveDatabaseBytes(db);
  const usableTotal = usableSpace(directory);
  const usable = usableTotal.known ? usableTotal.bytes - currentBytes - HEADROOM : -1;
  const maxBytes = Math.max(0, Math.floor(usable / 3));
  if (!Number.isSafeInteger(currentBytes) || currentBytes < 0) throw invalid('Cannot determine live database allocation');

  if (declaredBytes !== null) {
    const sizesMakeSense = Number.isSafeInteger(declaredBytes) && declaredBytes >= 1
      && Number.isSafeInteger(received) && received >= 0 && received <= declaredBytes;
    if (!sizesMakeSense) throw invalid('Invalid restore upload size');

    const required = 3 * declaredBytes - received;
    if (!Number.isSafeInteger(required) || usable < required) {
      const gib = bytes => (Math.max(0, bytes) / 1024 ** 3).toFixed(1) + ' GiB';
      throw invalid('Not enough usable DATA space for the upload, rollback and migration allowance'
        + ` (this ${gib(declaredBytes)} backup needs about ${gib(required)} free, ${gib(usable)} is usable).`
        + ' If the backup is much larger than the data in it, compact the database it came from first.', 507);
    }
  }
  return { maxBytes };
}

/**
 * Checks an uploaded backup before it is used: a regular file, not the live database, with no
 * SQLite side files, that opens as a sound SQLite database and doesn't change while we look.
 */
async function restorePreflight(file, db, liveFile, { signal, leaseFds = [] } = {}) {
  signal?.throwIfAborted();
  const before = statOrNull(file);
  if (!before?.isFile() || before.size < 512 || sameFile(before, statOrNull(liveFile))) {
    throw invalid('Restore requires a separate regular SQLite backup file');
  }
  if (SIDECARS.some(suffix => statOrNull(file + suffix))) {
    throw invalid('Restore requires a self-contained backup without WAL, SHM or journal sidecars');
  }

  const checkSpace = restoreBudget(db, before.size, path.dirname(liveFile));
  checkSpace();
  try {
    const result = await inspectSqliteFile(file, { signal, checkSpace, restore: true, leaseFds });
    const after = statOrNull(file);
    const unchanged = sameFile(before, after) && before.size === after.size && before.mtimeMs === after.mtimeMs;
    if (!unchanged || result.bytes !== before.size) {
      throw invalid('The backup changed during validation or has an inconsistent file size');
    }
    checkSpace();
    return result;
  } catch (error) {
    if (error.restorePreflight || signal?.aborted) throw error;
    throw invalid('Restore backup validation failed: ' + error.message);
  } finally {
    removeEmptySidecars(file);
  }
}

/**
 * Opening a backup read-only can leave empty WAL/SHM files beside it. Remove them, but only when
 * they are empty: a non-empty one holds data and is left alone. (The checker has exited by now.)
 */
function removeEmptySidecars(file) {
  const wal = statOrNull(file + '-wal'), journal = statOrNull(file + '-journal');
  const empty = info => !info || (info.isFile() && info.size === 0);
  if (!empty(wal) || !empty(journal)) return;
  for (const suffix of SIDECARS) {
    if (statOrNull(file + suffix)?.isFile()) fs.unlinkSync(file + suffix);
  }
}

module.exports = { restorePreflight, restoreBudget, restoreUploadAdmission, statOrNull, sameFile, invalid };
