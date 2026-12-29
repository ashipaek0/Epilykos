'use strict';
/**
 * The Hardware and software card's data: what this computer is (a Raspberry Pi, usually), how long it has been up, how warm
 * and full it is, and what Epilykos and the system under it are running.
 *
 * Everything is read from the system itself (/proc, /sys, os, the data disk) and a value that cannot be read (another
 * operating system, a container that hides it) is left out, never guessed. The card shows the rest.
 *
 * Visitors may see the card when the owner shares it (`hardware_card_public`, off by default). They never get the host name,
 * the network address, the backup time or the database size: those are built only for a signed-in user.
 *
 * @module hardwareInfo
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getConfig, setConfig, getDb, DB_PATH } = require('./database');
const { readSpace } = require('./storageStatus');
const { listInterfaces } = require('./networkInfo');
const { appVersion } = require('./version');
const { timeZoneName } = require('./localTime');

const SHARE_KEY = 'hardware_card_public';
const CACHE_MS = 10 * 1000;

const readText = p => { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; } };

/** The device-tree model is NUL-terminated: "Raspberry Pi 5 Model B Rev 1.0". */
function parseModel(raw) {
  if (!raw) return null;
  const s = String(raw).replace(/\0/g, '').trim();
  return s ? s.slice(0, 80) : null;
}

/** MemTotal (kB) as the size on the box: a "8 GB" Pi reports about 7.8 GiB, so round up to a power of two (or a half). */
function memoryGb(raw) {
  const m = /^MemTotal:\s+(\d+)\s*kB/m.exec(raw || '');
  if (!m) return null;
  const gib = Number(m[1]) / 1048576;
  if (!(gib > 0)) return null;
  return 2 ** Math.ceil(Math.log2(gib - 0.001));
}

function parseOsRelease(raw) {
  const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(raw || '');
  return m ? m[1].trim().slice(0, 80) : null;
}

/** The CPU temperature in °C from the kernel's millidegrees; null for anything not a plausible reading. */
function parseTemperature(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const n = Number(String(raw).trim()) / 1000;
  return Number.isFinite(n) && n > -40 && n < 130 ? Math.round(n * 10) / 10 : null;
}

const inContainer = () => fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');

/** The first day of data on record, as an epoch second, or null. */
function firstDataAt(db) {
  let first = null;
  for (const table of ['history', 'history_5m']) {
    try {
      const r = db.prepare(`SELECT MIN(timestamp) AS t FROM ${table}`).get();
      if (r && Number.isFinite(r.t) && (first === null || r.t < first)) first = r.t;
    } catch (_) { /* table or column missing: skip it */ }
  }
  return first;
}

function lastBackupAt() {
  try {
    const st = JSON.parse(getConfig('cloud_backup_status') || 'null');
    return st && Number.isFinite(st.lastOkAt) ? Math.floor(st.lastOkAt / 1000) : null;
  } catch (_) { return null; }
}

function updateState() {
  try {
    const st = require('./updates').lastStatus();
    const s = st && st.state;
    return s === 'up-to-date' || s === 'available' ? s : null;
  } catch (_) { return null; }
}

const isShared = () => getConfig(SHARE_KEY) === 'true';
function setShared(on) { setConfig(SHARE_KEY, on === true ? 'true' : 'false'); cache = null; return isShared(); }

let cache = null;
/**
 * The card's figures. A visitor gets { visible: false } unless the owner has shared the card, and then only the
 * hardware and software facts, not the host name, address, backup time or database size.
 */
function view({ authed = false, now = new Date(), read = readText, db = null } = {}) {
  if (!authed && !isShared()) return { visible: false, reason: 'private' };
  const key = authed ? 'admin' : 'visitor';
  if (cache && cache.key === key && now.getTime() - cache.at < CACHE_MS) return cache.value;

  const model = parseModel(read('/proc/device-tree/model'));
  const memGb = memoryGb(read('/proc/meminfo'));
  const cpus = os.cpus() || [];
  const space = readSpace(path.dirname(DB_PATH));
  const usedPercent = space.available ? Math.round((1 - space.available_bytes / space.total_bytes) * 100) : null;
  const tempC = parseTemperature(read('/sys/class/thermal/thermal_zone0/temp'));
  const uptime = Math.floor(os.uptime());

  const value = {
    visible: true, authed,
    generatedAt: Math.floor(now.getTime() / 1000),
    machine: {
      model: model || null,
      isPi: /raspberry pi/i.test(model || ''),
      memoryGb: memGb,
      cpuCores: cpus.length || null,
      arch: os.arch(),
      uptimeSeconds: Number.isFinite(uptime) && uptime > 0 ? uptime : null,
      tempC,
      diskUsedPercent: usedPercent,
      diskTotalGb: space.available ? Math.round(space.total_bytes / 1e9) : null,
      diskFreeGb: space.available ? Math.round(space.available_bytes / 1e8) / 10 : null,
    },
    software: {
      epilykos: appVersion(),
      update: updateState(),
      os: parseOsRelease(read('/etc/os-release')),
      inContainer: inContainer(),
      kernel: os.release(),
      node: process.versions.node,
      timeZone: timeZoneName(),
    },
  };
  if (authed) {
    const first = firstDataAt(db || getDb());
    let dbBytes = null;
    try { dbBytes = fs.statSync(DB_PATH).size; } catch (_) { /* no file yet */ }
    value.software.databaseMb = dbBytes === null ? null : Math.max(1, Math.round(dbBytes / 1048576));
    value.software.historyDays = first ? Math.max(0, Math.floor((now.getTime() / 1000 - first) / 86400)) : null;
    value.software.lastBackupAt = lastBackupAt();
    const nic = listInterfaces()[0];
    value.network = nic ? { kind: nic.kind, address: nic.ipv4[0] || nic.ipv6[0] || null } : null;
    value.machine.hostname = inContainer() ? null : os.hostname();
    value.shared = isShared();
  }
  cache = { key, at: now.getTime(), value };
  return value;
}

module.exports = { view, isShared, setShared, parseModel, memoryGb, parseOsRelease, parseTemperature, SHARE_KEY };
