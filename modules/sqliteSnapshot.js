'use strict';
/**
 * Copies the live database to a file while the app keeps running, then checks the copy.
 * Used for backup downloads and as the first step of a snapshot.
 */
const path = require('node:path');
const { snapshotBudget } = require('./snapshotBudget');
const { inspectSqliteFile } = require('./sqliteCheck');

/** Copies `db` to `destination` within the space budget, checks the copy, and returns its path. */
async function createBackupSnapshot(db, destination, { signal, leaseFds = [], scratch, compressed = false } = {}) {
  signal?.throwIfAborted();
  const budget = snapshotBudget(db, path.dirname(destination), { compressed });
  // SQLite's online backup copies 100 pages at a time between other work, including anything still
  // in the WAL. It runs on the app's own connection, so writes made meanwhile end up in the copy
  // instead of making it start over.
  await db.backup(destination, { progress: progress => {
    signal?.throwIfAborted();
    budget.progress(progress);
  } });
  signal?.throwIfAborted();
  budget.finish(destination);
  await inspectSqliteFile(destination, { signal, checkSpace: budget.checkSpace, leaseFds, scratch });
  budget.finish(destination);
  signal?.throwIfAborted();
  return destination;
}

module.exports = { createBackupSnapshot };
