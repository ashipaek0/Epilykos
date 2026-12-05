'use strict';
/**
 * Child process started by restorePreparation.js (through sqliteCheck.runSqliteProcess):
 *   node restorePrepareCheck.js <backup> <copy>
 *
 * Copies the backup, opens the copy with the app's own database code (which migrates it to the
 * current layout), proves the copy accepts the kinds of writes Epilykos makes, checks it with
 * SQLite's quick_check, and turns it into a single self-contained file. Reports
 * `{ ok, bytes }` or `{ ok: false, error, code }` to the parent. Runs in its own process so a
 * broken or hostile backup can't take the server down with it.
 */
const fs = require('node:fs');
const { syncPath } = require('./fsSync');
const { randomUUID } = require('node:crypto');
const database = require('./database');
const [source, destination] = process.argv.slice(2);
let handle, result;
try {
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  database.initializeDatabase({ filePath: destination });
  handle = database.getDb();
  // Try the writes Epilykos makes (a setting, a number reading, a text reading), then undo them
  // all, so no test values end up in the restored data.
  const probe = '.restore-probe-' + randomUUID();
  const timestamp = Math.floor(Date.now() / 1000);
  handle.exec('SAVEPOINT restore_write_probe');
  try {
    handle.prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').run(probe, 'probe');
    const metric = handle.prepare('INSERT INTO metrics(timestamp,metric,value,value_text,value_type) VALUES(?,?,?,?,?)');
    metric.run(timestamp, probe, 1.25, null, 'number');
    metric.run(timestamp + 1, probe, null, 'probe', 'string');
    const latest = handle.prepare('INSERT OR REPLACE INTO latest_metrics(metric,value,timestamp,unit,value_text,value_type) VALUES(?,?,?,?,?,?)');
    latest.run(probe, 1.25, timestamp, 'W', null, 'number');
    latest.run(probe, null, timestamp + 1, '', 'probe', 'string');
    if (handle.prepare('SELECT value FROM config WHERE key=?').get(probe)?.value !== 'probe'
        || handle.prepare('SELECT value FROM metrics WHERE timestamp=? AND metric=?').get(timestamp, probe)?.value !== 1.25
        || handle.prepare('SELECT value_text FROM metrics WHERE timestamp=? AND metric=?').get(timestamp + 1, probe)?.value_text !== 'probe'
        || handle.prepare('SELECT value_text FROM latest_metrics WHERE metric=?').get(probe)?.value_text !== 'probe') {
      throw new Error('Prepared database failed core write checks');
    }
  } finally { handle.exec('ROLLBACK TO restore_write_probe; RELEASE restore_write_probe'); }
  const rows = handle.pragma('quick_check');
  if (rows.length !== 1 || rows[0].quick_check !== 'ok') throw new Error('Prepared database failed SQLite quick_check');
  // Make the copy a single file (no WAL beside it). Only the copy: the backup itself is never touched.
  if (handle.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') throw new Error('Cannot finalize prepared database');
  handle.close(); handle = null;
  syncPath(destination);
  result = { ok: true, bytes: fs.statSync(destination).size };
} catch (error) {
  result = { ok: false, error: error.message.slice(0, 512), code: error.code };
} finally {
  try { if (!handle) handle = database.getDb(); if (handle.open) handle.close(); } catch (_) {}
}
process.send(result, () => process.disconnect());
