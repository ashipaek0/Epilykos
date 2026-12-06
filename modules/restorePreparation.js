'use strict';
/**
 * Prepares a checked backup for restoring: copies it into a private staging folder and opens the
 * copy in a separate process, which brings it up to the current database layout (migrations) and
 * proves it can be written to. The original backup is never modified.
 *
 * Disk use is watched the whole time: the copy, its side files and SQLite's scratch files must
 * stay within the restore budget, or the preparation stops with "not enough space" (507).
 */
const fs = require('node:fs');
const path = require('node:path');
const { restorePreflight, restoreBudget } = require('./restorePreflight');
const { runSqliteProcess } = require('./sqliteCheck');
const { logger } = require('./logger');
const { createRestoreStaging, reapRestoreStaging } = require('./restoreStaging');

const SIDECARS = ['', '-wal', '-shm', '-journal'];   // the database file and the files SQLite keeps beside it

/** Bytes a file and its SQLite side files take up (missing ones count as 0). */
function databaseFilesBytes(file) {
  let bytes = 0;
  for (const suffix of SIDECARS) {
    try { bytes += fs.statSync(file + suffix).size; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return bytes;
}

/** Bytes of the files in SQLite's scratch folder. Anything other than plain files is refused. */
function scratchBytes(scratch) {
  let bytes = 0;
  for (const name of fs.readdirSync(scratch)) {
    try {
      const info = fs.lstatSync(path.join(scratch, name));
      if (!info.isFile()) throw new Error('Unknown SQLite scratch entry');
      bytes += info.size;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return bytes;
}

/** Returns `{ filePath, cleanup }`: the prepared copy, ready to be swapped in. */
async function prepareRestore(source, db, liveFile, { signal, leaseFds = [] } = {}) {
  const directory = path.dirname(liveFile);
  await reapRestoreStaging(directory, { signal });   // tidy up after any restore that was cut short
  const before = fs.lstatSync(source);
  const input = await restorePreflight(source, db, liveFile, { signal, leaseFds });

  let job, destination;
  const cleanup = () => {
    if (!job) return;
    try { job.cleanup(); }
    catch (error) { logger.warn('Restore: cannot remove preparation staging:', error.message); }
  };

  // The copy may grow while it is migrated: allow it twice the backup's size, plus headroom.
  const budget = restoreBudget(db, input.bytes, directory);
  const maxScratch = 2 * input.bytes + 32 * 1024 * 1024;
  function checkSpace() {
    budget();
    let bytes = databaseFilesBytes(destination);
    if (job) bytes += scratchBytes(path.join(job.directory, 'scratch'));
    if (bytes > maxScratch) {
      throw Object.assign(new Error('Restore migration exceeded its scratch allocation'), { restorePreflight: true, status: 507 });
    }
  }

  try {
    job = await createRestoreStaging(directory);
    const scratch = path.join(job.directory, 'scratch');
    fs.mkdirSync(scratch, { mode: 0o700 });
    destination = path.resolve(job.directory, 'candidate.db');
    checkSpace();

    const leases = [...(job.leaseFd === undefined ? [] : [job.leaseFd]), ...leaseFds];
    await runSqliteProcess('restorePrepareCheck.js', [path.resolve(source), destination], { signal, checkSpace, scratch, leaseFds: leases });

    const after = fs.lstatSync(source);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error('The backup changed during preparation');
    }
    checkSpace();
    // From here on the space needed follows the migrated copy's real size, not the upload's.
    restoreBudget(db, fs.statSync(destination).size, directory)();
    return { filePath: destination, cleanup };
  } catch (error) {
    cleanup();   // the child process has already been stopped by its supervisor
    if (error.restorePreflight || signal?.aborted) throw error;
    throw Object.assign(new Error('Restore preparation failed: ' + error.message), {
      restorePreflight: true, status: ['ENOSPC', 'SQLITE_FULL'].includes(error.code) ? 507 : 400,
    });
  }
}

module.exports = { prepareRestore };
