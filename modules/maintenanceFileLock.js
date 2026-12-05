'use strict';
/**
 * A lock held through a file, so separate processes (the app, its child processes, the operating
 * system's maintenance on an Epilykos box) can take turns.
 *
 * Linux: the `flock` command locks the file for us and exits; our open handle keeps the lock until
 * we close it, or until the process dies — so a crash never leaves it locked. Windows has no flock:
 * there the lock is the file existing, with our process id inside (see acquirePidFileLease).
 */
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const FLOCK_BUSY = 75;   // the exit code we ask flock to use when someone else holds the lock

/** One try at locking the open file `fd` with flock, without waiting. */
function tryLock(fd) {
  return new Promise((resolve, reject) => {
    const child = spawn('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'], {
      stdio: ['ignore', 'ignore', 'pipe', fd], timeout: 1000, killSignal: 'SIGKILL'
    });
    let message = '';
    child.stderr.on('data', chunk => { message = (message + chunk.toString()).slice(0, 4096); });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(Object.assign(new Error(message || `flock stopped (${signal || code})`), { code }));
    });
  });
}

/**
 * Locks `file`, retrying every 50 ms until `timeoutMs` (then LOCK_BUSY). Returns { fd, release }.
 * The file itself is never deleted: a new file at the same path would be a different lock, and
 * two jobs could then both believe they hold it.
 */
async function acquireFileLease(file, timeoutMs, mode = 0o660) {
  if (process.platform === 'win32') return acquirePidFileLease(file, timeoutMs, mode);
  const started = performance.now();
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR |
    fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, mode);
  let held = false;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Maintenance lock must be a regular file');
    for (;;) {
      try {
        await tryLock(fd);
        held = true;
        let released = false;
        return { fd, release: () => { if (!released) { released = true; fs.closeSync(fd); } } };
      } catch (error) {
        if (error.code !== FLOCK_BUSY) throw new Error(`Cannot acquire shared maintenance lock: ${error.message}`);
        const remaining = timeoutMs - (performance.now() - started);
        if (remaining <= 0) throw Object.assign(new Error('Shared maintenance is busy; lock acquisition timed out'), { code: 'LOCK_BUSY' });
        await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
      }
    }
  } finally { if (!held) fs.closeSync(fd); }
}

/** Whether the process whose id is in the lock file is still running (Windows lock). */
function ownerAlive(file) {
  let pid;
  try { pid = parseInt(fs.readFileSync(file, 'utf8'), 10); } catch (_) { return false; }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/**
 * The Windows lock: the file is created (only if it doesn't exist yet) with our process id in it,
 * kept open while held, and deleted on release. A file left by a process that has died (a crash)
 * is taken over, so a dead process never blocks maintenance for good.
 */
async function acquirePidFileLease(file, timeoutMs, mode = 0o660) {
  const started = performance.now();
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', mode);
      try { fs.writeSync(fd, String(process.pid)); }
      catch (error) {
        fs.closeSync(fd);
        try { fs.unlinkSync(file); } catch (_) { /* already gone */ }
        throw error;
      }
      let released = false;
      return { fd, release: () => {
        if (released) return;
        released = true;
        fs.closeSync(fd);
        try { fs.unlinkSync(file); } catch (_) { /* already gone */ }
      } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw new Error(`Cannot acquire shared maintenance lock: ${error.message}`);
      if (!ownerAlive(file)) {   // left by a process that died: take it over
        try { fs.unlinkSync(file); } catch (_) { /* someone else got there first */ }
        continue;
      }
      const remaining = timeoutMs - (performance.now() - started);
      if (remaining <= 0) throw Object.assign(new Error('Shared maintenance is busy; lock acquisition timed out'), { code: 'LOCK_BUSY' });
      await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
    }
  }
}

/** Locks `file`; resolves to just the release function. */
async function acquireFileLock(file, timeoutMs) { return (await acquireFileLease(file, timeoutMs)).release; }

module.exports = { acquireFileLock, acquireFileLease, acquirePidFileLease };
