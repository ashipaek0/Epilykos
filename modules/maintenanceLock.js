'use strict';
/**
 * Named locks, so long jobs that mustn't overlap take turns.
 *
 * The important one is "maintenance": backups, snapshots, restores, database checks and updates
 * all take it. On an Epilykos box it is also a file lease shared with the operating system's own
 * maintenance (EPILYKOS_MAINTENANCE_LOCK), and it respects the guard that blocks work while an OS
 * update is pending.
 *
 *   const release = await acquireLock('maintenance', { timeoutMs: 5000 });
 *   try { ... } finally { release(); }
 *
 * A wait longer than `timeoutMs` fails with code LOCK_BUSY.
 */
const DEFAULT_TIMEOUT_MS = 5000;
const locks = new Map();   // label → { held, waiters: [{ grant, resolve, timer }] }

/** The in-process part of a lock: first come, first served. */
function acquireLocalLock(label, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof label !== 'string' || !label) return Promise.reject(new TypeError('Lock label must be a non-empty string'));
  let state = locks.get(label);
  if (!state) { state = { held: false, waiters: [] }; locks.set(label, state); }

  return new Promise((resolve, reject) => {
    const waiter = { resolve, timer: null };
    const grant = () => {
      state.held = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        const next = state.waiters.shift();
        if (next) next.grant();
        else {
          state.held = false;
          if (locks.get(label) === state) locks.delete(label);
        }
      });
    };
    waiter.grant = grant;
    if (!state.held && state.waiters.length === 0) { grant(); return; }
    state.waiters.push(waiter);
    if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      waiter.timer = setTimeout(() => {
        const index = state.waiters.indexOf(waiter);
        if (index !== -1) state.waiters.splice(index, 1);
        reject(Object.assign(new Error(`Maintenance lock '${label}' timed out after ${timeoutMs}ms`), { code: 'LOCK_BUSY' }));
      }, timeoutMs);
    }
  });
}

/**
 * Takes a lock; resolves to its release function. For "maintenance" the file lease (when there is
 * one) is taken too, within what is left of the timeout, and its handle is put on
 * `release.leaseFd` so child processes can keep it. Work that can't change the app's data format
 * (backups, snapshots, checks) passes `allowPendingOsUpdate: true` to run despite a pending update.
 */
async function acquireLock(label, options = {}) {
  const started = performance.now();
  const releaseLocal = await acquireLocalLock(label, options);
  const file = process.env.EPILYKOS_MAINTENANCE_LOCK;
  if (label !== 'maintenance') return releaseLocal;
  let release = releaseLocal;
  try {
    if (file) {
      const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const budget = Number.isFinite(timeout) && timeout >= 0
        ? Math.max(0, timeout - (performance.now() - started)) : Infinity;
      const lease = await require('./maintenanceFileLock').acquireFileLease(file, budget);
      release = () => { lease.release(); releaseLocal(); };
      release.leaseFd = lease.fd;   // passed to child processes, which then hold the same lease
    }
    require('./osUpdateGuard').assertAllowed({ allowPending: options.allowPendingOsUpdate === true });
    return release;
  } catch (error) { release(); throw error; }
}

/** Runs `fn` while holding the lock. */
async function withLock(label, fn, options) {
  const release = await acquireLock(label, options);
  try { return await fn(); } finally { release(); }
}

/** Drops every lock and lets every waiter through (tests only). */
function reset() {
  for (const state of locks.values()) {
    for (const waiter of state.waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(() => {});
    }
  }
  locks.clear();
}

module.exports = { acquireLock, withLock, reset, DEFAULT_TIMEOUT_MS };
