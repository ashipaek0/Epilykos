'use strict';
/**
 * Maintenance reminders, shown on the dashboard and in Settings to a signed-in user:
 *
 *   data-space  the DATA partition is running out of room (appliance only)
 *   secrets     saved passwords or tokens this box can't decrypt (usually a backup restored onto a new box)
 *   database    the last database check found problems
 *   backup      no backup has been downloaded for 30 days (snapshots on the box don't replace an off-box backup)
 *   storage     the SD card is smaller than 32 GB (appliance only)
 *   clock       the clock isn't synchronised, so new readings may get the wrong time
 */
const fs = require('node:fs');
const path = require('node:path');
const { getConfig, setConfig, DB_PATH, unreadableSecrets } = require('./database');
const { readSpace } = require('./storageStatus');
const dbCheck = require('./dbCheck');
const host = require('./hostActions');

const MONTH_MS = 30 * 86400000;
const HOST_STATUS_MS = 60000;   // ask the appliance for its status at most once a minute

let cachedHost = null;
let cachedAt = 0;

/**
 * Whether the "download a backup" reminder is due: 30 days after the last download (or after the reminder was first
 * checked, on a box that never had one), unless it was snoozed.
 */
function backupState(now = Date.now()) {
  let first = Number(getConfig('backup_reminder_started'));
  if (!first) { first = now; setConfig('backup_reminder_started', String(first)); }
  const last = getConfig('backup_downloaded_at') || null;
  const snoozed = Number(getConfig('backup_reminder_until')) || 0;
  const age = now - (Date.parse(last) || first);
  return { last, due: now >= snoozed && age >= MONTH_MS };
}

/**
 * Whether the clock is synchronised: from the appliance's status, or from EPILYKOS_CLOCK_FILE when that is set (a
 * file the host keeps up to date; one not touched for a minute counts as not synchronised).
 */
function clockState() {
  let clock = cachedHost && cachedHost.clock;
  const clockFile = process.env.EPILYKOS_CLOCK_FILE;
  if (clockFile) {
    try {
      const fresh = Date.now() - fs.statSync(clockFile).mtimeMs < 60000;
      clock = fresh ? JSON.parse(fs.readFileSync(clockFile, 'utf8')) : { synchronized: false };
    } catch (_) { clock = { synchronized: false }; }
  }
  return clock;
}

/** Every reminder that applies now, with the state behind them. */
async function status(now = Date.now()) {
  const backup = backupState(now);
  const database = { last: dbCheck.last(), running: dbCheck.busy() };
  if (host.available() && now - cachedAt > HOST_STATUS_MS) {
    try {
      const reply = await host.call('status');
      if (reply.ok) { cachedHost = reply; cachedAt = now; }
    } catch (_) { /* keep the last answer */ }
  }
  const clock = clockState();
  const notices = [];

  const dataStorage = host.available() ? readSpace(path.dirname(DB_PATH)) : null;
  if (dataStorage && (dataStorage.state === 'warning' || dataStorage.state === 'critical')) {
    notices.push({
      id: 'data-space',
      severity: dataStorage.state,
      message: dataStorage.state === 'critical'
        ? 'DATA is critically low on free space. Monitoring may stop when storage fills. Review storage and backup options.'
        : 'DATA free space is low. Review storage before creating backups, restoring data or installing updates.',
      href: '/settings#system',
    });
  }

  // Secrets that are simply made again (the web push keys) aren't worth a warning.
  const lost = unreadableSecrets().filter(label => !/made again automatically/.test(label));
  if (lost.length) {
    notices.push({
      id: 'secrets',
      severity: 'warning',
      message: `This box cannot read some saved passwords and tokens: ${lost.join(', ')}. They were saved with a different encryption key, usually because a backup was restored onto a new box. Enter them again in Settings. The old box's data/encryption-key would bring them back.`,
      href: '/settings',
    });
  }

  if (database.last && !database.last.ok) {
    notices.push({ id: 'database', message: 'The database check found problems. Download a backup and review restore options.', href: '/settings#backup' });
  }
  if (backup.due) {
    notices.push({ id: 'backup', message: 'Save a backup somewhere outside this appliance. Your last download was over 30 days ago, or no download has been recorded.', href: '/settings#backup' });
  }
  if (cachedHost && cachedHost.storage && cachedHost.storage.undersized) {
    notices.push({ id: 'storage', message: 'This SD card is smaller than 32 GB. Snapshots and restore space may not fit; use a 32 GB or larger card (64 GB recommended).', href: '/settings#system' });
  }
  if (clock && clock.synchronized === false) {
    notices.push({ id: 'clock', message: 'The appliance clock is not synchronized. New readings may have incorrect times.', href: '/settings#system' });
  }
  return { backup, database, clock, data_storage: dataStorage, notices };
}

module.exports = { status, backupState, MONTH_MS };
