'use strict';
/**
 * Swaps a prepared backup in for the live database so that a crash at any moment leaves either the
 * old database or the new one in place, never a mix.
 *
 * How: a small journal file (`.restore-transaction.json`) is written before anything moves. It
 * names the job folder and the inode numbers of the old and new database files. Then:
 *   1. the live database moves into the job folder as `original.db`;
 *   2. the prepared copy moves into the live database's place;
 *   3. once the app has opened it successfully, the journal is marked "confirmed" and the old
 *      database is deleted.
 * At start-up, `recoverRestore` reads any journal left behind: a confirmed swap is finished off, an
 * unconfirmed one is undone (the original moves back). Every file is checked by inode before it is
 * moved or deleted, and anything unexpected stops the process instead of guessing.
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { removeRestoreStagingMetadata } = require('./restoreStaging');
const { syncPath: sync } = require('./fsSync');

const SIDECARS = ['-wal', '-shm', '-journal'];
const JOB_NAME = /^\.restore-[A-Za-z0-9]{6}$/;
const INODE = /^[1-9][0-9]{0,39}$/;

/** Every path the swap touches, worked out from the live database and the job folder name. */
function paths(liveFile, job) {
  const live = path.resolve(liveFile), directory = path.dirname(live);
  return { live, directory, journal: path.join(directory, '.restore-transaction.json'),
    job: job && path.join(directory, job), candidate: job && path.join(directory, job, 'candidate.db'),
    original: job && path.join(directory, job, 'original.db') };
}
/** File details (inode numbers as BigInt, so they compare exactly), or null when missing. */
function stat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
/** The file's details, after checking it is a plain file with no other names (hard links). */
function regular(file) {
  const info = stat(file);
  if (!info?.isFile() || info.nlink !== 1n) throw new Error('Restore requires an unaliased regular file: ' + path.basename(file));
  return info;
}
/** Flushes the folders the swap moves files between, so each move survives a power cut. */
function syncParents(p) { sync(p.directory); if (stat(p.job)) sync(p.job); }

/** Writes the journal by writing a temporary file and renaming it, so it is never half-written. */
function writeJournal(p, record) {
  const temporary = path.join(p.directory, '.restore-journal-' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temporary, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
    sync(temporary); fs.renameSync(temporary, p.journal); sync(p.directory);
  } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
/** The journal left by a restore, or null when there is none. Throws on one we can't trust. */
function readJournal(liveFile) {
  const p = paths(liveFile);
  if (!stat(p.journal)) return null;
  if (regular(p.journal).size > 4096n) throw new Error('Restore journal is too large');
  const record = JSON.parse(fs.readFileSync(p.journal, 'utf8'));
  const valid = record && record.schema === 1 && ['pending', 'confirmed'].includes(record.phase)
    && typeof record.job === 'string' && JOB_NAME.test(record.job)
    && [record.oldInode, record.newInode].every(value => typeof value === 'string' && INODE.test(value))
    && record.oldInode !== record.newInode;
  if (!valid) throw new Error('Invalid restore journal');
  return record;
}

/** Whether the file exists and is the exact file (inode) the journal recorded. */
function match(file, inode) {
  const info = stat(file);
  if (!info) return false;
  return regular(file).ino.toString() === inode;
}
function checkJob(p) {
  const info = stat(p.job);
  if (info && !info.isDirectory()) throw new Error('Invalid restore staging directory');
}
/** Stops when a database has SQLite side files: moving it without them could lose data. */
function noSidecars(file) {
  if (SIDECARS.some(suffix => stat(file + suffix))) throw new Error('Restore file is not standalone');
}
/** Deletes a database's SQLite side files (only used where they belong to the copy being dropped). */
function discardSidecars(file) {
  for (const suffix of SIDECARS) {
    if (stat(file + suffix)) { regular(file + suffix); fs.unlinkSync(file + suffix); }
  }
}
/** Removes what's left of a finished or undone swap: the unused copy, the job folder, the journal. */
function finish(p, record) {
  // Only files the swap itself made are removed; anything unknown makes this stop instead.
  if (stat(p.candidate)) {
    if (!match(p.candidate, record.newInode)) throw new Error('Prepared restore inode changed');
    discardSidecars(p.candidate); fs.unlinkSync(p.candidate);
  }
  if (stat(p.job)) { removeRestoreStagingMetadata(p.job); fs.rmdirSync(p.job); sync(p.directory); }
  fs.unlinkSync(p.journal); sync(p.directory);
}

/**
 * Finishes or undoes a swap that a journal says was in progress. Call it before SQLite opens the
 * database, with no connections open. Returns `{ recovered, outcome }`.
 */
function recoverRestore(liveFile) {
  const record = readJournal(liveFile);
  if (!record) return { recovered: false };
  const p = paths(liveFile, record.job); checkJob(p);
  if (record.phase === 'confirmed') {
    if (!match(p.live, record.newInode)) throw new Error('Confirmed restore database is missing or changed');
    // The new database stays as it is (with its own WAL, if any); only the old one goes.
    if (stat(p.original)) {
      if (!match(p.original, record.oldInode)) throw new Error('Rollback database inode changed');
      noSidecars(p.original); fs.unlinkSync(p.original); sync(p.job);
    }
    finish(p, record);
    return { recovered: true, outcome: 'confirmed' };
  }
  // Not confirmed: put the original back where it was.
  if (stat(p.original)) {
    if (!match(p.original, record.oldInode)) throw new Error('Rollback database inode changed');
    noSidecars(p.original);
    if (stat(p.live)) {
      if (!match(p.live, record.newInode)) throw new Error('Unconfirmed live database inode changed');
      discardSidecars(p.live);   // these belong to the new copy we are dropping
    } else { noSidecars(p.live); }
    sync(p.directory);
    fs.renameSync(p.original, p.live); syncParents(p);
  } else if (!match(p.live, record.oldInode)) {
    throw new Error('No complete original database is available for restore recovery');
  } else { noSidecars(p.live); }
  finish(p, record);
  return { recovered: true, outcome: 'rolled_back' };
}

/** The error to show while a half-done restore blocks the database (503 until it's sorted out). */
function recoveryError(error) {
  return Object.assign(new Error('Restore recovery is required before database use: ' + error.message), {
    restoreRecoveryRequired: true, status: 503, cause: error
  });
}

/**
 * Swaps the prepared copy in. Returns `{ commit, rollback }`: commit once the app has opened the new
 * database successfully, roll back if it couldn't.
 */
function beginRestoreSwap(liveFile, preparedFile) {
  const live = path.resolve(liveFile), candidate = path.resolve(preparedFile);
  const job = path.basename(path.dirname(candidate));
  const p = paths(live, job);
  if (!JOB_NAME.test(job) || candidate !== p.candidate) throw new Error('Invalid prepared restore path');
  if (stat(p.journal)) throw recoveryError(new Error('An earlier restore transaction remains'));
  checkJob(p);
  const original = regular(p.live), prepared = regular(p.candidate);
  if (original.dev !== prepared.dev || original.ino === prepared.ino || stat(p.original)) throw new Error('Invalid restore swap files');
  noSidecars(p.live); noSidecars(p.candidate);
  sync(p.live); sync(p.candidate); syncParents(p);
  const record = { schema: 1, phase: 'pending', job, oldInode: original.ino.toString(), newInode: prepared.ino.toString() };
  try {
    writeJournal(p, record);
    fs.renameSync(p.live, p.original); syncParents(p);
    fs.renameSync(p.candidate, p.live); syncParents(p);
  } catch (error) {
    try { recoverRestore(live); } catch (recovery) { throw recoveryError(recovery); }
    throw error;
  }
  let committed = false;
  return {
    commit() {
      writeJournal(p, { ...record, phase: 'confirmed' });
      committed = true;
      try { recoverRestore(live); return { cleanupPending: false }; }
      catch (_) { return { cleanupPending: true }; }   // the swap is kept; start-up tidies the rest
    },
    rollback() {
      if (committed) throw new Error('Cannot roll back a confirmed restore');
      try {
        // A failed commit may already have marked the journal confirmed: mark it pending
        // again first, so a crash during the undo still ends with the original back.
        if (readJournal(live)?.phase === 'confirmed') writeJournal(p, record);
        return recoverRestore(live);
      } catch (error) { throw recoveryError(error); }
    }
  };
}

module.exports = { beginRestoreSwap, recoverRestore, recoveryError };
