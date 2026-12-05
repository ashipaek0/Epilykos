'use strict';
/**
 * Decides when to take the daily snapshot, and retries one that failed.
 *
 * A snapshot is due once the newest one is a day old (or missing, or dated in the future). When
 * one fails it is retried after 5 minutes, 30 minutes and 2 hours; after the fourth failure it
 * waits for the next day's window. It warns (a notification) when snapshots are overdue, and at
 * most every 15 minutes when one fails.
 *
 * The retry count and times are kept in a small state file so a restart doesn't reset them. Two
 * clocks are used: the wall clock for what is saved, and a monotonic clock for waiting, so that
 * the box's clock being corrected (common on a Pi without a battery) can't skip or stall a retry.
 *
 * Everything it needs comes in as functions, so the tests can drive it with fake clocks.
 */
const fs = require('node:fs');
const path = require('node:path');
const { syncPath: sync } = require('./fsSync');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const RETRY_DELAYS = [5 * MINUTE, 30 * MINUTE, 2 * 60 * MINUTE];   // after the 1st, 2nd and 3rd failure
const MAX_ATTEMPTS = 4;                                             // a day; then wait for the next day
const FAILURE_WARNING_EVERY = 15 * MINUTE;

/** Whether the state file exists (false) — and when it does, that it is a small plain file. */
function regular(file) {
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error('Unknown snapshot retry state file');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const isTime = n => Number.isSafeInteger(n) && n >= 0;

/** Whether a saved state has the expected shape. */
function valid(s) {
  return s?.schema === 1 && Number.isInteger(s.count) && s.count >= 0 && s.count <= MAX_ATTEMPTS
    && isTime(s.windowAt) && isTime(s.nextAt)
    && (s.lastAt === null || isTime(s.lastAt))
    && (s.error === null || (typeof s.error === 'string' && s.error.length <= 512))
    && (s.warnAt === null || isTime(s.warnAt));
}

/**
 * Options:
 *   stateFile   where the retry state is kept
 *   latest()    the newest snapshot ({ name, time }) or null
 *   healthy()   whether the app is well enough to snapshot now
 *   acquire()   takes the maintenance lock (resolves to a release function)
 *   run(release, signal)   takes the snapshot
 *   warn(type, message)    raises a notification
 * Returns { tick, status, stop }: call tick() every minute.
 */
function createSnapshotScheduler({ stateFile, latest, healthy, acquire, run, warn = () => {}, wall = Date.now, monotonic = () => performance.now() }) {
  // count     attempts in the current day's window
  // windowAt  when that window started; lastAt / nextAt  the last attempt and when the next may run
  // warnAt    when the last "overdue" warning went out
  let state = { schema: 1, count: 0, windowAt: wall(), lastAt: null, nextAt: 0, error: null, warnAt: null };
  let stateError = null, phase = 'idle', running = null, closed = false, lastFailureWarning = -Infinity;
  const controller = new AbortController();

  /** Saves the state: a temporary file, then a rename, so it is never half-written. */
  function persist() {
    if (!valid(state)) throw new Error('Invalid snapshot retry state');
    regular(stateFile);
    const temporary = stateFile + '.tmp';
    if (regular(temporary)) {
      // A temporary file left by a crash is only removed when it is one of ours.
      let previous;
      try { previous = JSON.parse(fs.readFileSync(temporary, 'utf8')); } catch (_) { /* checked below */ }
      if (!valid(previous)) throw new Error('Unrecognized snapshot retry temporary state; preserving file');
      fs.unlinkSync(temporary);
    }
    fs.writeFileSync(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
    sync(temporary);
    fs.renameSync(temporary, stateFile);
    if (process.platform !== 'win32') sync(path.dirname(stateFile));
  }

  // Load the saved state. If the clock went backwards since it was saved, restart its times from now.
  try {
    if (regular(stateFile)) {
      const loaded = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!valid(loaded)) throw new Error('Invalid snapshot retry state');
      state = loaded;
    }
    if (wall() < state.windowAt || (state.lastAt !== null && wall() < state.lastAt)) {
      state.windowAt = wall();
      state.lastAt = state.lastAt === null ? null : wall();
      state.nextAt = state.count ? wall() + (RETRY_DELAYS[state.count - 1] || DAY) : 0;
      persist();
    }
  } catch (error) {
    stateError = 'Automatic snapshot retry state unavailable: ' + error.message;
    phase = 'failed';
  }

  // The same deadlines on the monotonic clock: when the day's window ends, and when a retry may run.
  let windowDeadline = monotonic() + Math.max(0, DAY - Math.max(0, wall() - state.windowAt));
  let retryDeadline = monotonic() + Math.max(0, Math.min(DAY, state.nextAt - wall()));

  function warning(type, message) {
    try { warn(type, message); } catch (_) { /* a failed notification must not stop snapshots */ }
  }

  function failure(error) {
    phase = 'failed';
    state.error = String(error.message || error).slice(0, 512);
    if (monotonic() - lastFailureWarning >= FAILURE_WARNING_EVERY) {
      lastFailureWarning = monotonic();
      warning('backup.snapshot_failed', state.error);
    }
  }

  /** The newest snapshot, whether a new one is due, and whether it is overdue (an hour past due). */
  function current() {
    const snapshot = latest();
    const age = snapshot ? wall() - snapshot.time : Infinity;
    const due = !snapshot || age < 0 || age >= DAY;
    const overdue = !snapshot || age < 0 || age >= DAY + 60 * MINUTE;
    return { snapshot, due, overdue };
  }

  /** What Settings → Backup and restore shows about the automatic snapshot. */
  function status() {
    let info;
    try { info = current(); } catch (_) { info = { snapshot: null, overdue: true }; }
    const nextWait = Math.max(retryDeadline, state.count >= MAX_ATTEMPTS ? windowDeadline : 0) - monotonic();
    return {
      phase,
      attempts: state.count,
      error: stateError || state.error,
      overdue: info.overdue,
      latest: info.snapshot ? { name: info.snapshot.name, time: new Date(info.snapshot.time).toISOString() } : null,
      lastAttemptAt: state.lastAt === null ? null : new Date(state.lastAt).toISOString(),
      nextAttemptAt: state.count ? new Date(wall() + Math.max(0, nextWait)).toISOString() : null,
    };
  }

  /** One scheduler step: take a snapshot if one is due and allowed now. */
  async function attempt() {
    if (stateError) { failure(new Error(stateError)); return; }
    const info = current();
    if (!info.due) { phase = 'ready'; return; }

    // A new day's window: the attempt count starts again.
    if (monotonic() >= windowDeadline) {
      state.count = 0; state.windowAt = wall(); state.nextAt = 0;
      windowDeadline = monotonic() + DAY;
      retryDeadline = monotonic();
    }

    // Warn once a day while overdue (or again if the clock moved back past the last warning).
    if (info.overdue && (state.warnAt === null || wall() < state.warnAt || wall() - state.warnAt >= DAY)) {
      state.warnAt = wall();
      persist();
      warning('backup.snapshot_overdue', info.snapshot
        ? 'The daily snapshot is overdue or its timestamp is ahead of the system clock.'
        : 'No automatic snapshot is available yet.');
    }

    if (state.count >= MAX_ATTEMPTS || monotonic() < retryDeadline) { phase = 'retrying'; return; }
    if (!healthy()) { phase = 'waiting'; return; }

    let release;
    try { release = await acquire(); }
    catch (error) {
      // Another backup, restore or update holds the lock: wait, that isn't a failed snapshot.
      if (error.code === 'LOCK_BUSY' || /^Maintenance lock 'maintenance' timed out after /.test(error.message)) phase = 'waiting';
      else failure(error);
      return;
    }

    try {
      controller.signal.throwIfAborted();
      if (!healthy()) { phase = 'waiting'; return; }
      // Count the attempt (and save it) before trying, so a crash mid-snapshot still counts.
      state.count++;
      state.lastAt = wall();
      state.error = null;
      retryDeadline = state.count >= MAX_ATTEMPTS ? windowDeadline : monotonic() + RETRY_DELAYS[state.count - 1];
      state.nextAt = wall() + Math.ceil(Math.max(0, retryDeadline - monotonic()));
      persist();

      phase = 'capturing';
      await run(release, controller.signal);

      // Success: a fresh day's window.
      state.count = 0; state.windowAt = wall(); state.nextAt = 0; state.error = null; state.warnAt = null;
      windowDeadline = monotonic() + DAY;
      retryDeadline = monotonic();
      persist();
      phase = 'ready';
    } catch (error) {
      if (!controller.signal.aborted) {
        failure(error);
        try { persist(); } catch (saveError) { stateError = 'Automatic snapshot retry state unavailable: ' + saveError.message; }
      }
    } finally { release(); }
  }

  /** Runs a step, unless one is still running (then returns that one). */
  function tick() {
    if (closed) return Promise.resolve();
    if (running) return running;
    running = attempt().catch(failure).finally(() => {
      running = null;
      if (closed) phase = 'stopped';
    });
    return running;
  }

  async function stop() {
    closed = true;
    controller.abort(new Error('Snapshot scheduler stopped'));
    await running;
    phase = 'stopped';
  }

  return { tick, status, stop };
}

module.exports = { createSnapshotScheduler, DAY };
