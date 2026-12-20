'use strict';
/**
 * The public API, version 1 (mounted at /api/v1). For scripts, agents and other programs; the web pages use
 * their own routes, which change whenever the pages do. This one keeps its shapes: a change that would break
 * a client becomes /api/v2, and v1 keeps working alongside it. The description is at /api/v1/openapi.json
 * (modules/apiV1Spec.js), and test/api-v1.test.js holds both to the shapes.
 *
 * Conventions:
 *   - Sign in with an API token (Authorization: Bearer …; modules/apiTokens.js) or a browser session.
 *   - Replies are JSON objects, never bare arrays, so fields can be added without breaking anyone.
 *   - Times are ISO 8601 in UTC. Readings carry their unit and how old they are.
 *   - Errors are { error: "what went wrong", code: "machine_readable" } with a matching HTTP status.
 *   - Changes go through the same checks as the pages: profile limits and the read-back for device settings,
 *     validation for automations, "Allow device changes", and the Controls unlock (a control or admin token
 *     counts as unlocked; a browser session unlocks on the Controls page). Every change is in the change log.
 *
 * @module routes/v1
 */
const express = require('express');
const controls = require('../modules/deviceControls');
const automations = require('../modules/automations');
const metrics = require('../modules/metrics');
const { getDb } = require('../modules/database');
const { logger } = require('../modules/logger');

const router = express.Router();
const { store, engine } = automations;
const HOUR = 3600 * 1000;

// ── Helpers ──────────────────────────────────────────────────────────────────

const iso = ms => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null);
const body = req => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
function fail(res, status, code, error, extra) { return res.status(status).json({ error, code, ...(extra || {}) }); }
const actor = req => (req.apiToken ? `token:${req.apiToken.name}` : 'admin');

/** Writes that change what devices will do need the Controls unlock (a control or admin token counts as unlocked). */
function unlocked(req, res, next) {
  if (controls.unlockedUntil(req)) return next();
  fail(res, 423, 'locked', 'Changes are locked. Unlock them on the Controls page, or use a control or admin API token.');
}

function intParam(value, { min, max, fallback }) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : NaN;
}

function readingOf(name, m, nowMs) {
  return {
    name,
    value: m.value,
    type: m.type || 'number',
    unit: m.unit || null,
    time: iso(m.timestamp),
    ageSeconds: Number.isFinite(Number(m.timestamp)) ? Math.max(0, Math.round((nowMs - Number(m.timestamp)) / 1000)) : null,
  };
}

const AUTOMATION_META = ['id', 'created_at', 'updated_at', 'paused_until', 'updated_by'];
/** An automation: its definition (the same shape POST and PUT take, so it can be sent back as is) and its state. */
function automationOf(a, nowMs) {
  const definition = {};
  for (const [k, v] of Object.entries(a)) if (!AUTOMATION_META.includes(k)) definition[k] = v;
  const s = engine.status(a.id);
  return {
    id: a.id,
    name: a.name,
    enabled: a.enabled,
    suspended: store.isTakenOver(a, nowMs),
    suspendedUntil: a.paused_until > 0 ? iso(a.paused_until) : null,
    suspendedUntilResumed: a.paused_until === -1,
    state: s ? { active: !!s.active, branch: s.branch || null, note: s.note || '', waiting: !!s.pending, inActiveHours: s.inHours } : null,
    definition,
    createdAt: iso(a.created_at),
    updatedAt: iso(a.updated_at),
    updatedBy: a.updated_by || null,
  };
}

function audit(req, label, a, detail) {
  controls.logAttempt({ source: 'automations', label, target: a && a.name, device: a && String(a.id), outcome: 'done', detail }, req);
}

function automationById(req, res) {
  const id = Number(req.params.id);
  const a = Number.isInteger(id) && id > 0 ? store.get(id) : null;
  if (!a) fail(res, 404, 'not_found', 'There is no automation with that id.');
  return a;
}

const SETTING_FIELDS = ['name', 'label', 'description', 'type', 'unit', 'min', 'max', 'step', 'allowed', 'labels', 'writable', 'blockedReason'];
function settingOf(s) {
  const out = {};
  for (const k of SETTING_FIELDS) if (s[k] !== undefined && s[k] !== null && s[k] !== '') out[k] = s[k];
  if (out.writable === undefined) out.writable = true;
  return out;
}

// ── Signed in, or nothing ────────────────────────────────────────────────────

router.use((req, res, next) => {
  if (req.session && req.session.authenticated) return next();
  fail(res, 401, 'unauthenticated', 'Send an API token (Authorization: Bearer …) or sign in.');
});

// ── About ────────────────────────────────────────────────────────────────────

router.get('/', (req, res) => {
  let appVersion = null;
  try { appVersion = require('../modules/version').appVersion(); } catch (_) { /* unknown */ }
  res.json({
    apiVersion: 1,
    appVersion,
    time: new Date().toISOString(),
    timeZone: require('../modules/localTime').timeZoneName(),
    caller: req.apiToken ? { via: 'token', name: req.apiToken.name, scope: req.apiToken.scope } : { via: 'session' },
    description: '/api/v1/openapi.json',
  });
});

router.get('/openapi.json', (req, res) => res.json(require('../modules/apiV1Spec').spec()));

// ── Readings ─────────────────────────────────────────────────────────────────

router.get('/readings', (req, res) => {
  const nowMs = Date.now();
  const all = metrics.getCurrentMetrics();
  let names = Object.keys(all).sort();
  if (typeof req.query.names === 'string' && req.query.names.trim()) {
    const wanted = new Set(req.query.names.split(',').map(s => s.trim()).filter(Boolean));
    names = names.filter(n => wanted.has(n));
  }
  res.json({ readings: names.map(n => readingOf(n, all[n], nowMs)) });
});

router.get('/readings/:name', (req, res) => {
  const m = metrics.getCurrentMetrics()[req.params.name];
  if (!m) return fail(res, 404, 'not_found', 'There is no reading with that name. GET /api/v1/readings lists them.');
  res.json({ reading: readingOf(req.params.name, m, Date.now()) });
});

router.get('/readings/:name/history', (req, res) => {
  const name = req.params.name;
  if (name.length > 128) return fail(res, 400, 'invalid', 'The name is too long.');
  const hours = intParam(req.query.hours, { min: 1, max: 8760, fallback: 24 });
  if (Number.isNaN(hours)) return fail(res, 400, 'invalid', 'hours must be a whole number from 1 to 8760.');
  const maxPoints = intParam(req.query.maxPoints, { min: 10, max: 100000, fallback: undefined });
  if (Number.isNaN(maxPoints)) return fail(res, 400, 'invalid', 'maxPoints must be a whole number from 10 to 100000.');
  const known = getDb().prepare('SELECT unit FROM latest_metrics WHERE metric = ?').get(name);
  if (!known) return fail(res, 404, 'not_found', 'There is no reading with that name. GET /api/v1/readings lists them.');
  const to = Date.now();
  const points = metrics.getMetricHistory(name, hours, maxPoints ? { maxPoints } : {});
  res.json({ name, unit: known.unit || null, from: iso(to - hours * HOUR), to: iso(to), points: points.map(p => ({ time: iso(p.timestamp), value: p.value })) });
});

// ── Devices and their settings ───────────────────────────────────────────────

router.get('/devices', (req, res) => {
  const devices = controls.listDevices().map(d => ({
    name: d.name,
    kind: d.kind,
    profile: d.profile || null,
    profileName: d.profileName || null,
    note: d.note || null,
    settings: (d.settings || []).map(settingOf),
  }));
  res.json({ devicesWritable: controls.writesEnabled(), devices });
});

router.get('/devices/changes', (req, res) => {
  const limit = intParam(req.query.limit, { min: 1, max: 500, fallback: 100 });
  if (Number.isNaN(limit)) return fail(res, 400, 'invalid', 'limit must be a whole number from 1 to 500.');
  res.json({
    changes: controls.recentLog(limit).map(e => ({
      time: iso(e.ts), source: e.source, device: e.device, setting: e.target, label: e.label,
      from: e.old_value, to: e.new_value, outcome: e.outcome, detail: e.detail,
    })),
  });
});

function findDeviceSetting(req, res) {
  const dev = controls.listDevices().find(d => d.name === req.params.device);
  if (!dev) { fail(res, 404, 'not_found', 'There is no device with that name. GET /api/v1/devices lists them.'); return null; }
  const setting = (dev.settings || []).find(s => s.name === req.params.setting);
  if (!setting) { fail(res, 404, 'not_found', 'That device has no setting with that name. GET /api/v1/devices lists them.'); return null; }
  return { dev, setting };
}

router.get('/devices/:device/settings/:setting', async (req, res) => {
  if (!findDeviceSetting(req, res)) return;
  const r = await controls.readSetting(req.params.device, req.params.setting);
  if (r.error) return fail(res, 502, 'device_error', r.error);
  res.json({ device: req.params.device, setting: req.params.setting, value: r.value, inRange: r.inRange !== false, time: new Date().toISOString() });
});

router.put('/devices/:device/settings/:setting', unlocked, async (req, res) => {
  if (!findDeviceSetting(req, res)) return;
  const b = body(req);
  if (b.value === undefined) return fail(res, 400, 'invalid', 'Send the new value as "value", and the value you read as "expected".');
  if (!controls.writesEnabled()) return fail(res, 403, 'device_changes_off', controls.writeRefusal());
  const r = await controls.changeSetting({ device: req.params.device, setting: req.params.setting, value: b.value, expected: b.expected }, req, { source: 'api-v1' });
  if (r.success) return res.json({ success: true, device: req.params.device, setting: req.params.setting, value: r.value, unchanged: !!r.unchanged });
  if (r.written) return fail(res, 502, 'not_confirmed', r.error, { value: r.value === undefined ? null : r.value });
  fail(res, 409, r.current !== undefined ? 'changed_since_read' : 'refused', r.error, r.current !== undefined ? { current: r.current } : undefined);
});

// ── Automations ──────────────────────────────────────────────────────────────

router.get('/automations', (req, res) => {
  const nowMs = Date.now();
  res.json({ paused: automations.isPaused(), automations: store.list().map(a => automationOf(a, nowMs)) });
});

router.get('/automations/targets', (req, res) => {
  const nowMs = Date.now();
  let all = {};
  try { all = metrics.getCurrentMetrics(); } catch (_) { /* none yet */ }
  res.json({
    targets: automations.buildCatalog(),
    readings: Object.keys(all).sort().map(n => readingOf(n, all[n], nowMs)),
  });
});

router.get('/automations/runs', (req, res) => {
  const limit = intParam(req.query.limit, { min: 1, max: 500, fallback: 100 });
  const id = intParam(req.query.id, { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: undefined });
  if (Number.isNaN(limit) || Number.isNaN(id)) return fail(res, 400, 'invalid', 'limit is 1 to 500, and id an automation id.');
  res.json({
    runs: store.recentRuns(limit, id).map(r => ({
      id: r.id, time: iso(r.ts), automationId: r.automation_id, name: r.name, branch: r.branch, step: r.step,
      target: r.target, wanted: r.wanted, outcome: r.outcome, detail: r.detail,
    })),
  });
});

router.post('/automations/validate', (req, res) => {
  const v = automations.validate(body(req));
  res.json({ ok: v.ok, errors: v.errors });
});

router.post('/automations/dry-run', async (req, res) => {
  const v = automations.validate(body(req));
  if (!v.ok) return fail(res, 400, 'invalid', v.errors.join('. '), { errors: v.errors });
  try {
    res.json({ dryRun: await engine.dryRun(v.def) });
  } catch (e) {
    logger.error('Automation dry run (API):', e.message);
    fail(res, 500, 'internal', 'Could not test it.');
  }
});

router.post('/automations', unlocked, (req, res) => {
  const v = automations.validate(body(req));
  if (!v.ok) return fail(res, 400, 'invalid', v.errors.join('. '), { errors: v.errors });
  const a = store.create(v.def, actor(req));
  audit(req, 'Automation created', a, v.def.enabled ? 'enabled' : 'off');
  res.status(201).json({ automation: automationOf(a, Date.now()) });
});

router.get('/automations/:id', (req, res) => {
  const a = automationById(req, res);
  if (a) res.json({ automation: automationOf(a, Date.now()) });
});

router.put('/automations/:id', unlocked, (req, res) => {
  const a = automationById(req, res);
  if (!a) return;
  const v = automations.validate(body(req));
  if (!v.ok) return fail(res, 400, 'invalid', v.errors.join('. '), { errors: v.errors });
  const changed = store.update(a.id, v.def, actor(req));
  audit(req, 'Automation changed', changed);
  res.json({ automation: automationOf(changed, Date.now()) });
});

router.delete('/automations/:id', (req, res) => {
  const a = automationById(req, res);
  if (!a) return;
  store.remove(a.id);
  audit(req, 'Automation deleted', a);
  res.json({ deleted: true, id: a.id });
});

router.post('/automations/:id/enable', unlocked, (req, res) => {
  const a = automationById(req, res);
  if (!a) return;
  const changed = store.setEnabled(a.id, true, actor(req));
  audit(req, 'Automation turned on', changed);
  res.json({ automation: automationOf(changed, Date.now()) });
});

router.post('/automations/:id/disable', (req, res) => {
  const a = automationById(req, res);
  if (!a) return;
  const changed = store.setEnabled(a.id, false, actor(req));
  audit(req, 'Automation turned off', changed);
  res.json({ automation: automationOf(changed, Date.now()) });
});

router.post('/automations/:id/suspend', (req, res) => {
  const a = automationById(req, res);
  if (!a) return;
  const b = body(req);
  let until;
  if (b.untilResumed === true) until = -1;
  else {
    const hours = b.hours === undefined ? 1 : Number(b.hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 72) return fail(res, 400, 'invalid', 'hours is more than 0 and at most 72, or send "untilResumed": true.');
    until = Date.now() + hours * HOUR;
  }
  const changed = store.setPause(a.id, until);
  audit(req, 'Automation suspended', changed, until === -1 ? 'until resumed' : `for ${Math.round((until - Date.now()) / 60000)} min`);
  res.json({ automation: automationOf(changed, Date.now()) });
});

router.post('/automations/:id/resume', (req, res) => {
  const a = automationById(req, res);
  if (!a) return;
  const changed = store.setPause(a.id, 0);
  audit(req, 'Automation resumed', changed);
  res.json({ automation: automationOf(changed, Date.now()) });
});

// Stopping every automation needs no unlock; starting them again does.
router.post('/automations/pause', (req, res) => {
  automations.setPaused(true);
  controls.logAttempt({ source: 'automations', label: 'Automations paused', outcome: 'done' }, req);
  res.json({ paused: true });
});
router.post('/automations/unpause', unlocked, (req, res) => {
  automations.setPaused(false);
  controls.logAttempt({ source: 'automations', label: 'Automations resumed', outcome: 'done' }, req);
  res.json({ paused: false });
});

// ── Notices and health ───────────────────────────────────────────────────────

router.get('/notices', async (req, res) => {
  const s = await require('../modules/notices').status();
  res.json({ notices: (s.notices || []).map(n => ({ id: n.id, severity: n.severity, message: n.message })) });
});

router.get('/health', async (req, res) => {
  const nowMs = Date.now();
  const view = require('./setupHealth').view();
  const row = getDb().prepare('SELECT MAX(timestamp) AS t FROM latest_metrics').get();
  const newest = row && row.t ? Number(row.t) * 1000 : null;
  let notices = [];
  try { notices = ((await require('../modules/notices').status()).notices || []).map(n => ({ id: n.id, severity: n.severity, message: n.message })); } catch (_) { /* reported by /notices */ }
  res.json({
    attention: view.attention,
    checks: view.checks.map(c => ({ id: c.id, level: c.level, title: c.title, detail: c.detail || null, fix: c.fix || null, dismissed: !!c.dismissed })),
    notices,
    newestReading: iso(newest),
    newestReadingAgeSeconds: newest ? Math.max(0, Math.round((nowMs - newest) / 1000)) : null,
    automationsPaused: automations.isPaused(),
    devicesWritable: controls.writesEnabled(),
  });
});

// ── Anything else under /api/v1 ──────────────────────────────────────────────

router.use((req, res) => fail(res, 404, 'not_found', 'No such endpoint in API v1. See /api/v1/openapi.json.'));
// Express's own errors (a body that isn't JSON, a throw in a handler) in the same shape.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return fail(res, 400, 'invalid_json', 'The body is not valid JSON.');
  logger.error(`API v1 ${req.method} ${req.originalUrl.split('?')[0]}: ${err && err.message}`);
  fail(res, 500, 'internal', 'Something went wrong on the box. The log has the details.');
});

module.exports = router;
