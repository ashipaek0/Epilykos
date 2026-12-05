'use strict';
/**
 * Checks the database for damage in the background, with SQLite's quick_check:
 *   - a minute after start-up when the last run didn't stop cleanly (a power cut, a crash);
 *   - otherwise once a week;
 *   - and on request from Settings → Health.
 *
 * A `.running` marker file is written at start-up and removed on a clean stop: finding it at the
 * next start means the last stop wasn't clean. The result goes in `db-check.json` beside the
 * database, rather than in the database, so it can still be read when the database is damaged.
 */
const fs = require('fs');
const path = require('path');
const { syncFd } = require('./fsSync');
const { runSqliteProcess } = require('./sqliteCheck');
const { DB_PATH } = require('./database');
const { logger } = require('./logger');
const { acquireLock } = require('./maintenanceLock');
const WEEK_MS = 7 * 86400000;

let file = DB_PATH;
let marker = path.join(path.dirname(DB_PATH), '.running');
let resultFile = path.join(path.dirname(DB_PATH), 'db-check.json');
let running = null, controller = null, timers = [], stopping = false;

/** The last check's result: { ok, problems, at, reason, ms }, or null. */
function last() { try { return JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch (_) { return null; } }

/** Writes the running marker. Returns true when one was already there: the last stop wasn't clean. */
function markStart() {
  const unclean = fs.existsSync(marker);
  try {
    const fd = fs.openSync(marker, 'w');
    try { fs.writeSync(fd, new Date().toISOString()); syncFd(fd); } finally { fs.closeSync(fd); }
  } catch (e) { logger.warn(`[db-check] Cannot write running marker: ${e.message}`); }
  return unclean;
}
/** Removes the running marker on a clean shutdown. */
function markCleanStop() { try { fs.unlinkSync(marker); } catch (_) { /* already gone */ } }

/** Whether a week has passed since the last check (or there has never been one). */
function weeklyDue(now = Date.now()) {
  const at = Date.parse((last() || {}).at);
  return !Number.isFinite(at) || now - at >= WEEK_MS;
}
/** Runs a check now (or returns the one already running). */
function run(reason = 'manual check') {
  if (running) return running;
  stopping = false;
  // Under the maintenance lock, so we never check a file a restore is in the middle of replacing.
  running = Promise.resolve().then(async () => {
    let release;
    try {
      if (stopping) return { cancelled: true };
      release = await acquireLock('maintenance', { timeoutMs: 5000, allowPendingOsUpdate: true });
      if (stopping) return { cancelled: true };
      const started = Date.now();
      controller = new AbortController();
      let result;
      try {
        // In a child process, which can be killed at shutdown even mid-check.
        const message = await runSqliteProcess('dbCheckProcess.js', [file], {
          signal: controller.signal,
          leaseFds: release.leaseFd === undefined ? [] : [release.leaseFd]
        });
        const rows = message.rows;
        result = { ok: rows.length === 1 && rows[0] === 'ok', problems: rows[0] === 'ok' ? [] : rows.slice(0, 5) };
      } catch (error) {
        if (stopping) return { cancelled: true };
        result = { ok: false, problems: [error.message] };
      }
      if (stopping) return { cancelled: true };
      const out = { ...result, at: new Date().toISOString(), reason, ms: Date.now() - started };
      try {
        fs.writeFileSync(resultFile + '.tmp', JSON.stringify(out) + '\n');
        fs.renameSync(resultFile + '.tmp', resultFile);
      } catch (error) { logger.warn(`[db-check] Cannot save result: ${error.message}`); }
      logger[out.ok ? 'info' : 'error'](`[db-check] ${out.ok ? 'Database OK' : out.problems.join('; ')}`);
      return out;
    } catch (error) { return stopping ? { cancelled: true } : { ok: false, problems: [error.message] }; }
    finally { controller = null; if (release) release(); }
  }).finally(() => { running = null; });
  return running;
}
/** Schedules the checks; returns true when the last stop wasn't clean. */
function start() {
  const unclean = markStart();
  const tick = () => { if (weeklyDue()) run('weekly check'); };
  timers.push(setTimeout(() => { if (unclean) run('unclean shutdown'); else tick(); }, 60000));
  timers.push(setInterval(tick, 6 * 3600000));
  timers.forEach(t => t.unref());
  return unclean;
}
/** Cancels a running check and the timers (at shutdown). */
async function stop() {
  stopping = true;
  timers.forEach(t => { clearTimeout(t); clearInterval(t); }); timers = [];
  controller?.abort(new Error('Database check cancelled by shutdown'));
  if (running) await running;
}
function setPathsForTests(f, m, r) { file = f; marker = m; resultFile = r; }
module.exports = { start, stop, run, last, markStart, markCleanStop, weeklyDue, busy: () => !!running, setPathsForTests, WEEK_MS };
