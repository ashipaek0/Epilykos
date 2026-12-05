'use strict';
/**
 * Remote backup: sends an encrypted copy of the newest daily snapshot to a
 * destination (a folder, a WebDAV server or Google Drive), weekly by
 * default, and keeps the newest N copies.
 *
 *   settings   config row `cloud_backup` (the passphrase is a SECRET_FIELDS leaf,
 *              locked with this box's key like other saved passwords)
 *   status     config row `cloud_backup_status` (last upload, failures, retry)
 *
 * A run: pick the newest verified snapshot (taking a fresh one for "Back up
 * now"), lock it with the passphrase while streaming it to the destination,
 * read it back to confirm it matches, and only then delete older copies, so a
 * failed upload never leaves nothing behind.
 *
 * All outside effects (config, snapshots, events, restore, clock) are passed
 * in, so the service is tested without a server.
 *
 * @module cloudBackup
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const envelope = require('./envelope');
const { createFolderDestination } = require('./destinations/folder');
const { createWebdavDestination } = require('./destinations/webdav');
const { createGdriveDestination } = require('./destinations/gdrive');
const { createGoogleAuth } = require('./google');

const CONFIG_KEY = 'cloud_backup';
const STATUS_KEY = 'cloud_backup_status';
const GOOGLE_KEY = 'cloud_backup_google';        // { refresh_token, folder_id, box }: the refresh token is a SECRET_FIELDS leaf
const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const INTERVALS = { weekly: 7 * DAY, daily: DAY };
const RETRY = [30 * MINUTE, 2 * HOUR, 6 * HOUR, DAY];
const QUIET_FROM = 1, QUIET_TO = 6;           // scheduled uploads start between 01:00 and 06:00 local time
const WARN_EVERY = 6 * HOUR;
const FRESH_SNAPSHOT_MS = 36 * HOUR;

const DEFAULTS = { enabled: false, destination: { type: 'folder', path: '' }, schedule: 'weekly', keep: 1, passphrase: '' };

function problem(message, code, status = 422) { return Object.assign(new Error(message), { code, status, cloudBackup: true }); }

function backupName(now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `epilykos-backup-${stamp}-${crypto.randomBytes(3).toString('hex')}.epkb`;
}
/** When a copy was made, from the time stamped in its name (0 when there is none). */
function timeOfName(name) {
  const m = /(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)/.exec(name);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : 0;
}

function createCloudBackup({
  getConfig, setConfig, latestSnapshot, snapshotNow, dataDir, emit = () => {}, restore, readSpace,
  now = Date.now, makeDestination, logger = { info() {}, warn() {} }, google
}) {
  const auth = google || createGoogleAuth(require('./googleClient'));
  // Google Drive's saved sign-in (refresh token) and folder. save() merges; a field set to undefined is removed.
  const googleTokens = {
    get() {
      try {
        const raw = getConfig(GOOGLE_KEY);
        return raw ? JSON.parse(raw) : {};
      } catch (_) { return {}; }
    },
    save(patch) {
      const next = { ...googleTokens.get(), ...patch };
      for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
      setConfig(GOOGLE_KEY, JSON.stringify(next));
    },
  };
  const destinationFor = makeDestination || (settings => {
    if (settings && settings.type === 'folder') return createFolderDestination(settings, { dataDir });
    if (settings && settings.type === 'webdav') return createWebdavDestination(settings);
    if (settings && settings.type === 'gdrive') return createGdriveDestination({ auth, tokens: googleTokens });
    throw problem('Choose where to send the backup.', 'DESTINATION_REQUIRED', 400);
  });

  let running = null, phase = 'idle', timer = null;

  /** A saved JSON setting over `fallback` (so new fields get their defaults). */
  function readJson(key, fallback) {
    try {
      const raw = getConfig(key);
      return raw ? { ...fallback, ...JSON.parse(raw) } : { ...fallback };
    } catch (_) { return { ...fallback }; }
  }
  const settings = () => {
    const s = readJson(CONFIG_KEY, DEFAULTS);
    s.destination = { ...DEFAULTS.destination, ...(s.destination || {}) };
    return s;
  };
  // How the backups have gone: the last good one, the last try and its error, retries and warnings.
  const state = () => readJson(STATUS_KEY, {
    lastOkAt: null, lastAt: null, lastName: null, lastBytes: null, lastError: null,
    attempts: 0, retryAt: 0, warnAt: 0, overdueWarnAt: 0, enabledAt: null, dueNow: false,
  });
  const saveState = s => setConfig(STATUS_KEY, JSON.stringify(s));

  function publicSettings(s = settings()) {
    const d = s.destination;
    const destination = d.type === 'webdav'
      ? { type: 'webdav', url: d.url || '', folder: d.folder || '', username: d.username || '', certificate: d.certificate || '', hasPassword: Boolean(d.password) }
      : d.type === 'gdrive' ? { type: 'gdrive', connected: Boolean(googleTokens.get().refresh_token) }
      : { type: 'folder', path: d.path || '' };
    return { enabled: Boolean(s.enabled), destination, schedule: s.schedule, keep: s.keep, hasPassphrase: Boolean(s.passphrase) };
  }

  /** The destination as typed. A WebDAV password left empty keeps the saved one, as long as it is still the same server and user. */
  function cleanDestination(input, saved) {
    const d = input || {};
    if (d.type === 'folder') return { type: 'folder', path: typeof d.path === 'string' ? d.path.trim() : '' };
    if (d.type === 'webdav') {
      const text = v => (typeof v === 'string' ? v.trim() : '');
      const next = { type: 'webdav', url: text(d.url), folder: text(d.folder), username: typeof d.username === 'string' ? d.username : '', certificate: typeof d.certificate === 'string' ? d.certificate.trim() : '', password: typeof d.password === 'string' ? d.password : '' };
      if (!next.password && saved && saved.type === 'webdav' && saved.url === next.url && saved.username === next.username) next.password = saved.password || '';
      return next;
    }
    if (d.type === 'gdrive') return { type: 'gdrive' };
    throw problem('That destination is not available yet.', 'BAD_DESTINATION', 400);
  }

  /** Checks what the person sent. Returns the settings to store; throws a message they can act on. */
  function normalise(input, current) {
    const next = { ...current, destination: { ...current.destination } };
    if (input.enabled !== undefined) next.enabled = Boolean(input.enabled);
    if (input.schedule !== undefined) {
      if (!INTERVALS[input.schedule]) throw problem('Choose weekly or daily.', 'BAD_SCHEDULE', 400);
      next.schedule = input.schedule;
    }
    if (input.keep !== undefined) {
      const keep = Number(input.keep);
      if (!Number.isInteger(keep) || keep < 1 || keep > 8) throw problem('Copies to keep must be a whole number from 1 to 8.', 'BAD_KEEP', 400);
      next.keep = keep;
    }
    if (input.destination !== undefined) next.destination = cleanDestination(input.destination, current.destination);
    if (input.passphrase !== undefined && input.passphrase !== '') next.passphrase = envelope.normalisePassphrase(input.passphrase);
    if (next.enabled) {
      if (next.destination.type === 'gdrive' && !googleTokens.get().refresh_token) throw problem('Connect Google Drive first.', 'GOOGLE_NOT_CONNECTED', 400);
      destinationFor(next.destination);   // throws for a missing or invalid destination
      if (!next.passphrase) throw problem('Enter a passphrase. You need it to restore, and it cannot be recovered.', 'PASSPHRASE_REQUIRED', 400);
    }
    return next;
  }

  function saveSettings(input) {
    if (running) throw problem('A backup is running. Wait for it to finish, then save again.', 'BUSY', 409);
    const before = settings();
    const next = normalise(input || {}, before);
    const changed = next.enabled !== before.enabled || JSON.stringify(next.destination) !== JSON.stringify(before.destination)
      || next.passphrase !== before.passphrase || next.schedule !== before.schedule;
    setConfig(CONFIG_KEY, JSON.stringify(next));
    const s = state();
    // Turned on, or its settings changed: a backup is due straight away, with a clean slate.
    if (next.enabled && (!before.enabled || changed)) {
      s.enabledAt = s.enabledAt && before.enabled ? s.enabledAt : now();
      s.dueNow = true;
      s.retryAt = 0;
      s.attempts = 0;
      s.lastError = null;
      saveState(s);
    }
    if (!next.enabled) {
      s.dueNow = false;
      saveState(s);
    }
    return publicSettings(next);
  }

  async function test(input) {
    const current = settings();
    const dest = destinationFor(input && input.destination ? cleanDestination(input.destination, current.destination) : current.destination);
    return dest.test();
  }

  function interval(s = settings()) { return INTERVALS[s.schedule] || INTERVALS.weekly; }

  function nextAt(s = settings(), st = state()) {
    if (!s.enabled) return null;
    if (st.dueNow) return Math.max(st.retryAt || 0, 0) || now();
    const base = st.lastOkAt ? st.lastOkAt + interval(s) : (st.enabledAt || now());
    return Math.max(base, st.retryAt || 0);
  }

  function isDue(t = now()) {
    const s = settings(), st = state();
    if (!s.enabled || !s.passphrase) return false;
    if (t < (st.retryAt || 0)) return false;
    if (st.dueNow || !st.lastOkAt) return true;
    const base = st.lastOkAt + interval(s);
    if (t < base) return false;
    if (t - base >= DAY) return true;
    const hour = new Date(t).getHours();
    return hour >= QUIET_FROM && hour < QUIET_TO;
  }

  function isOverdue(t = now()) {
    const s = settings(), st = state();
    if (!s.enabled) return false;
    return t - (st.lastOkAt || st.enabledAt || t) > interval(s) + 2 * DAY;
  }

  function label(d) {
    if (d.type === 'gdrive') return 'Google Drive › Epilykos';
    if (d.type === 'webdav') { try { return new URL(d.url).host + (d.folder ? '/' + d.folder : ''); } catch (_) { return ''; } }
    return d.path || '';
  }

  function status() {
    const s = settings(), st = state();
    return {
      enabled: Boolean(s.enabled), running: Boolean(running), phase,
      destination: { type: s.destination.type, label: label(s.destination) },
      schedule: s.schedule, keep: s.keep,
      lastOkAt: st.lastOkAt ? new Date(st.lastOkAt).toISOString() : null,
      lastAttemptAt: st.lastAt ? new Date(st.lastAt).toISOString() : null,
      lastName: st.lastName, lastBytes: st.lastBytes, lastError: st.lastError, attempts: st.attempts,
      nextAt: nextAt(s, st) ? new Date(nextAt(s, st)).toISOString() : null,
      overdue: isOverdue()
    };
  }

  async function stream(dest, snapshot, name, passphrase, size) {
    const locker = await envelope.createLocker(passphrase);
    const tail = new PassThrough();
    const pump = pipeline(fs.createReadStream(snapshot.path), locker, tail);
    const [, result] = await Promise.all([pump, dest.put(name, tail, { size: envelope.lockedSize(size) })]);
    return result;
  }

  async function prune(dest, keep, justWritten) {
    const copies = (await dest.list()).filter(c => c.name !== justWritten && c.own !== false).sort((a, b) => b.name.localeCompare(a.name));
    for (const old of copies.slice(Math.max(0, keep - 1))) await dest.remove(old.name);
  }

  async function execute({ manual }) {
    const s = settings();
    if (!s.passphrase) throw problem('Enter a passphrase first.', 'PASSPHRASE_REQUIRED', 400);
    const dest = destinationFor(s.destination);
    phase = 'checking the destination';
    await dest.test();
    await dest.cleanPartial();
    phase = 'preparing a snapshot';
    let snapshot = latestSnapshot();
    if (manual || !snapshot || now() - snapshot.time > FRESH_SNAPSHOT_MS) snapshot = await snapshotNow();
    if (!snapshot) throw problem('There is no snapshot to send yet.', 'NO_SNAPSHOT');
    const size = fs.statSync(snapshot.path).size;
    const name = backupName(now());
    phase = 'uploading';
    const sent = await stream(dest, snapshot, name, s.passphrase, size);
    if (sent.bytes !== envelope.lockedSize(size)) throw problem('The snapshot changed while it was being sent. Try again.', 'CHANGED');
    phase = 'checking the copy';
    await dest.verify(name, sent);
    phase = 'removing older copies';
    await prune(dest, s.keep, name);
    return { name, bytes: sent.bytes };
  }

  /** Runs one backup now. Only one runs at a time. */
  function run({ manual = false } = {}) {
    if (running) return running;
    const started = now();
    running = (async () => {
      try {
        const result = await execute({ manual });
        const st = state();
        Object.assign(st, { lastOkAt: now(), lastAt: started, lastName: result.name, lastBytes: result.bytes, lastError: null, attempts: 0, retryAt: 0, dueNow: false });
        saveState(st);
        logger.info('Cloud backup: uploaded ' + result.name);
        return { ok: true, ...result };
      } catch (error) {
        const st = state();
        let message = String(error && error.message || error).slice(0, 300);
        if (!/[.!?]$/.test(message)) message += '.';
        st.attempts = (st.attempts || 0) + 1;
        st.lastAt = started;
        st.lastError = message;
        st.retryAt = now() + RETRY[Math.min(st.attempts, RETRY.length) - 1];
        if (!st.warnAt || now() - st.warnAt >= WARN_EVERY) {
          st.warnAt = now();
          try { emit('backup.cloud_failed', { message }); } catch (_) {}
        }
        saveState(st);
        logger.warn('Cloud backup failed: ' + message);
        return { ok: false, error: message };
      } finally { running = null; phase = 'idle'; }
    })();
    return running;
  }

  async function tick() {
    if (running) return;
    const s = settings();
    if (!s.enabled) return;
    if (isOverdue()) {
      const st = state();
      if (!st.overdueWarnAt || now() - st.overdueWarnAt >= DAY) {
        st.overdueWarnAt = now(); saveState(st);
        try { emit('backup.cloud_overdue', { message: 'No remote backup has been sent for more than ' + Math.round(interval(s) / DAY + 2) + ' days.' }); } catch (_) {}
      }
    }
    if (isDue()) await run({ manual: false });
  }

  function start({ every = 15 * MINUTE } = {}) {
    if (timer) return;
    timer = setInterval(() => { tick().catch(error => logger.warn('Cloud backup tick failed: ' + error.message)); }, every);
    timer.unref();
    setTimeout(() => tick().catch(() => {}), 60 * 1000).unref();
  }
  function stop() { clearInterval(timer); timer = null; }

  // ── The copies at the destination ──────────────────────────────────
  async function listCopies() {
    const s = settings();
    if (s.destination.type === 'folder' ? !s.destination.path : s.destination.type === 'webdav' ? !s.destination.url : !googleTokens.get().refresh_token) return [];
    const copies = await destinationFor(s.destination).list();
    return copies.map(c => ({ name: c.name, size: c.size, time: new Date(timeOfName(c.name)).toISOString() }))
      .sort((a, b) => b.name.localeCompare(a.name));
  }

  async function readStart(dest, name, size) {
    const wanted = envelope.HEADER_BYTES + envelope.FRAME_BYTES;
    const chunks = [];
    let have = 0;
    const source = dest.get(name);
    try {
      for await (const chunk of source) {
        chunks.push(chunk);
        have += chunk.length;
        if (have >= wanted) break;
      }
    } finally { source.destroy(); }
    return Buffer.concat(chunks).subarray(0, wanted);
  }

  /** Confirms a copy opens with the passphrase and starts with an intact block. Does not restore anything. */
  async function checkCopy(name, { passphrase } = {}) {
    const s = settings();
    const secret = passphrase || s.passphrase;
    if (!secret) throw problem('Enter the passphrase for this copy.', 'PASSPHRASE_REQUIRED', 400);
    const dest = destinationFor(s.destination);
    const copy = (await dest.list()).find(c => c.name === name);
    if (!copy) throw problem('That copy is no longer at the destination.', 'NOT_FOUND', 404);
    await envelope.checkStart(secret, await readStart(dest, name, copy.size), copy.size);
    return { ok: true, size: copy.size };
  }

  /** Downloads a copy, unlocks it and hands it to the normal restore. */
  async function restoreCopy(name, { passphrase, restoreOptions = {} } = {}) {
    if (running) throw problem('A backup is running. Wait for it to finish, then restore.', 'BUSY', 409);
    const s = settings();
    const secret = passphrase || s.passphrase;
    if (!secret) throw problem('Enter the passphrase for this copy.', 'PASSPHRASE_REQUIRED', 400);
    const dest = destinationFor(s.destination);
    const copy = (await dest.list()).find(c => c.name === name);
    if (!copy) throw problem('That copy is no longer at the destination.', 'NOT_FOUND', 404);
    if (readSpace) {
      const space = readSpace(dataDir);
      if (space && space.available && space.available_bytes < copy.size * 3) throw problem('Not enough free space on this box to download that copy.', 'NO_SPACE', 507);
    }
    const work = fs.mkdtempSync(path.join(dataDir, '.cloud-restore-'));
    try {
      fs.chmodSync(work, 0o700);
      const file = path.join(work, 'download.db.gz');
      await pipeline(dest.get(name), await envelope.createUnlocker(secret), fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }));
      return await restore(file, restoreOptions);
    } finally {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch (_) {}
    }
  }

  // ── Connecting Google Drive from a box with no browser ──
  let pending = null;
  const googleStatus = () => ({ available: auth.available(), connected: Boolean(googleTokens.get().refresh_token) });
  async function googleStart() {
    const flow = await auth.start();
    pending = { deviceCode: flow.deviceCode, expiresAt: now() + flow.expiresIn * 1000, interval: flow.interval };
    return { userCode: flow.userCode, verificationUrl: flow.verificationUrl, expiresIn: flow.expiresIn, interval: flow.interval };
  }
  async function googlePoll() {
    if (!pending) return { status: 'none' };
    if (now() > pending.expiresAt) { pending = null; return { status: 'expired' }; }
    const result = await auth.poll(pending.deviceCode);
    if (result.status === 'pending') return { status: 'pending', interval: pending.interval };
    if (result.status === 'slow_down') { pending.interval += 5; return { status: 'pending', interval: pending.interval }; }
    if (result.status !== 'done') { pending = null; return { status: result.status }; }
    pending = null;
    const before = googleTokens.get();
    googleTokens.save({ refresh_token: result.refreshToken, folder_id: before.refresh_token && before.refresh_token === result.refreshToken ? before.folder_id : undefined });
    return { status: 'connected' };
  }
  function googleCancel() { pending = null; return { status: 'none' }; }
  async function googleDisconnect() {
    if (running) throw problem('A backup is running. Wait for it to finish, then disconnect.', 'BUSY', 409);
    const { refresh_token: token } = googleTokens.get();
    if (token) await auth.revoke(token);
    googleTokens.save({ refresh_token: undefined, folder_id: undefined });
    const current = settings();
    // Backups were going to Google Drive: they stop until another destination is chosen.
    if (current.destination.type === 'gdrive' && current.enabled) {
      setConfig(CONFIG_KEY, JSON.stringify({ ...current, enabled: false }));
      const st = state();
      st.dueNow = false;
      saveState(st);
    }
    return { connected: false };
  }

  return { settings: publicSettings, rawSettings: settings, googleStatus, googleStart, googlePoll, googleCancel, googleDisconnect, saveSettings, test, status, run, tick, start, stop, isDue, isOverdue,
    listCopies, checkCopy, restoreCopy, CONFIG_KEY, STATUS_KEY };
}

module.exports = { createCloudBackup, CONFIG_KEY, STATUS_KEY, GOOGLE_KEY, backupName, timeOfName };
