'use strict';
/**
 * API v1's operations, shared by its two front ends: the REST routes (routes/v1.js) and the MCP tools
 * (modules/mcpServer.js). Each operation takes the request (for who is asking: the token, the unlock,
 * the change log) and its input, and returns { status, body }. Limits, the unlock and logging live here
 * once, so the two front ends can't drift apart.
 *
 * Conventions (see routes/v1.js): replies are objects; times are ISO 8601 UTC; errors are
 * { error, code } with a matching status.
 *
 * @module modules/apiV1
 */
const controls = require('./deviceControls');
const automations = require('./automations');
const metrics = require('./metrics');
const { getDb } = require('./database');
const { logger } = require('./logger');

const { store, engine } = automations;
const HOUR = 3600 * 1000;

// ── Helpers ──────────────────────────────────────────────────────────────────

const iso = ms => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null);
const ok = (body, status = 200) => ({ status, body });
const fail = (status, code, error, extra) => ({ status, body: { error, code, ...(extra || {}) } });
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const actor = req => (req.apiToken ? `token:${req.apiToken.name}` : 'admin');
const LOCKED = () => fail(423, 'locked', 'Changes are locked. Unlock them on the Controls page, or use a control or admin API token.');

function intParam(value, { min, max, fallback }) {
  if (value === undefined || value === null || value === '') return fallback;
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
/** An automation: its definition (the same shape create and replace take, so it can be sent back as is) and its state. */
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
const automationReply = a => ok({ automation: automationOf(a, Date.now()) });

function audit(req, label, a, detail) {
  controls.logAttempt({ source: 'automations', label, target: a && a.name, device: a && String(a.id), outcome: 'done', detail }, req);
}

function findAutomation(id) {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? store.get(n) : null;
}
const NO_AUTOMATION = () => fail(404, 'not_found', 'There is no automation with that id.');

const SETTING_FIELDS = ['name', 'label', 'description', 'type', 'unit', 'min', 'max', 'step', 'allowed', 'labels', 'group', 'caution', 'writable', 'blockedReason'];
function settingOf(s) {
  const out = {};
  for (const k of SETTING_FIELDS) if (s[k] !== undefined && s[k] !== null && s[k] !== '') out[k] = s[k];
  if (out.writable === undefined) out.writable = true;
  if (s.caution) { out.writable = false; out.blockedReason = 'Changed on the Controls page only, after confirming a warning'; }
  return out;
}

function findDeviceSetting(device, setting) {
  const dev = controls.listDevices().find(d => d.name === device);
  if (!dev) return { error: fail(404, 'not_found', 'There is no device with that name. List them with the devices endpoint.') };
  const s = (dev.settings || []).find(x => x.name === setting);
  if (!s) return { error: fail(404, 'not_found', 'That device has no setting with that name. List them with the devices endpoint.') };
  return { dev, setting: s };
}

async function noticesList() {
  const s = await require('./notices').status();
  return (s.notices || []).map(n => ({ id: n.id, severity: n.severity, message: n.message }));
}

// ── Operations ───────────────────────────────────────────────────────────────

function about(req) {
  let appVersion = null;
  try { appVersion = require('./version').appVersion(); } catch (_) { /* unknown */ }
  return ok({
    apiVersion: 1,
    appVersion,
    time: new Date().toISOString(),
    timeZone: require('./localTime').timeZoneName(),
    caller: req.apiToken ? { via: 'token', name: req.apiToken.name, scope: req.apiToken.scope } : { via: 'session' },
    description: '/api/v1/openapi.json',
  });
}

function listReadings(req, { names } = {}) {
  const nowMs = Date.now();
  const all = metrics.getCurrentMetrics();
  let keys = Object.keys(all).sort();
  const wanted = Array.isArray(names) ? names : typeof names === 'string' && names.trim() ? names.split(',') : null;
  if (wanted) {
    const set = new Set(wanted.map(s => String(s).trim()).filter(Boolean));
    keys = keys.filter(n => set.has(n));
  }
  return ok({ readings: keys.map(n => readingOf(n, all[n], nowMs)) });
}

function getReading(req, { name }) {
  const m = metrics.getCurrentMetrics()[name];
  if (!m) return fail(404, 'not_found', 'There is no reading with that name. List them with the readings endpoint.');
  return ok({ reading: readingOf(name, m, Date.now()) });
}

function readingHistory(req, { name, hours, maxPoints }) {
  name = String(name || '');
  if (!name || name.length > 128) return fail(400, 'invalid', 'Give a reading name (up to 128 characters).');
  const h = intParam(hours, { min: 1, max: 8760, fallback: 24 });
  if (Number.isNaN(h)) return fail(400, 'invalid', 'hours must be a whole number from 1 to 8760.');
  const mp = intParam(maxPoints, { min: 10, max: 100000, fallback: undefined });
  if (Number.isNaN(mp)) return fail(400, 'invalid', 'maxPoints must be a whole number from 10 to 100000.');
  const known = getDb().prepare('SELECT unit FROM latest_metrics WHERE metric = ?').get(name);
  if (!known) return fail(404, 'not_found', 'There is no reading with that name. List them with the readings endpoint.');
  const to = Date.now();
  const points = metrics.getMetricHistory(name, h, mp ? { maxPoints: mp } : {});
  return ok({ name, unit: known.unit || null, from: iso(to - h * HOUR), to: iso(to), points: points.map(p => ({ time: iso(p.timestamp), value: p.value })) });
}

function listDevices() {
  const devices = controls.listDevices().map(d => ({
    name: d.name,
    kind: d.kind,
    profile: d.profile || null,
    profileName: d.profileName || null,
    note: d.note || null,
    settings: (d.settings || []).map(settingOf),
  }));
  return ok({ devicesWritable: controls.writesEnabled(), devices });
}

function listChanges(req, { limit } = {}) {
  const n = intParam(limit, { min: 1, max: 500, fallback: 100 });
  if (Number.isNaN(n)) return fail(400, 'invalid', 'limit must be a whole number from 1 to 500.');
  return ok({
    changes: controls.recentLog(n).map(e => ({
      time: iso(e.ts), source: e.source, device: e.device, setting: e.target, label: e.label,
      from: e.old_value, to: e.new_value, outcome: e.outcome, detail: e.detail,
    })),
  });
}

async function readSetting(req, { device, setting }) {
  const found = findDeviceSetting(device, setting);
  if (found.error) return found.error;
  const r = await controls.readSetting(device, setting);
  if (r.error) return fail(502, 'device_error', r.error);
  return ok({ device, setting, value: r.value, inRange: r.inRange !== false, time: new Date().toISOString() });
}

async function changeSetting(req, { device, setting, value, expected }) {
  if (!controls.unlockedUntil(req)) return LOCKED();
  const found = findDeviceSetting(device, setting);
  if (found.error) return found.error;
  if (value === undefined) return fail(400, 'invalid', 'Send the new value as "value", and the value you read as "expected".');
  if (!controls.writesEnabled()) return fail(403, 'device_changes_off', controls.writeRefusal());
  const r = await controls.changeSetting({ device, setting, value, expected }, req, { source: 'api-v1' });
  if (r.success) return ok({ success: true, device, setting, value: r.value, unchanged: !!r.unchanged });
  if (r.written) return fail(502, 'not_confirmed', r.error, { value: r.value === undefined ? null : r.value });
  return r.current !== undefined ? fail(409, 'changed_since_read', r.error, { current: r.current }) : fail(409, 'refused', r.error);
}

function listAutomations() {
  const nowMs = Date.now();
  return ok({ paused: automations.isPaused(), automations: store.list().map(a => automationOf(a, nowMs)) });
}

function automationTargets() {
  const nowMs = Date.now();
  let all = {};
  try { all = metrics.getCurrentMetrics(); } catch (_) { /* none yet */ }
  return ok({ targets: automations.buildCatalog(), readings: Object.keys(all).sort().map(n => readingOf(n, all[n], nowMs)) });
}

function automationRuns(req, { id, limit } = {}) {
  const n = intParam(limit, { min: 1, max: 500, fallback: 100 });
  const a = intParam(id, { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: undefined });
  if (Number.isNaN(n) || Number.isNaN(a)) return fail(400, 'invalid', 'limit is 1 to 500, and id an automation id.');
  return ok({
    runs: store.recentRuns(n, a).map(r => ({
      id: r.id, time: iso(r.ts), automationId: r.automation_id, name: r.name, branch: r.branch, step: r.step,
      target: r.target, wanted: r.wanted, outcome: r.outcome, detail: r.detail,
    })),
  });
}

function validateAutomation(req, { definition }) {
  const v = automations.validate(obj(definition));
  return ok({ ok: v.ok, errors: v.errors });
}

async function dryRunAutomation(req, { definition }) {
  const v = automations.validate(obj(definition));
  if (!v.ok) return fail(400, 'invalid', v.errors.join('. '), { errors: v.errors });
  try {
    return ok({ dryRun: await engine.dryRun(v.def) });
  } catch (e) {
    logger.error('Automation dry run (API):', e.message);
    return fail(500, 'internal', 'Could not test it.');
  }
}

function createAutomation(req, { definition }) {
  if (!controls.unlockedUntil(req)) return LOCKED();
  const v = automations.validate(obj(definition));
  if (!v.ok) return fail(400, 'invalid', v.errors.join('. '), { errors: v.errors });
  const a = store.create(v.def, actor(req));
  audit(req, 'Automation created', a, v.def.enabled ? 'enabled' : 'off');
  return ok({ automation: automationOf(a, Date.now()) }, 201);
}

function getAutomation(req, { id }) {
  const a = findAutomation(id);
  return a ? automationReply(a) : NO_AUTOMATION();
}

function replaceAutomation(req, { id, definition }) {
  if (!controls.unlockedUntil(req)) return LOCKED();
  const a = findAutomation(id);
  if (!a) return NO_AUTOMATION();
  const v = automations.validate(obj(definition));
  if (!v.ok) return fail(400, 'invalid', v.errors.join('. '), { errors: v.errors });
  const changed = store.update(a.id, v.def, actor(req));
  audit(req, 'Automation changed', changed);
  return automationReply(changed);
}

function deleteAutomation(req, { id }) {
  const a = findAutomation(id);
  if (!a) return NO_AUTOMATION();
  store.remove(a.id);
  audit(req, 'Automation deleted', a);
  return ok({ deleted: true, id: a.id });
}

function setAutomationEnabled(req, { id, enabled }) {
  if (enabled && !controls.unlockedUntil(req)) return LOCKED();
  const a = findAutomation(id);
  if (!a) return NO_AUTOMATION();
  const changed = store.setEnabled(a.id, !!enabled, actor(req));
  audit(req, enabled ? 'Automation turned on' : 'Automation turned off', changed);
  return automationReply(changed);
}

function suspendAutomation(req, { id, hours, untilResumed }) {
  const a = findAutomation(id);
  if (!a) return NO_AUTOMATION();
  let until;
  if (untilResumed === true) until = -1;
  else {
    const h = hours === undefined || hours === null ? 1 : Number(hours);
    if (!Number.isFinite(h) || h <= 0 || h > 72) return fail(400, 'invalid', 'hours is more than 0 and at most 72, or set untilResumed to true.');
    until = Date.now() + h * HOUR;
  }
  const changed = store.setPause(a.id, until);
  audit(req, 'Automation suspended', changed, until === -1 ? 'until resumed' : `for ${Math.round((until - Date.now()) / 60000)} min`);
  return automationReply(changed);
}

function resumeAutomation(req, { id }) {
  const a = findAutomation(id);
  if (!a) return NO_AUTOMATION();
  const changed = store.setPause(a.id, 0);
  audit(req, 'Automation resumed', changed);
  return automationReply(changed);
}

/** Stopping every automation needs no unlock; starting them again does. */
function setAutomationsPaused(req, { paused }) {
  if (!paused && !controls.unlockedUntil(req)) return LOCKED();
  automations.setPaused(!!paused);
  controls.logAttempt({ source: 'automations', label: paused ? 'Automations paused' : 'Automations resumed', outcome: 'done' }, req);
  return ok({ paused: !!paused });
}

// ── Dashboard cards (modules/cardCatalog.js) ─────────────────────────────────

async function listCardTypes(req, { group } = {}) {
  const all = await require('./cardCatalog').listTypes();
  const g = typeof group === 'string' && group.trim() ? group.trim().toLowerCase() : null;
  return ok({
    cardTypes: all.filter(t => !g || t.group.toLowerCase() === g).map(t => ({
      type: t.type, name: t.name, description: t.description, group: t.group, placement: t.placement, agents: t.agents,
      defaultSize: t.defaultSize, recommendedSize: t.recommendedSize, ...(t.minSize ? { minSize: t.minSize } : {}),
    })),
    grid: 'Sizes are in cells of the standard grid: 12 columns, 50 px rows. On a 24-column grid double them (rows 25 px); on a 60-column grid multiply by 5 (rows 10 px).',
    sizes: 'minSize: the smallest size, measured in a browser, at which the card shows everything with nothing cut off, squeezed or overlapping, on a computer screen. recommendedSize: use it unless the layout needs otherwise. A card with more rows or longer names than usual needs more.',
  });
}

async function getCardType(req, { type }) {
  const t = await require('./cardCatalog').getType(String(type || ''));
  return t ? ok({ cardType: t }) : fail(404, 'not_found', 'There is no card type with that name. List them with the card types endpoint.');
}

/** Checks a card against the catalog and the readings there are. Saves nothing. */
async function checkCard(req, { card, placement }) {
  if (placement !== undefined && placement !== 'dashboard' && placement !== 'controls') return fail(400, 'invalid', 'placement is dashboard or controls.');
  const readings = new Set(Object.keys(metrics.getCurrentMetrics()));
  const r = await require('./cardCatalog').checkBlock(obj(card) === card ? card : null, { readings, placement: placement || 'dashboard', byAgent: !!req.apiToken });
  return ok(r);
}

// ── Dashboards and drafts (modules/dashboardDrafts.js) ───────────────────────

const PERSON_ONLY = () => fail(403, 'person_required', 'Only a person signed in to Epilykos can do this: open the draft on the dashboard page (?draft=<id>) and publish it there.');
const drafts = () => require('./dashboardDrafts');
const readingNames = () => new Set(Object.keys(metrics.getCurrentMetrics()));
const by = req => (req.apiToken ? `token:${req.apiToken.name}` : 'admin');
/** A drafts error ({ status, code, extra }) as a reply; anything else is thrown on. */
function draftError(e) {
  if (e && e.status && e.code) return fail(e.status, e.code, e.message, e.extra);
  throw e;
}
const draftView = (d, warnings) => ({ draft: { ...d, cards: d.layout, layout: undefined }, previewUrl: `/?draft=${encodeURIComponent(d.id)}`, ...(warnings ? { warnings } : {}) });

function listDashboards() {
  const config = require('./dashboard-config').getDashboardConfig();
  const visible = require('./dashboardVisibility').visibleIds(config, {
    desktop: require('./database').getConfig('desktop_dashboard'), mobile: require('./database').getConfig('mobile_dashboard'), extra: require('./database').getConfig('public_dashboards'),
  });
  return ok({
    dashboards: config.dashboards.map(d => ({ id: d.id, name: d.name, cards: (d.layout || []).length, visibleToVisitors: visible.has ? visible.has(d.id) : visible.includes(d.id), ...(d.grid ? { grid: d.grid } : {}) })),
  });
}

function getDashboard(req, { id }) {
  const d = require('./dashboard-config').getDashboardConfig().dashboards.find(x => x.id === String(id));
  if (!d) return fail(404, 'not_found', 'There is no dashboard with that id.');
  return ok({ dashboard: { id: d.id, name: d.name, ...(d.grid ? { grid: d.grid } : {}), cards: d.layout || [] } });
}

const listDrafts = () => ok({ drafts: drafts().list() });

function getDraft(req, { id }) {
  const d = drafts().get(id);
  return d ? ok(draftView(d)) : fail(404, 'not_found', 'There is no draft with that id.');
}

async function createDraft(req, { draft }) {
  try {
    const r = await drafts().create(draft, { readings: readingNames(), byAgent: !!req.apiToken, by: by(req) });
    return ok(draftView(r.draft, r.warnings), 201);
  } catch (e) { return draftError(e); }
}

async function updateDraft(req, { id, draft }) {
  try {
    const r = await drafts().update(id, draft, { readings: readingNames(), byAgent: !!req.apiToken, by: by(req) });
    return ok(draftView(r.draft, r.warnings));
  } catch (e) { return draftError(e); }
}

function deleteDraft(req, { id }) {
  return drafts().discard(id) ? ok({ deleted: true, id: String(id) }) : fail(404, 'not_found', 'There is no draft with that id.');
}

async function publishDraft(req, { id }) {
  if (req.apiToken) return PERSON_ONLY();
  try { return ok(await drafts().publish(id, { by: by(req) })); } catch (e) { return draftError(e); }
}

const dashboardHistory = () => ok({ versions: drafts().history().map(h => ({ ...h, savedAt: iso(h.savedAt) })) });

function restoreDashboard(req, { id }) {
  if (req.apiToken) return PERSON_ONLY();
  try { return ok(drafts().restore(id, { by: by(req) })); } catch (e) { return draftError(e); }
}

// ── Card looks and layout sketches (modules/cardLooks.js, modules/layoutSketch.js) ──

function cardLooks() {
  const looks = require('./cardLooks');
  return ok({
    palette: looks.palette(),
    cardBackground: looks.CARD,
    rules: [
      'Leave colours empty where you can: the card then follows the theme in light and dark mode.',
      `A colour you set stays the same in both modes. Use a palette name ("color": "solar"): each stands out on a light and a dark card (at least ${looks.MIN_GRAPHIC}:1).`,
      `Don't set text colours (fontColor): no single text colour reads well (${looks.MIN_TEXT}:1) on both a light and a dark card. If a card needs its own background (bgColor), set fontColor with it; the pair is checked.`,
      'Cards take colours, not CSS variables or expressions. Palette names are turned into their colours when a draft is saved.',
      'A transparent card shows the dashboard\'s background, and a transparent or glass card over a background picture shows the picture, which is the same in both modes: there, set fontColor to a colour that reads on the picture. Colours over a picture are not checked; look at the preview in light and dark mode.',
    ],
    cardOptions: looks.LOOK,
    dashboardOptions: looks.DASHBOARD_LOOK,
  });
}

async function sketchOf(dashboard, format) {
  const sketch = require('./layoutSketch');
  if (format === 'svg') { const r = await sketch.svg(dashboard); return { status: 200, body: r.svg, type: 'image/svg+xml' }; }
  const r = await sketch.text(dashboard);
  return ok({ sketch: r.text, problems: r.problems });
}

async function sketchDraft(req, { id, format }) {
  const d = drafts().get(id);
  if (!d) return fail(404, 'not_found', 'There is no draft with that id.');
  return sketchOf(d, format);
}

async function sketchDashboard(req, { id, format }) {
  const d = require('./dashboard-config').getDashboardConfig().dashboards.find(x => x.id === String(id));
  if (!d) return fail(404, 'not_found', 'There is no dashboard with that id.');
  return sketchOf(d, format);
}

async function notices() {
  return ok({ notices: await noticesList() });
}

async function health() {
  const nowMs = Date.now();
  const view = require('../routes/setupHealth').view();
  const row = getDb().prepare('SELECT MAX(timestamp) AS t FROM latest_metrics').get();
  const newest = row && row.t ? Number(row.t) * 1000 : null;
  let list = [];
  try { list = await noticesList(); } catch (_) { /* reported by notices */ }
  return ok({
    attention: view.attention,
    checks: view.checks.map(c => ({ id: c.id, level: c.level, title: c.title, detail: c.detail || null, fix: c.fix || null, dismissed: !!c.dismissed })),
    notices: list,
    newestReading: iso(newest),
    newestReadingAgeSeconds: newest ? Math.max(0, Math.round((nowMs - newest) / 1000)) : null,
    automationsPaused: automations.isPaused(),
    devicesWritable: controls.writesEnabled(),
  });
}

module.exports = {
  about, listReadings, getReading, readingHistory,
  listDevices, listChanges, readSetting, changeSetting,
  listAutomations, automationTargets, automationRuns, validateAutomation, dryRunAutomation,
  createAutomation, getAutomation, replaceAutomation, deleteAutomation, setAutomationEnabled,
  suspendAutomation, resumeAutomation, setAutomationsPaused,
  notices, health,
  listCardTypes, getCardType, checkCard,
  listDashboards, getDashboard, listDrafts, getDraft, createDraft, updateDraft, deleteDraft, publishDraft, dashboardHistory, restoreDashboard,
  cardLooks, sketchDraft, sketchDashboard,
  fail,
};
