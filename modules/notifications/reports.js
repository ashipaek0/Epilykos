'use strict';
/**
 * modules/notifications/reports.js — text reports for scheduled rules and
 * Telegram commands: the day's energy summary, the solar forecast, and a
 * live status snapshot. Each returns { title, body, data }.
 *
 * Reads the same stores as the dashboard (daily snapshots, grid_status,
 * latest_metrics via role_metrics, the forecast cache) — no new bookkeeping.
 */

const { getConfig, getDb, flushMetrics } = require('../database');
const { localDateString } = require('../localTime');
const { logger } = require('../logger');

function round(n, d = 1) {
  const f = 10 ** d;
  return Math.round((Number(n) || 0) * f) / f;
}
function kwh(n) { return `${round(n, n >= 100 ? 0 : 1)} kWh`; }
function hm(seconds) {
  const m = Math.round(seconds / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** Local date string `offset` days from today (−1 yesterday, +1 tomorrow). */
function dayString(offset = 0, now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12);
  return localDateString(d);
}
function dayBounds(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return { start: Math.floor(new Date(y, m - 1, d).getTime() / 1000), end: Math.floor(new Date(y, m - 1, d + 1).getTime() / 1000) - 1 };
}
function dayLabel(dateStr) {
  if (dateStr === dayString(0)) return 'Today';
  if (dateStr === dayString(-1)) return 'Yesterday';
  if (dateStr === dayString(1)) return 'Tomorrow';
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
}

/** Seconds the grid was ON between start and end (unix s), from grid_status changes. */
function gridOnSeconds(db, start, end) {
  const before = db.prepare('SELECT state FROM grid_status WHERE timestamp < ? ORDER BY timestamp DESC LIMIT 1').get(start);
  const rows = db.prepare('SELECT timestamp, state FROM grid_status WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC').all(start, end);
  if (!before && !rows.length) return null;
  let on = 0, state = before ? before.state : rows[0].state, t = before ? start : rows[0].timestamp;
  for (const r of rows) {
    if (state === 1) on += r.timestamp - t;
    state = r.state; t = r.timestamp;
  }
  if (state === 1) on += Math.min(end, Math.floor(Date.now() / 1000)) - t;
  return Math.max(0, on);
}

function readDayTotals(db, dateStr) {
  const { readDailySnapshots } = require('../timeseriesReader');
  const { start, end } = dayBounds(dateStr);
  const rows = readDailySnapshots(db, { from: start, to: end, toInclusive: true, fields: ['daily_consumption', 'daily_solar', 'daily_battery_charge', 'daily_battery_discharge', 'daily_grid_import', 'daily_grid_export', 'daily_generator'] });
  return rows.find(r => r.day === dateStr) || null;
}

/** Energy summary for `which` ('today' | 'yesterday'). */
async function daySummary(which = 'today') {
  try { flushMetrics(); } catch (_) { /* best effort */ }
  const db = getDb();
  const date = dayString(which === 'yesterday' ? -1 : 0);
  const t = readDayTotals(db, date) || {};
  const lines = [];
  const solar = t.daily_solar || 0;
  const how = { date, snapshotSolar: round(solar, 2), liveSolar: null, usedLive: false, solarMetric: getConfig('savings_solar_metric') || '(auto)', grid: null };
  if (which !== 'yesterday') {
    try {
      const { computeTodaySolar } = require('../solar');
      const live = computeTodaySolar();
      how.liveSolar = Number.isFinite(live) ? round(live, 2) : null;
      if (Number.isFinite(live) && live > solar) { t.daily_solar = live; how.usedLive = true; }
    } catch (_) { /* snapshot value stands */ }
  }
  lines.push(`☀️ Solar: ${kwh(t.daily_solar || solar)}`);
  if (t.daily_consumption) lines.push(`🏠 Used: ${kwh(t.daily_consumption)}`);
  if (t.daily_grid_import || t.daily_grid_export) lines.push(`🔌 Grid: ${kwh(t.daily_grid_import || 0)} in, ${kwh(t.daily_grid_export || 0)} out`);
  if (t.daily_battery_charge || t.daily_battery_discharge) lines.push(`🔋 Battery: ${kwh(t.daily_battery_charge || 0)} charged, ${kwh(t.daily_battery_discharge || 0)} used`);
  if (t.daily_generator) lines.push(`⛽ Generator: ${kwh(t.daily_generator)}`);
  if (getConfig('grid_status_entity')) {
    const { start, end } = dayBounds(date);
    const on = gridOnSeconds(db, start, end);
    if (on !== null) {
      const span = Math.min(end, Math.floor(Date.now() / 1000)) - start;
      try { how.grid = { onSeconds: on, spanSeconds: span, changes: db.prepare('SELECT COUNT(*) AS n FROM grid_status WHERE timestamp >= ? AND timestamp <= ?').get(start, end).n }; } catch (_) { /* log only */ }
      lines.push(`⚡ Grid available: ${hm(on)}${span > 0 ? ` (${Math.round(on / span * 100)}%)` : ''}`);
    }
  }
  if (which !== 'yesterday') {
    try {
      const { getSavings } = require('../savings');
      const s = await getSavings();
      if (s && Number(s.today) > 0) lines.push(`💰 Saved: ${s.currency || ''}${round(s.today, 2)}`);
    } catch (_) { /* savings not set up */ }
  }
  // How the figures were worked out, so a surprising summary can be traced from Settings → Logs.
  try { logger.info(`[report] ${which} summary ${JSON.stringify(how)}`); } catch (_) { /* never breaks a report */ }
  const hasTotals = ['daily_solar', 'daily_consumption', 'daily_grid_import', 'daily_grid_export', 'daily_battery_charge', 'daily_battery_discharge', 'daily_generator'].some(k => t[k] > 0);
  if (!hasTotals) lines.splice(0, 1, 'No energy totals recorded for this day yet.');
  return { title: `${dayLabel(date)}'s energy`, body: lines.join('\n'), data: { date, ...t } };
}

/** Solar forecast for `which` ('today' | 'tomorrow'). data.kwh is null when unavailable. */
async function forecastReport(which = 'tomorrow') {
  const date = dayString(which === 'today' ? 0 : 1);
  let forecast;
  try { forecast = await require('../solar').getSolarForecast(); } catch (e) { forecast = { error: e.message }; }
  if (!forecast || forecast.error) {
    return { title: `${dayLabel(date)}'s solar forecast`, body: `No forecast available${forecast && forecast.error ? `: ${forecast.error}` : ''}.`, data: { date, kwh: null } };
  }
  const day = (forecast.daily || []).find(d => d.date === date);
  if (!day) return { title: `${dayLabel(date)}'s solar forecast`, body: 'The forecast does not cover this day yet.', data: { date, kwh: null } };
  // Compare with the last 7 days' actual solar generation and use, so a "low" forecast can be judged against both.
  let avg = null, avgUse = null;
  try {
    const db = getDb();
    const { readDailySnapshots } = require('../timeseriesReader');
    const from = dayBounds(dayString(-7)).start, to = dayBounds(dayString(-1)).end;
    const rows = readDailySnapshots(db, { from, to, toInclusive: true, fields: ['daily_solar', 'daily_consumption'] });
    const mean = key => { const v = rows.map(r => r[key]).filter(x => x > 0); return v.length >= 3 ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    avg = mean('daily_solar'); avgUse = mean('daily_consumption');
  } catch (_) { /* no history yet */ }
  const data = {
    date, kwh: day.total_kwh, peak_kw: day.peak_kw, peak_at: peakTime(forecast.hourly, date), average_kwh: avg, average_use_kwh: avgUse,
    so_far: which === 'today' && day.actual_so_far != null ? day.actual_so_far : null,
    source: forecast.source_label || null,
  };
  const { body, shortBody } = forecastText(data);
  return { title: `${dayLabel(date)}'s solar forecast`, body, shortBody, data };
}

/**
 * When the day's forecast peak is expected, as local HH:MM (the middle of the period with the highest pv_estimate), or
 * null. The first such period wins a tie.
 */
function peakTime(periods, date) {
  let best = null, bestPv = 0;
  for (const p of Array.isArray(periods) ? periods : []) {
    const end = new Date(p && p.period_end), pv = Number(p && p.pv_estimate);
    if (isNaN(end.getTime()) || !Number.isFinite(pv) || pv <= bestPv) continue;
    const m = /^PT(\d+(?:\.\d+)?)([HM])$/i.exec(String(p.period || ''));
    const lenMs = m ? Number(m[1]) * (m[2].toUpperCase() === 'H' ? 3600000 : 60000) : 3600000;
    const mid = new Date(end.getTime() - lenMs / 2);
    if (dayString(0, mid) !== date) continue;
    best = mid; bestPv = pv;
  }
  return best ? `${String(best.getHours()).padStart(2, '0')}:${String(best.getMinutes()).padStart(2, '0')}` : null;
}

/** "today" or "tomorrow", for the middle of a sentence. */
function dayWord(date) {
  const label = dayLabel(date);
  return label === 'Today' || label === 'Tomorrow' ? label.toLowerCase() : `on ${label}`;
}

/**
 * The words of a forecast message, written for people who don't think in kWh: every number says what it is, the gap
 * between the forecast and the home's usual use is worked out for them, and the technical details go last.
 * `limit` is forecastLimit()'s answer: its `line` and `short` say why the message was sent.
 *   body       the full message (the dashboard list, Telegram, Discord, webhooks)
 *   shortBody  a few short lines for phone notifications (web push, ntfy), which only show the first few
 */
function forecastText(d, limit = {}) {
  const day = dayWord(d.date);
  const use = d.average_use_kwh;
  const gap = use ? use - d.kwh : null;
  const covered = gap !== null && gap < 0.5;

  const opening = [`Your panels are expected to make ${kwh(d.kwh)} ${day}.`];
  if (limit.line) opening.push(limit.line);
  const details = [];
  if (d.so_far != null) details.push(`☀️ Made so far today: ${kwh(d.so_far)}`);
  if (use) {
    details.push(`🏠 Your home usually uses about ${kwh(use)} a day`);
    details.push(covered ? '✅ That should cover what your home usually uses' : `🔋 So about ${kwh(gap)} will need to come from your battery or the grid`);
  }
  if (d.average_kwh) {
    const pct = d.kwh / d.average_kwh * 100;
    const how = pct < 90 ? 'less than usual' : pct > 110 ? 'more than usual' : 'about normal';
    details.push(`📊 This past week your panels averaged ${kwh(d.average_kwh)} a day, so ${day} is ${how}`);
  }
  const smallPrint = [d.peak_kw ? `Peak solar output: up to ${round(d.peak_kw, 1)} kW${d.peak_at ? ` around ${d.peak_at}` : ''}` : null, d.source ? `Forecast from ${d.source}` : null]
    .filter(Boolean).join(' · ');
  const body = [opening.join('\n'), details.join('\n'), smallPrint].filter(Boolean).join('\n\n');

  const short = [`Solar ${day}: about ${kwh(d.kwh)}${d.so_far != null ? ` (${kwh(d.so_far)} so far)` : ''}`];
  if (use) {
    short.push(`Your home uses: about ${kwh(use)} a day`);
    short.push(covered ? 'Should cover your usual use' : `About ${kwh(gap)} will come from battery or grid`);
  }
  if (limit.short) short.push(limit.short);
  if (d.source) short.push(`Forecast: ${d.source}`);
  return { body, shortBody: short.join('\n') };
}

/** What a forecast rule's "only below" can compare with: a fixed number of kWh, or a share of a 7-day average. */
const BELOW_MODES = ['kwh', 'avg_solar', 'avg_use'];

/**
 * Whether a forecast rule's limit lets the report through: { skip } (a reason) when it should not be sent,
 * { line, short } (why it was sent, for the full and the short message) when it should, {} when the rule has no limit.
 * Modes: 'kwh' (below `below_kwh`; 0 = no limit), 'avg_solar' / 'avg_use' (below `below_pct` percent, 100 by default, of
 * the 7-day average solar generation / use). A relative limit needs the average, so without enough history it sends nothing.
 */
function forecastLimit(rule, data) {
  const mode = BELOW_MODES.includes(rule.below_mode) ? rule.below_mode : 'kwh';
  if (mode === 'kwh') {
    const limit = Number(rule.below_kwh);
    if (!(limit > 0)) return {};
    if (data.kwh === null || data.kwh === undefined) return { skip: 'no forecast available' };
    if (data.kwh >= limit) return { skip: `forecast ${data.kwh} kWh is not below ${limit} kWh` };
    return { line: `You asked to be told when that's under ${limit} kWh.`, short: `You set this alert for days under ${limit} kWh` };
  }
  const pct = Number(rule.below_pct) > 0 ? Number(rule.below_pct) : 100;
  const solarBase = mode === 'avg_solar';
  const what = solarBase ? 'solar' : 'use';
  const base = solarBase ? data.average_kwh : data.average_use_kwh;
  if (data.kwh === null || data.kwh === undefined) return { skip: 'no forecast available' };
  if (!base) return { skip: `no 7-day average ${what} yet` };
  if (data.kwh >= base * pct / 100) return { skip: `forecast ${data.kwh} kWh is not below ${pct}% of the 7-day average ${what} (${round(base, 1)} kWh)` };
  const share = pct === 100 ? '' : `${pct}% of `;
  return solarBase
    ? { line: `You asked to be told when that's under ${share}your panels' daily average this past week (${kwh(base)}).`, short: `You set this alert for days under ${share}your usual solar (${kwh(base)})` }
    : { line: `You asked to be told when that's under ${share}what your home usually uses (${kwh(base)}).`, short: `You set this alert for days under ${share}your usual use (${kwh(base)})` };
}

function roleMetrics() {
  try { return JSON.parse(getConfig('role_metrics') || '{}') || {}; } catch (_) { return {}; }
}

function fmtPower(w) {
  const n = Number(w);
  if (!Number.isFinite(n)) return null;
  return Math.abs(n) >= 1000 ? `${round(n / 1000, 2)} kW` : `${Math.round(n)} W`;
}

/** Live snapshot: power flows, battery, grid, data age. */
async function statusReport() {
  try { flushMetrics(); } catch (_) { /* best effort */ }
  const db = getDb();
  const roles = roleMetrics();
  const read = (name) => (name ? db.prepare('SELECT value, value_text, unit, timestamp FROM latest_metrics WHERE metric = ?').get(name) : null);
  const lines = [];
  let newest = 0;
  const add = (label, role, kind, skipZero) => {
    const r = read(roles[role]);
    if (!r) return;
    newest = Math.max(newest, r.timestamp || 0);
    const v = r.value != null ? r.value : r.value_text;
    if (v == null || (skipZero && Number(v) === 0)) return;
    if (kind === 'power') {
      const unit = String(r.unit || '').toLowerCase();
      const p = fmtPower(unit === 'kw' ? Number(v) * 1000 : v);
      if (p) lines.push(`${label}: ${p}`);
    } else if (kind === 'pct') lines.push(`${label}: ${round(v, 0)}%`);
    else lines.push(`${label}: ${v}${r.unit ? ' ' + r.unit : ''}`);
  };
  add('☀️ Solar', 'solar', 'power');
  add('🏠 Load', 'consumption', 'power');
  add('🔋 Battery', 'battery_soc', 'pct');
  if (roles.battery_charge && roles.battery_charge === roles.battery_discharge) {
    add('🔋 Battery power', 'battery_charge', 'power'); // one signed metric for both directions
  } else {
    add('🔋 Charging', 'battery_charge', 'power', true);
    add('🔋 Discharging', 'battery_discharge', 'power', true);
  }
  add('🔌 Grid import', 'grid_import', 'power', true);
  add('🔌 Grid export', 'grid_export', 'power', true);
  try {
    const g = await require('../grid').getCurrentGridStatus();
    if (g && g.configured && g.available) lines.push(`⚡ Grid: ${g.current ? 'on' : 'OFF'}`);
  } catch (_) { /* grid not set up */ }
  if (!lines.length) lines.push('No live values yet. Map the solar, load and battery roles in Settings → Metrics.');
  if (newest) {
    const age = Math.floor(Date.now() / 1000) - newest;
    lines.push(age > 300 ? `⚠️ Last update ${hm(age)} ago` : `Updated ${age < 60 ? 'just now' : hm(age) + ' ago'}`);
  }
  return { title: 'Epilykos status', body: lines.join('\n'), data: {} };
}

const REPORTS = {
  day_summary: { label: 'Daily energy summary', days: ['today', 'yesterday'], build: daySummary },
  forecast: { label: 'Solar forecast', days: ['tomorrow', 'today'], build: forecastReport },
  status: { label: 'Current status', days: [], build: () => statusReport() },
};

module.exports = { REPORTS, BELOW_MODES, forecastLimit, forecastText, peakTime, daySummary, forecastReport, statusReport, gridOnSeconds, dayString, dayBounds, hm };
