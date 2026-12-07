'use strict';
/**
 * modules/notifications — alerts on any metric or event, sent to Telegram,
 * Discord, ntfy and web push on the admin's devices.
 *
 *   events.js     project-wide event bus + catalog (emitEvent from any module)
 *   rules.js      metric / event rule evaluation (pure)
 *   dispatcher.js quiet hours, retries, delivery log
 *   store.js      config-backed persistence
 *   reports.js    day summary, forecast and status texts
 *   telegramBot.js answers /status, /today, /forecast in the configured chat
 *   routes.js     /api/notifications (admin only)
 *
 * server.js calls init() once, evaluateMetrics() after every poll cycle's
 * flush, and noteSourceResult() from the PollingManager events. Scheduled
 * rules run off their own minute timer. Rule state (firing, cooldowns, last
 * scheduled run) is saved whenever it changes, so a restart neither repeats
 * an alert nor forgets a cooldown.
 */

const { logger } = require('../logger');
const { getDb } = require('../database');
const databaseWork = require('../databaseWork');
const store = require('./store');
const events = require('./events');
const rules = require('./rules');
const dispatcher = require('./dispatcher');
const reports = require('./reports');
const links = require('./links');
const { localDateString } = require('../localTime');

const evaluator = rules.createMetricEvaluator();
const eventCooldowns = new Map();
const scheduleRuns = {}; // rule.id → local day it last ran
let initialised = false;
let unsubscribe = null;
let scheduleTimer = null;
let savedStateJson = '';

function loadState() {
  const st = store.getState();
  evaluator.importState(st.metric);
  for (const [k, v] of Object.entries(st.events || {})) if (Number.isFinite(v)) eventCooldowns.set(k, v);
  Object.assign(scheduleRuns, st.schedule || {});
  savedStateJson = JSON.stringify(currentState());
}

function currentState() {
  // Event cooldowns older than a week can never matter again.
  const cutoff = Math.floor(Date.now() / 1000) - 7 * 86400;
  const events = {};
  for (const [k, v] of eventCooldowns) if (v > cutoff) events[k] = v;
  return { metric: evaluator.exportState(), events, schedule: { ...scheduleRuns } };
}

/** Persist rule state when it changed (cheap string compare every cycle). */
function saveStateIfChanged() {
  try {
    const json = JSON.stringify(currentState());
    if (json === savedStateJson) return;
    store.saveState(JSON.parse(json));
    savedStateJson = json;
  } catch (e) {
    logger.warn(`notifications: could not save rule state: ${e.message}`);
  }
}

function rulesFor(kind) {
  return store.getRules().filter(r => r && r.kind === kind && r.enabled);
}

function severityOf(rule, fallback) {
  return events.SEVERITIES.includes(rule.severity) ? rule.severity : (fallback || 'warning');
}

/** Read every latest_metrics row into a Map (name → row). */
function latestRows() {
  const rows = getDb().prepare('SELECT metric, value, value_text, value_type, unit, timestamp FROM latest_metrics').all();
  return new Map(rows.map(r => [r.metric, r]));
}

/** Evaluate metric rules against latest_metrics. Called after each poll cycle flush. */
function evaluateMetrics(now = Math.floor(Date.now() / 1000)) {
  if (!initialised || !databaseWork.isCurrent()) return [];
  let hits = [];
  try {
    const metricRules = [...rulesFor('metric'), ...rulesFor('condition')];
    if (!metricRules.length) { evaluator.evaluate([], new Map(), now); return []; }
    hits = evaluator.evaluate(metricRules, latestRows(), now);
  } catch (e) {
    logger.warn(`notifications: metric rule evaluation failed: ${e.message}`);
    return [];
  } finally {
    saveStateIfChanged();
  }
  for (const hit of hits) {
    const { title, body } = hit.rule.kind === 'condition' ? rules.conditionMessage(hit, now) : rules.metricMessage(hit, now);
    const severity = hit.transition === 'resolve' ? 'info' : severityOf(hit.rule);
    dispatcher.deliver({ title, body, severity, tag: 'rule-' + hit.rule.id, rule: hit.rule.name, metric: hit.rule.kind === 'condition' ? hit.rule.clauses[0].metric : hit.rule.metric, path: '/' }, hit.rule.channels, hit.rule)
      .catch(e => logger.warn(`notifications: delivery failed: ${e.message}`));
  }
  return hits;
}

/** What the system looks like right now, for outage and generator alerts: "Battery 63%". Empty when not known. */
function liveDetail(event) {
  if (!/^(grid|generator)\./.test(event.type)) return '';
  try {
    const roles = JSON.parse(require('../database').getConfig('role_metrics') || '{}') || {};
    const row = roles.battery_soc ? getDb().prepare('SELECT value FROM latest_metrics WHERE metric = ?').get(roles.battery_soc) : null;
    const pct = row && Number.isFinite(Number(row.value)) ? Math.round(Number(row.value)) : null;
    return pct === null ? '' : `🔋 Battery ${pct}%`;
  } catch (_) { return ''; }
}

function handleEvent(event) {
  if (!databaseWork.isCurrent()) return;
  let matched = [];
  try {
    matched = rules.matchEventRules(rulesFor('event'), event, event.timestamp, eventCooldowns);
  } catch (e) {
    logger.warn(`notifications: event rule matching failed: ${e.message}`);
    return;
  }
  if (matched.length) saveStateIfChanged();
  for (const rule of matched) {
    const { title, body } = rules.eventMessage(rule, event);
    const severity = severityOf(rule, event.severity);
    const thread = links.threadFor(event.type, event.subject);
    const resolves = links.resolvesThread(event.type);
    // Alerts about the same thing share a tag, so "restored" replaces "outage" on a device's screen.
    const tag = thread ? 'thread-' + thread : 'event-' + event.type + (event.subject ? '-' + event.subject : '');
    const detail = rule.message ? '' : liveDetail(event);
    dispatcher.deliver({ title, body: detail ? `${body}\n${detail}` : body, severity, tag, rule: rule.name, event: event.type, path: links.pathFor(event.type), thread, resolves }, rule.channels, rule)
      .catch(e => logger.warn(`notifications: delivery failed: ${e.message}`));
  }
}

// ── Source health → source.offline / source.online ──────────────────

const OFFLINE_AFTER_FAILURES = 3;
// PollingManager source ids → names people recognise (the id stays the event subject).
const SOURCE_LABELS = { ha: 'Home Assistant', modbus: 'Modbus', tuya: 'Tuya', rs232: 'RS232', history: 'History logger', grid: 'Grid status' };
const sourceLabel = (id) => SOURCE_LABELS[id] || id;
const sourceHealth = new Map(); // sourceId → { failures, offline, since }

function noteSourceResult(sourceId, ok, error) {
  if (!databaseWork.isCurrent()) return;
  const h = sourceHealth.get(sourceId) || { failures: 0, offline: false, since: 0 };
  if (ok) {
    if (h.offline) {
      const down = Math.max(60, Math.floor(Date.now() / 1000) - h.since);
      events.emitEvent('source.online', { subject: sourceId, message: `${sourceLabel(sourceId)} is responding again after ${rules.fmtMinutes(down)}.` });
    }
    sourceHealth.set(sourceId, { failures: 0, offline: false, since: 0 });
    return;
  }
  h.failures++;
  if (!h.offline && h.failures >= OFFLINE_AFTER_FAILURES) {
    h.offline = true;
    h.since = Math.floor(Date.now() / 1000);
    const reason = error && error.message ? error.message : (error ? String(error) : 'no response');
    events.emitEvent('source.offline', { subject: sourceId, message: `${sourceLabel(sourceId)} failed ${h.failures} polls in a row: ${reason}` });
  }
  sourceHealth.set(sourceId, h);
}

// ── Scheduled reports ────────────────────────────────────────────────

/**
 * Build a schedule rule's report. Resolves { title, body, skip } — skip is
 * set when a forecast rule's "only below N kWh" condition is not met.
 */
async function buildReport(rule) {
  const def = reports.REPORTS[rule.report];
  if (!def) throw new Error(`Unknown report ${rule.report}`);
  const r = await def.build(rule.day);
  // A forecast rule can have a limit (a number of kWh, or a share of the 7-day average solar or use). It also says why
  // a limited rule fired: its title ("Low solar tomorrow") is the rule's own, and the report alone can read as fine
  // (above the recent average) when the limit is what it fell below.
  const limit = rule.report === 'forecast' ? reports.forecastLimit(rule, r.data) : {};
  const skip = limit.skip || null;
  let { body, shortBody } = r;
  // A forecast with a number is written again with the reason in it, in its full and short forms.
  if (rule.report === 'forecast' && r.data && r.data.kwh != null && !skip) ({ body, shortBody } = reports.forecastText(r.data, limit));
  // The rule's own name is the title. A report that doesn't name its day in its first line (a summary, or a forecast
  // that isn't there) is led by its own title ("Tomorrow's solar forecast"), so the day is never ambiguous.
  const join = lines => lines.filter(Boolean).join('\n');
  return {
    title: rule.name || r.title,
    body: join([rule.message, rule.name && !shortBody ? r.title : null, body]),
    shortBody: shortBody ? join([rule.message, shortBody]) : undefined,
    skip,
  };
}

/** Run every schedule rule due at `date` (local time). Returns the rules run. */
async function runSchedules(date = new Date()) {
  if (!initialised || !databaseWork.isCurrent()) return [];
  const today = localDateString(date);
  const due = rules.dueSchedules(rulesFor('schedule'), date, scheduleRuns, today);
  if (!due.length) return [];
  for (const rule of due) scheduleRuns[rule.id] = today; // mark first: never twice, even if slow
  saveStateIfChanged();
  for (const rule of due) {
    try {
      const rep = await buildReport(rule);
      if (rep.skip) { logger.debug(`notifications: "${rule.name}" skipped (${rep.skip})`); continue; }
      await dispatcher.deliver({ title: rep.title, body: rep.body, shortBody: rep.shortBody, severity: severityOf(rule, 'info'), tag: 'report-' + rule.id, rule: rule.name, path: '/' }, rule.channels, rule, { ignoreQuiet: true });
    } catch (e) {
      logger.warn(`notifications: scheduled report "${rule.name}" failed: ${e.message}`);
    }
  }
  return due;
}

function init() {
  if (initialised) return;
  store.ensureSchema();
  loadState();
  unsubscribe = events.onEvent(handleEvent);
  initialised = true;
  scheduleTimer = setInterval(() => { runSchedules().catch(() => {}); }, 30000);
  if (scheduleTimer.unref) scheduleTimer.unref();
  require('./telegramBot').sync();
  events.emitEvent('system.started', { message: 'The Epilykos server started.' });
}

function stop() {
  if (scheduleTimer) clearInterval(scheduleTimer);
  scheduleTimer = null;
  require('./telegramBot').stopAll();
  if (unsubscribe) unsubscribe();
  unsubscribe = null; initialised = false;
  evaluator.states.clear(); eventCooldowns.clear(); sourceHealth.clear();
  for (const key of Object.keys(scheduleRuns)) delete scheduleRuns[key];
  savedStateJson = '';
}

module.exports = {
  init,
  stop,
  evaluateMetrics,
  runSchedules,
  buildReport,
  noteSourceResult,
  handleEvent,
  emitEvent: events.emitEvent,
  _evaluator: evaluator,
};
