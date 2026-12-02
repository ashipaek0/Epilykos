'use strict';
/**
 * The annual recap: one calendar year of a site in figures (energy produced and used, the months, the highs and lows,
 * the best solar day, what it was enough for, and the CO2 it avoided), worked out from the daily totals Epilykos keeps.
 *
 * The figures come from the history roles the user mapped (`role_metrics`), never from metric names. A daily counter
 * role (daily_solar, …) is read through readDailySnapshots, which already copes with counters that carry yesterday's
 * total past midnight; where only the power role is mapped, the day's energy is worked out from the power readings.
 * Every section carries `available`, so the stories without data are left out.
 *
 * Days follow the process time zone, like the rest of Epilykos.
 *
 * @module recap
 */

const { getDb, getConfig, setConfig } = require('./database');
const { readDailySnapshots, readHistorySeries } = require('./timeseriesReader');
const { localDateString } = require('./localTime');

const DAY_PART_SECONDS = 900;
const COMPLETE_DAY = 0.8;      // a day with readings for less of it than this is partial: left out of the highs and lows
const COMPLETE_MONTH = 0.8;    // the same for a month, in days, for the busiest / quietest / best / lowest month
const MAX_GAP_S = 600;         // a reading counts for at most this long when the energy is worked out from the power

// ── Settings ──────────────────────────────────────────────────────────────
const DEFAULTS = Object.freeze({
  co2GPerKwh: 450,       // grid CO2 intensity, g per kWh (the world average; EU about 250, much of Africa 500-900)
  kgCo2PerTree: 20,      // what one tree takes up in a year, kg
  evKwhPerKm: 0.18,      // an electric car's use per km
  homeKwhPerDay: 8,      // a typical home's day
  phoneChargeWh: 15,     // one phone charge
  public: false,         // visitors may see the recap
  notify: true,          // a notification when a year's recap is ready
});
const RANGES = {
  co2GPerKwh: [0, 2000], kgCo2PerTree: [1, 1000], evKwhPerKm: [0.01, 2], homeKwhPerDay: [0.1, 1000], phoneChargeWh: [1, 1000],
};

function cleanSettings(raw = {}) {
  const out = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, [lo, hi]] of Object.entries(RANGES)) {
    const v = Number(raw[k]);
    if (raw[k] !== null && raw[k] !== '' && Number.isFinite(v) && v >= lo && v <= hi) out[k] = v;
  }
  for (const k of ['public', 'notify']) if (typeof raw[k] === 'boolean') out[k] = raw[k];
  return out;
}

function loadSettings() {
  try { return cleanSettings(JSON.parse(getConfig('recap_settings') || '{}')); } catch (_) { return cleanSettings({}); }
}

function saveSettings(raw) {
  const s = cleanSettings({ ...loadSettings(), ...raw });
  setConfig('recap_settings', JSON.stringify(s));
  return s;
}

// ── Reading the year ──────────────────────────────────────────────────────
/** [from, to) unix seconds of a local calendar year. */
function yearBounds(year) {
  return [Math.floor(new Date(year, 0, 1).getTime() / 1000), Math.floor(new Date(year + 1, 0, 1).getTime() / 1000)];
}

/** The days of a local calendar year, 'YYYY-MM-DD'. */
function yearDays(year) {
  const out = [];
  for (let d = new Date(year, 0, 1, 12); d.getFullYear() === year; d.setDate(d.getDate() + 1)) out.push(localDateString(d));
  return out;
}

/** How many 15-minute parts a local day has (92 or 100 on a DST change). */
function dayParts(day) {
  const [y, m, d] = day.split('-').map(Number);
  return Math.round((new Date(y, m - 1, d + 1).getTime() - new Date(y, m - 1, d).getTime()) / 1000 / DAY_PART_SECONDS);
}

/** Map of day → number of 15-minute parts with a history row (the poller writes one every cycle). */
function dailyCoverage(db, from, to) {
  const rows = db.prepare(`SELECT part FROM (
    SELECT DISTINCT timestamp / ${DAY_PART_SECONDS} AS part FROM history WHERE timestamp >= ? AND timestamp < ?
    UNION SELECT DISTINCT bucket_start / ${DAY_PART_SECONDS} AS part FROM history_5m WHERE bucket_start >= ? AND bucket_start < ?)`).all(from, to, from, to);
  const out = new Map();
  for (const { part } of rows) {
    const day = localDateString(new Date(part * DAY_PART_SECONDS * 1000));
    out.set(day, (out.get(day) || 0) + 1);
  }
  return out;
}

function mappedRoles() {
  let roles = {};
  try { roles = JSON.parse(getConfig('role_metrics') || '{}') || {}; } catch (_) { roles = {}; }
  const mapped = new Set();
  for (const [role, metric] of Object.entries(roles)) if (typeof metric === 'string' && metric.trim()) mapped.add(role);
  return mapped;
}

/** Day → kWh worked out from a power field (W) of the history, each reading counting until the next (at most 10 min). */
function energyFromPower(db, field, from, to) {
  const rows = readHistorySeries(db, { from, to, fields: [field] });
  const out = new Map();
  for (let i = 0; i < rows.length; i++) {
    const v = rows[i][field];
    if (!Number.isFinite(v) || v <= 0) continue;
    const next = i + 1 < rows.length ? rows[i + 1].timestamp : Math.min(rows[i].timestamp + 300, to);
    const dt = Math.min(Math.max(0, next - rows[i].timestamp), MAX_GAP_S);
    const day = localDateString(new Date(rows[i].timestamp * 1000));
    out.set(day, (out.get(day) || 0) + v * dt / 3.6e6);
  }
  return out;
}

const FLOWS = ['solar', 'consumption', 'grid_import', 'grid_export', 'generator'];

/**
 * The year's days: { day, parts, solar, consumption, grid_import, grid_export, generator } in kWh (null where the role is
 * not mapped or nothing was recorded), and which flows are mapped at all.
 */
function readYear(db, year, roles = mappedRoles()) {
  const [from, to] = yearBounds(year);
  const coverage = dailyCoverage(db, from, to);
  const mapped = {};
  const byFlow = {};
  const counterFields = FLOWS.filter(f => roles.has(`daily_${f}`)).map(f => `daily_${f}`);
  const snapshots = counterFields.length ? readDailySnapshots(db, { from, to, fields: counterFields }) : [];
  for (const f of FLOWS) {
    if (roles.has(`daily_${f}`)) {
      mapped[f] = 'counter';
      byFlow[f] = new Map(snapshots.filter(r => r[`daily_${f}`] !== null).map(r => [r.day, r[`daily_${f}`]]));
    } else if (roles.has(f)) {
      mapped[f] = 'power';
      byFlow[f] = energyFromPower(db, f, from, to);
    }
  }
  const days = yearDays(year).map(day => {
    const parts = coverage.get(day) || 0;
    const out = { day, parts, complete: parts >= dayParts(day) * COMPLETE_DAY };
    for (const f of FLOWS) {
      const v = byFlow[f] && byFlow[f].get(day);
      // A day with no history rows at all has no data, whatever a counter said.
      out[f] = parts > 0 && Number.isFinite(v) ? Math.max(0, v) : null;
    }
    return out;
  });
  return { days, mapped };
}

// ── The figures ───────────────────────────────────────────────────────────
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const r1 = v => Math.round(v * 10) / 10;
const sumOf = (days, f) => days.reduce((s, d) => s + (d[f] || 0), 0);

function monthly(days, f) {
  const totals = Array(12).fill(null), counted = Array(12).fill(0), length = Array(12).fill(0);
  for (const d of days) {
    const m = Number(d.day.slice(5, 7)) - 1;
    length[m]++;
    if (d[f] === null) continue;
    totals[m] = (totals[m] || 0) + d[f];
    counted[m]++;
  }
  return { totals: totals.map(v => (v === null ? null : r1(v))), full: counted.map((c, m) => c > 0 && c >= length[m] * COMPLETE_MONTH) };
}

/** The months to rank: the full ones, or every month with data when none is full (a system younger than a month). */
function rankable({ totals, full }) {
  const months = totals.map((v, m) => m).filter(m => totals[m] !== null);
  const fullOnes = months.filter(m => full[m]);
  return fullOnes.length ? fullOnes : months;
}

const pick = (months, totals, better) => months.reduce((best, m) => (best === null || better(totals[m], totals[best]) ? m : best), null);
const monthRef = (m, totals) => (m === null ? null : { month: m + 1, name: MONTHS[m], kwh: totals[m] });

/**
 * Every figure of the recap from the year's days. Pure: `days` from readYear, `mapped` the flows that have a role.
 */
function summarise({ year, days, mapped, settings = cleanSettings({}), now = new Date() }) {
  const [, end] = yearBounds(year);
  const withData = days.filter(d => d.parts > 0);
  const has = f => Boolean(mapped[f]) && days.some(d => d[f] !== null);
  const period = {
    from: `${year}-01-01`, to: `${year}-12-31`,
    firstDataDay: withData.length ? withData[0].day : null,
    lastDataDay: withData.length ? withData[withData.length - 1].day : null,
    daysWithData: withData.length, daysInYear: days.length,
    complete: Math.floor(now.getTime() / 1000) >= end,
    partial: withData.length < days.length,
  };

  const producedKwh = has('solar') ? r1(sumOf(days, 'solar')) : null;
  const consumedKwh = has('consumption') ? r1(sumOf(days, 'consumption')) : null;
  const gridImportKwh = has('grid_import') ? r1(sumOf(days, 'grid_import')) : null;
  const gridExportKwh = has('grid_export') ? r1(sumOf(days, 'grid_export')) : null;
  const generatorKwh = has('generator') ? r1(sumOf(days, 'generator')) : null;

  const energy = {
    available: producedKwh !== null && consumedKwh !== null && (producedKwh > 0 || consumedKwh > 0),
    producedKwh, consumedKwh, netKwh: producedKwh !== null && consumedKwh !== null ? r1(producedKwh - consumedKwh) : null,
    gridImportKwh, gridExportKwh, generatorKwh,
    selfSufficiencyPct: consumedKwh > 0 && gridImportKwh !== null ? Math.max(0, Math.min(100, Math.round((1 - (gridImportKwh + (generatorKwh || 0)) / consumedKwh) * 100))) : null,
  };

  // The months of use, and the busiest and quietest.
  let consumption = { available: false };
  if (has('consumption') && consumedKwh > 0) {
    const mo = monthly(days, 'consumption');
    const ranked = rankable(mo);
    consumption = {
      available: true, totalKwh: consumedKwh, monthly: mo.totals,
      busiestMonth: monthRef(pick(ranked, mo.totals, (a, b) => a > b), mo.totals),
      quietestMonth: monthRef(pick(ranked, mo.totals, (a, b) => a < b), mo.totals),
    };
  }

  // The highest and lowest day of use: whole days only, and not a day that read 0 (nothing recorded, not nothing used).
  let highs = { available: false };
  const fullDays = days.filter(d => d.complete && d.consumption > 0);
  if (fullDays.length >= 2) {
    const max = fullDays.reduce((a, d) => (d.consumption > a.consumption ? d : a));
    const min = fullDays.reduce((a, d) => (d.consumption < a.consumption ? d : a));
    highs = { available: true, maxDay: { day: max.day, kwh: r1(max.consumption) }, minDay: { day: min.day, kwh: r1(min.consumption) } };
  }

  // The solar year: per month, the best, the lowest and the top three's share.
  let solar = { available: false };
  let peakSolarDay = { available: false };
  if (has('solar') && producedKwh > 0) {
    const mo = monthly(days, 'solar');
    const ranked = rankable(mo);
    const top3 = ranked.slice().sort((a, b) => mo.totals[b] - mo.totals[a]).slice(0, 3);
    const top3Kwh = top3.reduce((s, m) => s + mo.totals[m], 0);
    solar = {
      available: true, totalKwh: producedKwh, monthly: mo.totals,
      bestMonth: monthRef(pick(ranked, mo.totals, (a, b) => a > b), mo.totals),
      lowestMonth: ranked.length > 1 ? monthRef(pick(ranked, mo.totals, (a, b) => a < b), mo.totals) : null,
      top3: top3.length === 3 ? { months: top3.map(m => m + 1), names: top3.map(m => MONTHS[m]), sharePct: Math.round(top3Kwh / producedKwh * 100) } : null,
    };
    const solarDays = days.filter(d => d.solar !== null && d.parts > 0);
    const best = solarDays.reduce((a, d) => (a === null || d.solar > a.solar ? d : a), null);
    const avgDayKwh = r1(sumOf(solarDays, 'solar') / solarDays.length);
    peakSolarDay = {
      available: best !== null && best.solar > 0, day: best.day, kwh: r1(best.solar), avgDayKwh, yearKwh: producedKwh,
      // Every day's yield, for the chart of how the best day compares with the rest of the year.
      dailyKwh: solarDays.filter(d => d.complete || d === best).map(d => r1(d.solar)),
      perspective: perspective(best.solar, settings),
    };
  }

  // The CO2 the solar avoided, against the footprint of the energy used had it all come from the grid.
  let impact = { available: false };
  if (producedKwh > 0) {
    const co2AvoidedKg = Math.round(producedKwh * settings.co2GPerKwh / 1000);
    const footprintKg = consumedKwh !== null ? Math.round(consumedKwh * settings.co2GPerKwh / 1000) : null;
    impact = {
      available: settings.co2GPerKwh > 0, co2GPerKwh: settings.co2GPerKwh, co2AvoidedKg, footprintKg,
      coveredPct: consumedKwh > 0 ? Math.min(100, Math.round(producedKwh / consumedKwh * 100)) : null,
      trees: Math.round(co2AvoidedKg / settings.kgCo2PerTree),
    };
  }

  return { year, generatedAt: Math.floor(now.getTime() / 1000), period, energy, consumption, highs, solar, peakSolarDay, impact };
}

/** What `kwh` is enough for: km in an electric car, days of a typical home, phone charges. */
function perspective(kwh, settings = cleanSettings({})) {
  return {
    evKm: Math.round(kwh / settings.evKwhPerKm),
    homeDays: Math.round(kwh / settings.homeKwhPerDay),
    phoneCharges: Math.round(kwh * 1000 / settings.phoneChargeWh),
  };
}

/** The recap of a local calendar year. */
function computeRecap(year, { db = getDb(), now = new Date(), settings = loadSettings(), roles } = {}) {
  const { days, mapped } = readYear(db, year, roles || mappedRoles());
  return summarise({ year, days, mapped, settings, now });
}

/** The finished years with history, newest first (a year's recap is shown once the year is over). */
function availableYears(db = getDb(), now = new Date()) {
  const first = db.prepare(`SELECT MIN(t) AS t FROM (SELECT MIN(timestamp) AS t FROM history UNION ALL SELECT MIN(bucket_start) AS t FROM history_5m)`).get();
  if (!first || !Number.isFinite(first.t)) return [];
  const out = [];
  for (let y = now.getFullYear() - 1; y >= new Date(first.t * 1000).getFullYear(); y--) out.push(y);
  return out;
}

module.exports = {
  DEFAULTS, cleanSettings, loadSettings, saveSettings,
  yearBounds, yearDays, dayParts, dailyCoverage, readYear, energyFromPower,
  summarise, perspective, computeRecap, availableYears, MONTHS,
};
