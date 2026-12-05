'use strict';
/**
 * Runs slow SQLite work (integrity checks, preparing a restore) in a child process.
 *
 * SQLite's checks can read gigabytes inside native code, which nothing in this process can
 * interrupt. A child process can be killed outright: on cancel, after 30 minutes, or when the disk
 * fills up (checked every second). It is always fully stopped before we return, so the caller can
 * safely delete the files it was working on.
 */
const { fork } = require('node:child_process');
const path = require('node:path');

const TIME_LIMIT_MS = 30 * 60000;

/**
 * Runs `modules/<script>` with `args` and resolves with the `{ ok: true, ... }` it sends back.
 * `leaseFds` are handed down so the child keeps the parent's file leases alive.
 */
async function runSqliteProcess(script, args, { signal, checkSpace = () => {}, leaseFds = [], scratch } = {}) {
  signal?.throwIfAborted();
  const checker = fork(path.join(__dirname, script), args, {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc', ...leaseFds],
    execArgv: ['--max-old-space-size=32'],   // it only needs SQLite, which manages its own memory
    env: { ...process.env, ...(scratch ? { SQLITE_TMPDIR: scratch, TMPDIR: scratch } : {}), LOG_TO_FILE: 'false', SQLITE_SYNCHRONOUS: 'FULL' }
  });
  const exited = new Promise(resolve => checker.once('close', resolve));
  let abort;
  let deadline, spaceTimer;
  try {
    return await new Promise((resolve, reject) => {
      let result;
      checker.once('message', message => { result = message; });
      checker.once('error', reject);
      checker.once('close', code => {
        if (code === 0 && result?.ok) resolve(result);
        else reject(Object.assign(new Error(result?.error || `SQLite operation stopped (exit ${code})`), { code: result?.code }));
      });
      abort = () => reject(signal.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      spaceTimer = setInterval(() => {
        try { checkSpace(); } catch (error) { reject(error); }
      }, 1000);
      deadline = setTimeout(() => reject(new Error('SQLite operation timed out')), TIME_LIMIT_MS);
    });
  } finally {
    clearTimeout(deadline);
    clearInterval(spaceTimer);
    if (abort) signal?.removeEventListener('abort', abort);
    // SIGKILL stops it even mid-read. Wait for it to be gone before anyone touches its files.
    if (checker.exitCode === null && checker.signalCode === null) checker.kill('SIGKILL');
    await exited;
  }
}

/** Checks a database file is sound (quick_check); for a restore, also that it is an Epilykos database. */
function inspectSqliteFile(file, { restore = false, ...options } = {}) {
  return runSqliteProcess('sqliteSnapshotCheck.js', [file, restore ? 'restore' : 'backup'], options);
}

module.exports = { inspectSqliteFile, runSqliteProcess };
