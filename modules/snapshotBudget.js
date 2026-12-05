'use strict';
/**
 * The disk-space budget for copying the database (a backup, or the first step of a snapshot).
 *
 * Before the copy starts we check there is room for the whole of it, plus a little growth (the
 * database may be written to while it's copied), plus the gzipped version when one will be made.
 * During the copy, `progress` and `finish` stop it if the copy outgrows its allowance or the disk
 * fills up. An Epilykos box always keeps its maintenance floor free.
 */
const fs = require('node:fs');
const { readSpace } = require('./storageStatus');
const host = require('./hostActions');
const MiB = 1024 * 1024;

/** The most a gzip of `bytes` can take: gzip can make incompressible data very slightly bigger. */
function gzipLimit(bytes) { return bytes + Math.ceil(bytes / 100) + MiB; }

/** "Not enough space": the routes answer it with 507. */
class StorageAdmissionError extends Error {
  constructor(message) { super(message); this.code = 'INSUFFICIENT_STORAGE'; }
}

/** Checks there is room to copy `db` into `directory`; returns the checks to run during the copy. */
function snapshotBudget(db, directory, { compressed = false } = {}) {
  const appliance = Boolean(process.env.EPILYKOS_MAINTENANCE_LOCK) || host.available();
  const pages = db.pragma('page_count', { simple: true });
  const pageSize = db.pragma('page_size', { simple: true });
  const bytes = pages * pageSize;
  if (!Number.isSafeInteger(pages) || pages < 0 || !Number.isSafeInteger(pageSize)
      || pageSize < 512 || pageSize > 65536 || !Number.isSafeInteger(bytes)) {
    throw new StorageAdmissionError('Cannot determine a safe SQLite backup size');
  }
  // Allow the database to grow a little while it's copied (1%, at least 16 MiB); beyond that, stop.
  const growth = Math.max(16 * MiB, Math.ceil(bytes / 100 / pageSize) * pageSize);
  const maxOutput = bytes + growth;
  // Room for SQLite's own bookkeeping, plus one copy step (SQLite copies 100 pages at a time).
  const guard = 16 * MiB + 100 * pageSize;
  const reserve = compressed ? gzipLimit(maxOutput) : 0;
  const peak = maxOutput + reserve + guard;
  if (!Number.isSafeInteger(peak)) throw new StorageAdmissionError('The SQLite backup size is too large');
  function requireSpace(additional) {
    const space = readSpace(directory);
    if (!space.available) throw new StorageAdmissionError('Cannot measure DATA free space; backup refused');
    if (space.available_bytes - (appliance ? space.maintenance_floor_bytes : 0) < additional) {
      throw new StorageAdmissionError('Not enough DATA free space for a backup while preserving maintenance headroom');
    }
  }
  const checkSpace = () => requireSpace(guard + reserve);
  const checkSize = size => {
    if (!Number.isSafeInteger(size) || size < 0 || size > maxOutput) {
      throw new StorageAdmissionError('The database grew beyond the admitted backup size; try again');
    }
  };
  requireSpace(peak);
  return {
    checkSpace,
    progress({ totalPages }) { checkSize(totalPages * pageSize); checkSpace(); },
    finish(file) { checkSize(fs.statSync(file).size); checkSpace(); }
  };
}

module.exports = { snapshotBudget, StorageAdmissionError, gzipLimit };
