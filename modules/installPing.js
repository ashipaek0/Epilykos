'use strict';
/**
 * Anonymous install count: once a day, an official build tells the project's counter that it is running.
 *
 * Sent (POST, JSON): a random install id made on first start and kept in the database (not derived from anything:
 * no serial, address, user or location), the app version, the channel (stable/dev) and the kind of install (docker,
 * appliance, windows). Nothing else: no readings, settings, devices or names. The counter (telemetry/worker.js) keeps
 * only the id with those three values and the day it was last seen, for 30 days, and does not store IP addresses.
 * The README says so under "Anonymous install count".
 *
 * Only official builds send it: a Docker image or appliance built by CI (EPILYKOS_BUILD_ID is set) or the Windows
 * installer. Development, test and source runs never do, so they are not counted. Nothing is sent until PING_URL is set.
 */
const crypto = require('crypto');
const { appVersion } = require('./version');
const { logger } = require('./logger');
const { getConfig, setConfig } = require('./database');

// The counter's address (telemetry/README.md). Empty: nothing is sent.
const PING_URL = 'https://epilykos-installs.ashipaeko.workers.dev/ping';
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_PING_MS = 5 * 60 * 1000;   // after start-up has settled
const ID_KEY = 'install_id';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let fetcher = (...a) => fetch(...a);   // replaced in tests
let timer = null, first = null;

/** An official build: one CI made (a build id) or the Windows installer. */
function isOfficialBuild(env = process.env) {
  return !!env.EPILYKOS_BUILD_ID || (process.platform === 'win32' && env.EPILYKOS_INSTALLER === 'windows');
}

/** docker, appliance (the EpilykosOS host is there), windows, or other. */
function installKind(env = process.env) {
  if (process.platform === 'win32' && env.EPILYKOS_INSTALLER === 'windows') return 'windows';
  try { if (require('./hostActions').available()) return 'appliance'; } catch (_) { /* not an appliance */ }
  return env.EPILYKOS_BUILD_ID ? 'docker' : 'other';
}

/** This install's random id, made on first use. */
function installId() {
  let id = getConfig(ID_KEY);
  if (!UUID.test(String(id || ''))) { id = crypto.randomUUID(); setConfig(ID_KEY, id); }
  return id;
}

/** Exactly what is sent. */
function payload(env = process.env) {
  return { id: installId(), version: appVersion(), channel: env.EPILYKOS_CHANNEL === 'dev' ? 'dev' : 'stable', kind: installKind(env) };   // main builds say 'latest'
}

/** Send one ping. Never throws; resolves true when the counter accepted it. */
async function ping(url = PING_URL) {
  if (!url) return false;
  try {
    const res = await fetcher(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload()), signal: AbortSignal.timeout(15000) });
    return !!res.ok;
  } catch (e) {
    logger.debug(`[install count] ${e.message}`);
    return false;
  }
}

/** Start the daily ping, on official builds only. */
function start(env = process.env) {
  if (timer || !isOfficialBuild(env) || !PING_URL) return false;
  first = setTimeout(() => { ping(); }, FIRST_PING_MS);
  timer = setInterval(() => { ping(); }, DAY_MS);
  for (const t of [first, timer]) if (t.unref) t.unref();
  return true;
}
function stop() { if (first) clearTimeout(first); if (timer) clearInterval(timer); first = timer = null; }

module.exports = { start, stop, ping, payload, installId, installKind, isOfficialBuild, PING_URL, DAY_MS, setFetchForTests: f => { fetcher = f; } };
