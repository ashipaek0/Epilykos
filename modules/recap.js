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
const { readDailySnapshots, readHistorySeries, readMetricSeries } = require('./timeseriesReader');
const { dailyFigures, firstReading } = require('./dailyAverages');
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
  xmasTreeW: 25,         // a string of Christmas-tree lights
  batteryUsableKwh: null,   // the battery's usable capacity (unset: the Prices and savings battery capacity)
  installDate: null,        // 'YYYY-MM-DD' the system was installed (unset: the solar forecast's install date)
  lifetimeBaselineKwh: 0,   // solar produced before Epilykos began recording
  lifetimeMetric: null,     // or: the inverter's own lifetime solar counter (kWh)
  evPowerMetric: null,      // the EV charger's power
  evPowerUnit: 'W',
  evEnergyMetric: null,     // or its energy counter (kWh)
  evEnergyKind: 'daily',    // 'daily': starts again each day; 'lifetime': counts up for ever
  evSessionMinW: 1000,      // the charger is charging above this
  pvgis: true,              // compare the year with what PVGIS expects for the roof (asks PVGIS once per set-up)
  pvKwp: null,              // the panels' peak power, kWp (unset: the solar forecast's arrays)
  enabled: true,         // the recap at all: off hides it from everyone, you included (no link, banner, page or notification)
  public: false,         // visitors may see the recap
  notify: true,          // a notification when a year's recap is ready
});
const RANGES = {
  co2GPerKwh: [0, 2000], kgCo2PerTree: [1, 1000], evKwhPerKm: [0.01, 2], homeKwhPerDay: [0.1, 1000], phoneChargeWh: [1, 1000],
  xmasTreeW: [1, 10000], batteryUsableKwh: [0.1, 100000], pvKwp: [0.1, 100000], lifetimeBaselineKwh: [0, 1e9], evSessionMinW: [10, 1e6],
};
const METRIC_KEYS = ['lifetimeMetric', 'evPowerMetric', 'evEnergyMetric'];
const CHOICES = { evPowerUnit: ['W', 'kW'], evEnergyKind: ['daily', 'lifetime'] };

function cleanSettings(raw = {}) {
  const out = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, [lo, hi]] of Object.entries(RANGES)) {
    const v = Number(raw[k]);
    if (raw[k] !== null && raw[k] !== '' && Number.isFinite(v) && v >= lo && v <= hi) out[k] = v;
  }
  for (const k of ['enabled', 'public', 'notify', 'pvgis']) if (typeof raw[k] === 'boolean') out[k] = raw[k];
  for (const k of METRIC_KEYS) if (typeof raw[k] === 'string' && raw[k].trim() && raw[k].length <= 200) out[k] = raw[k].trim();
  for (const [k, list] of Object.entries(CHOICES)) if (list.includes(raw[k])) out[k] = raw[k];
  if (typeof raw.installDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.installDate) && !Number.isNaN(new Date(raw.installDate).getTime())) out.installDate = raw.installDate;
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

const FLOWS = ['solar', 'consumption', 'grid_import', 'grid_export', 'generator', 'battery_charge', 'battery_discharge'];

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
function summarise({ year, days, mapped, settings = cleanSettings({}), now = new Date(), soc = null, capacityKwh = null, ev = null, lifetime = null }) {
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

  const battery = batterySection(days, has, soc, capacityKwh);
  return {
    year, generatedAt: Math.floor(now.getTime() / 1000), period, energy, consumption, highs, solar, peakSolarDay, impact, battery,
    ev: ev || { available: false, reason: 'not set up' },
    lifetime: lifetime || { available: false },
  };
}

/**
 * The battery's year: the energy in and out, the cycles (energy discharged ÷ usable capacity), the month with the most,
 * and the average charge level of each month. Without a capacity there are no cycles, but the charge levels still show.
 */
function batterySection(days, has, soc, capacityKwh) {
  const hasFlow = has('battery_discharge');
  const hasSoc = Array.isArray(soc) && soc.some(v => v !== null);
  if (!hasFlow && !hasSoc) return { available: false };
  const out = { available: true, capacityKwh: capacityKwh || null };
  if (hasFlow) {
    out.dischargedKwh = r1(sumOf(days, 'battery_discharge'));
    out.chargedKwh = has('battery_charge') ? r1(sumOf(days, 'battery_charge')) : null;
    if (capacityKwh > 0 && out.dischargedKwh > 0) {
      const mo = monthly(days, 'battery_discharge');
      out.cycles = Math.round(out.dischargedKwh / capacityKwh);
      const weeks = days.filter(d => d.battery_discharge !== null).length / 7;
      out.cyclesPerWeek = weeks > 0 ? r1(out.dischargedKwh / capacityKwh / weeks) : null;
      out.monthlyCycles = mo.totals.map(v => (v === null ? null : r1(v / capacityKwh)));
      const m = pick(rankable(mo), mo.totals, (a, b) => a > b);
      out.mostCyclesMonth = m === null ? null : { month: m + 1, name: MONTHS[m], cycles: Math.round(mo.totals[m] / capacityKwh) };
    } else {
      out.cycles = null; out.reason = capacityKwh > 0 ? undefined : 'no capacity';
    }
  }
  if (hasSoc) {
    out.monthlySocAvg = soc;
    const m = soc.reduce((best, v, i) => (v !== null && (best === null || v > soc[best]) ? i : best), null);
    out.fullestMonth = { month: m + 1, name: MONTHS[m], socPct: soc[m] };
  }
  return out;
}

/** Each month's average battery charge level (%), weighted by readings; 0 is the poller's "no reading", not a level. */
function monthlySoc(db, year) {
  const [from, to] = yearBounds(year);
  const acc = Array.from({ length: 12 }, () => ({ sum: 0, n: 0 }));
  for (const row of readHistorySeries(db, { from, to, fields: ['battery_soc'] })) {
    const v = row.battery_soc, w = Number(row.battery_soc_count) || 0;
    if (!(v > 0) || !(w > 0)) continue;
    const m = new Date(row.timestamp * 1000).getMonth();
    acc[m].sum += v * w; acc[m].n += w;
  }
  return acc.map(a => (a.n ? Math.round(a.sum / a.n) : null));
}

// ── EV charging ───────────────────────────────────────────────────────────
const EARTH_KM = 40075;
const SESSION_GAP_S = 30 * 60;     // a pause shorter than this is the same session
const SESSION_MIN_KWH = 0.1;

/** Charging sessions from the charger's power: runs above the threshold, a pause of under 30 minutes kept within one. */
function evSessions(series, minW, toW = 1) {
  const sessions = [];
  let cur = null;
  for (let i = 0; i < series.length; i++) {
    const w = Number(series[i].value) * toW, t = series[i].timestamp;
    if (!(w >= minW)) continue;
    const next = i + 1 < series.length ? series[i + 1].timestamp : t + 300;
    const kwh = w * Math.min(Math.max(0, next - t), 300) / 3.6e6;   // a reading stands for at most a 5-minute bucket
    if (cur && t - cur.end <= SESSION_GAP_S) {
      // Close enough to the last reading: the same session goes on.
      cur.end = t;
      cur.kwh += kwh;
    } else {
      cur = { start: t, end: t, kwh };
      sessions.push(cur);
    }
  }
  return sessions.filter(s => s.kwh >= SESSION_MIN_KWH);
}

/** The year at the EV charger: sessions (from its power) and energy (from its energy counter, or else its power). */
function evYear(db, year, settings) {
  if (!settings.evPowerMetric && !settings.evEnergyMetric) return { available: false, reason: 'not set up' };
  const [from, to] = yearBounds(year);
  let sessions = null, kwh = null;
  if (settings.evPowerMetric) {
    const toW = settings.evPowerUnit === 'kW' ? 1000 : 1;
    const list = evSessions(readMetricSeries(db, { metric: settings.evPowerMetric, from, to }), settings.evSessionMinW, toW);
    sessions = list.length;
    kwh = list.reduce((s, x) => s + x.kwh, 0);
  }
  if (settings.evEnergyMetric) {
    const peaks = dailyFigures(db, settings.evEnergyMetric, 'total', from - 86400, to - 1);
    const ordered = [...peaks.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    let total = 0;
    for (let i = 0; i < ordered.length; i++) {
      const [day, v] = ordered[i];
      if (!day.startsWith(String(year))) continue;
      if (settings.evEnergyKind === 'daily') total += Math.max(0, v);
      else if (i > 0) total += Math.max(0, v - ordered[i - 1][1]);   // a lifetime counter: what it rose by (a reset adds 0)
    }
    if (ordered.some(([day]) => day.startsWith(String(year)))) kwh = total;
  }
  if (!(kwh > 0) && !sessions) return { available: false, reason: 'no charging' };
  kwh = kwh || 0;
  const km = Math.round(kwh / settings.evKwhPerKm);
  return {
    available: true, sessions, kwh: r1(kwh), km, worldPct: Math.round(km / EARTH_KM * 100),
    xmasTreeYears: r1(kwh * 1000 / (settings.xmasTreeW * 8760)),
  };
}

// ── Lifetime milestones ───────────────────────────────────────────────────
const MILESTONES_KWH = [1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000].map(m => m * 1000);

/**
 * Solar produced since the system was installed, to the end of `year`, and the dates it passed each milestone.
 * `daily` is [{ day, kwh }] of everything recorded, oldest first, through the end of the year. Production before the
 * first recorded day (the baseline) is spread evenly from the install date, so a milestone inside it gets an estimated
 * date. The next milestone gets an expected date from the year's average day.
 */
function lifetimeSection({ year, daily, baselineKwh = 0, installDate = null, avgDayKwh = null }) {
  const firstDay = daily.length ? daily[0].day : null;
  const since = installDate && (!firstDay || installDate < firstDay) ? installDate : firstDay;
  if (!since) return { available: false };
  const milestones = [];
  let total = baselineKwh, k = 0;
  // Inside the baseline: spread over the install date to the first recorded day.
  while (k < MILESTONES_KWH.length && MILESTONES_KWH[k] <= baselineKwh) {
    const a = new Date(`${since}T12:00:00`).getTime(), b = new Date(`${firstDay || since}T12:00:00`).getTime();
    const at = new Date(a + (b - a) * (MILESTONES_KWH[k] / Math.max(baselineKwh, 1)));
    milestones.push({ kwh: MILESTONES_KWH[k], date: localDateString(at).slice(0, 7), estimated: true });
    k++;
  }
  for (const d of daily) {
    total += d.kwh;
    while (k < MILESTONES_KWH.length && total >= MILESTONES_KWH[k]) {
      milestones.push({ kwh: MILESTONES_KWH[k], date: d.day.slice(0, 7), thisYear: d.day.startsWith(String(year)) });
      k++;
    }
  }
  if (total <= 0) return { available: false };
  let next = null;
  if (k < MILESTONES_KWH.length) {
    next = { kwh: MILESTONES_KWH[k], expected: null };
    if (avgDayKwh > 0) {
      const at = new Date(year + 1, 0, 1 + Math.round((MILESTONES_KWH[k] - total) / avgDayKwh));
      next.expected = localDateString(at).slice(0, 7);
    }
  }
  return { available: true, since: since.slice(0, 7), totalKwh: r1(total), baselineKwh, milestones, next };
}

/** Every recorded day's solar, from the first year with history to the end of `year`: [{ day, kwh }]. */
function recordedSolar(db, year, roles) {
  const out = [];
  const first = db.prepare(`SELECT MIN(t) AS t FROM (SELECT MIN(timestamp) AS t FROM history UNION ALL SELECT MIN(bucket_start) AS t FROM history_5m)`).get();
  if (!first || !Number.isFinite(first.t)) return out;
  for (let y = new Date(first.t * 1000).getFullYear(); y <= year; y++) {
    for (const d of readYear(db, y, roles).days) if (d.solar !== null && d.parts > 0) out.push({ day: d.day, kwh: d.solar });
  }
  return out;
}

/** The daily rise of the inverter's own lifetime counter through the end of `year`, the first day's reading as baseline. */
function counterSolar(db, year, metric) {
  const first = firstReading(db, metric);
  if (first === null) return null;
  const [, to] = yearBounds(year);
  const peaks = [...dailyFigures(db, metric, 'total', first, to - 1).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  if (!peaks.length) return null;
  const daily = [];
  for (let i = 1; i < peaks.length; i++) daily.push({ day: peaks[i][0], kwh: Math.max(0, peaks[i][1] - peaks[i - 1][1]) });
  return { baselineKwh: Math.max(0, peaks[0][1]), daily };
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
function computeRecap(year, { db = getDb(), now = new Date(), settings = loadSettings(), roles, expectation = null } = {}) {
  const roleSet = roles || mappedRoles();
  const { days, mapped } = readYear(db, year, roleSet);
  // The year still running counts to the day before: today is not over.
  if (year === now.getFullYear()) {
    const today = localDateString(now);
    for (const d of days) if (d.day >= today) { d.parts = 0; d.complete = false; for (const f of FLOWS) d[f] = null; }
  }
  const soc = roleSet.has('battery_soc') ? monthlySoc(db, year) : null;
  const configured = Number(getConfig('battery_capacity_kwh'));
  const capacityKwh = settings.batteryUsableKwh || (configured > 0 ? configured : null);
  const ev = evYear(db, year, settings);
  const out = summarise({ year, days, mapped, settings, now, soc, capacityKwh, ev });
  const installDate = settings.installDate || getConfig('solar_install_date') || null;
  const avgDayKwh = out.peakSolarDay.available ? out.peakSolarDay.avgDayKwh : null;
  const counter = settings.lifetimeMetric ? counterSolar(db, year, settings.lifetimeMetric) : null;
  out.lifetime = counter
    ? lifetimeSection({ year, daily: counter.daily, baselineKwh: counter.baselineKwh, installDate, avgDayKwh })
    : lifetimeSection({ year, daily: recordedSolar(db, year, roleSet), baselineKwh: settings.lifetimeBaselineKwh, installDate, avgDayKwh });
  out.lifetime.installDateConfirmed = Boolean(settings.installDate);
  out.comparison = comparison({ days, solar: out.solar, expectation, previous: () => readYear(db, year - 1, roleSet).days });
  return out;
}

// ── How the year compares ─────────────────────────────────────────────────
// A self-hosted Epilykos has no fleet of other systems to rank against, so the year is set against what PVGIS (the
// European Commission's solar model) expects for the same panels at the same place, over the days that were recorded;
// without that, against the year before.
const PVGIS_URL = 'https://re.jrc.ec.europa.eu/api/v5_3/PVcalc';
let fetchJson = defaultFetchJson;
const PVGIS_RETRY_MS = 6 * 3600 * 1000;   // after a failed question, PVGIS is left alone this long (the recap opens at once)
const pvgisFailed = new Map();            // inputs key -> when asking last failed

function defaultFetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = require('https').get(url, { timeout: 20000, headers: { Accept: 'application/json' } }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => {
        body += c;
        if (body.length > 2e6) req.destroy(new Error('Too large'));   // 2 MB is far more than any PVGIS answer
      });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (_) { reject(new Error('Invalid JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
  });
}

/** The panels and their place, as PVGIS is asked about them, or null when something needed is not set. */
function pvgisInputs(settings) {
  const lat = Number(getConfig('solar_latitude')), lon = Number(getConfig('solar_longitude'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return null;
  let arrays = [];
  try { arrays = require('./solar').getArrays(); } catch (_) { arrays = []; }
  if (settings.pvKwp) {
    const first = arrays[0] || { tilt: 30, azimuth: lat >= 0 ? 180 : 0 };
    arrays = [{ kwp: settings.pvKwp, tilt: first.tilt, azimuth: first.azimuth }];
  }
  arrays = arrays.filter(a => a.kwp > 0);
  if (!arrays.length) return null;
  const lossFactor = parseFloat(getConfig('solar_loss_factor')) || 0.9;
  const loss = Math.max(0, Math.min(50, Math.round((1 - lossFactor) * 100)));
  return { lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4, loss, arrays: arrays.map(a => ({ kwp: a.kwp, tilt: a.tilt, azimuth: a.azimuth })) };
}

/** PVGIS's aspect: 0 = south, -90 = east, 90 = west (from a compass bearing, 180 = south). */
const aspectOf = compass => {
  let a = Number(compass) - 180;
  while (a > 180) a -= 360;
  while (a < -180) a += 360;
  return a;
};

/**
 * What PVGIS expects each month for these panels: { kwp, monthly: [12 kWh] }, asked once and kept (config
 * recap_pvgis) until the panels or the place change. null when it is off, not set up, or PVGIS cannot be reached.
 */
async function pvgisExpectation(settings = loadSettings()) {
  if (!settings.pvgis) return null;
  const inputs = pvgisInputs(settings);
  if (!inputs) return null;
  const key = JSON.stringify(inputs);
  try { const kept = JSON.parse(getConfig('recap_pvgis') || 'null'); if (kept && kept.key === key && Array.isArray(kept.monthly)) return { kwp: kept.kwp, monthly: kept.monthly }; } catch (_) { /* asked again */ }
  if (Date.now() - (pvgisFailed.get(key) || 0) < PVGIS_RETRY_MS) return null;
  try {
    const monthly = Array(12).fill(0);
    for (const a of inputs.arrays) {
      const q = new URLSearchParams({ lat: inputs.lat, lon: inputs.lon, peakpower: a.kwp, loss: inputs.loss, angle: a.tilt, aspect: aspectOf(a.azimuth), outputformat: 'json' });
      const raw = await fetchJson(`${PVGIS_URL}?${q}`);
      const rows = raw && raw.outputs && raw.outputs.monthly && raw.outputs.monthly.fixed;
      if (!Array.isArray(rows) || rows.length !== 12) throw new Error('Unexpected PVGIS answer');
      for (const r of rows) { const m = Number(r.month) - 1, e = Number(r.E_m); if (m >= 0 && m < 12 && Number.isFinite(e)) monthly[m] += e; }
    }
    const kwp = Math.round(inputs.arrays.reduce((t, a) => t + a.kwp, 0) * 100) / 100;
    const out = { kwp, monthly: monthly.map(v => Math.round(v * 10) / 10) };
    setConfig('recap_pvgis', JSON.stringify({ key, ...out, at: Math.floor(Date.now() / 1000) }));
    return out;
  } catch (e) {
    pvgisFailed.set(key, Date.now());
    try { require('./logger').warn(`[recap] PVGIS could not be asked: ${e.message}`); } catch (_) { /* no logger in tests */ }
    return null;
  }
}

/**
 * The year against PVGIS's expectation over the recorded days (a month with half its days recorded expects half its
 * energy), or else against the year before when both are near enough whole.
 */
function comparison({ days, solar, expectation, previous }) {
  if (!solar || !solar.available) return { available: false };
  if (expectation && expectation.kwp > 0) {
    const seen = Array(12).fill(0), length = Array(12).fill(0);
    for (const d of days) { const m = Number(d.day.slice(5, 7)) - 1; length[m]++; if (d.solar !== null) seen[m]++; }
    const expectedKwh = expectation.monthly.reduce((t, e, m) => t + (length[m] ? e * seen[m] / length[m] : 0), 0);
    if (expectedKwh > 0) {
      return {
        available: true, kind: 'pvgis', kwp: expectation.kwp,
        expectedKwh: r1(expectedKwh), pctOfExpected: Math.round(solar.totalKwh / expectedKwh * 100),
        specificYield: Math.round(solar.totalKwh / expectation.kwp),
        monthlyExpected: expectation.monthly.map((e, m) => (seen[m] ? r1(e * seen[m] / length[m]) : null)),
        wholeYear: seen.every((n, m) => n === length[m]),
      };
    }
  }
  const thisYear = days.filter(d => d.solar !== null).length;
  if (thisYear < 300) return { available: false };
  const before = previous();
  const lastDays = before.filter(d => d.solar !== null && d.parts > 0);
  if (lastDays.length < 300) return { available: false };
  const lastKwh = sumOf(lastDays, 'solar');
  if (!(lastKwh > 0)) return { available: false };
  return { available: true, kind: 'lastYear', lastYearKwh: r1(lastKwh), pctOfLastYear: Math.round(solar.totalKwh / lastKwh * 100) };
}

/** The finished years with history, newest first (a year's recap is shown once the year is over). */
/** The year in December, when its recap opens (as on VRM): it runs to the day before. */
const RECAP_MONTH = 11;
const isOpen = (year, now) => year < now.getFullYear() || (year === now.getFullYear() && now.getMonth() >= RECAP_MONTH);

/** The years with a recap, newest first: every earlier year with history, and this year from 1 December. */
function availableYears(db = getDb(), now = new Date()) {
  const first = db.prepare(`SELECT MIN(t) AS t FROM (SELECT MIN(timestamp) AS t FROM history UNION ALL SELECT MIN(bucket_start) AS t FROM history_5m)`).get();
  if (!first || !Number.isFinite(first.t)) return [];
  const has = (y) => { const [from, to] = yearBounds(y); return Boolean(
    db.prepare('SELECT 1 FROM history_5m WHERE bucket_start >= ? AND bucket_start < ? LIMIT 1').get(from, to)
    || db.prepare('SELECT 1 FROM history WHERE timestamp >= ? AND timestamp < ? LIMIT 1').get(from, to)); };
  const out = [];
  for (let y = now.getFullYear(); y >= new Date(first.t * 1000).getFullYear(); y--) if (isOpen(y, now) && has(y)) out.push(y);
  return out;
}

// ── "Your recap is ready" ─────────────────────────────────────────────────
// Once a year, from 10:00 on 1 December (or the first poll after it in December), the year so far is worked out and,
// when it has figures, the 'recap.ready' event goes to the Notifications rules. Remembered in config recap_notified.
const READY_HOUR = 10;
let tickBusy = false, lastTickCheck = 0;

/** Called with every poll; does its work at most every 10 minutes, and sends at most once a year. */
function tick(now = new Date()) {
  if (tickBusy || now.getTime() - lastTickCheck < 10 * 60 * 1000) return;
  lastTickCheck = now.getTime();
  if (now.getMonth() !== RECAP_MONTH || (now.getDate() === 1 && now.getHours() < READY_HOUR)) return;
  const year = now.getFullYear();
  if (Number(getConfig('recap_notified')) >= year) return;
  const settings = loadSettings();
  if (!settings.enabled || !settings.notify) return;
  tickBusy = true;
  getRecap(year, { now, settings })
    .then(r => {
      setConfig('recap_notified', String(year));
      if (!r.recap || !r.recap.energy || !r.recap.energy.available) return;
      const e = r.recap.energy;
      const produced = e.producedKwh >= 1000 ? `${(e.producedKwh / 1000).toFixed(1)} MWh` : `${Math.round(e.producedKwh)} kWh`;
      require('./notifications/events').emitEvent('recap.ready', {
        title: `Your ${year} recap is ready`, subject: String(year),
        message: `Your system produced ${produced} in ${year}. Open Epilykos to see the year in a few stories.`,
        data: { year },
      });
    })
    .catch(err => { try { require('./logger').warn(`[recap] could not prepare the ${year} recap: ${err.message}`); } catch (_) { /* no logger */ } })
    .finally(() => { tickBusy = false; });
}

// ── Kept figures ──────────────────────────────────────────────────────────
// A finished year's recap is worked out once and kept. It is worked out again when anything it depends on changes: the
// settings, the role mapping, the battery capacity or install date, or the year's history itself (an import, a restore
// or a purge), which the fingerprint of the year's rows catches.
function inputsHash(db, year, settings, expectation = null, now = new Date()) {
  const [from, to] = yearBounds(year);
  const h5 = db.prepare(`SELECT COUNT(*) AS n, TOTAL(daily_solar_last) AS s, TOTAL(daily_consumption_last) AS c, TOTAL(solar_avg) AS p
    FROM history_5m WHERE bucket_start >= ? AND bucket_start < ?`).get(from, to);
  const raw = db.prepare('SELECT COUNT(*) AS n, TOTAL(daily_solar) AS s, TOTAL(solar) AS p FROM history WHERE timestamp >= ? AND timestamp < ?').get(from, to);
  const ev = [settings.evPowerMetric, settings.evEnergyMetric, settings.lifetimeMetric].filter(Boolean).map(m =>
    db.prepare('SELECT COUNT(*) AS n, TOTAL(value_avg) AS v FROM metrics_5m WHERE metric = ? AND bucket_start < ?').get(m, to));
  // The year still running is worked out once a day (to the day before); a finished one when its history changes.
  const running = year === now.getFullYear();
  const data = running ? localDateString(now) : [h5, raw, ev];
  const parts = [settings, getConfig('role_metrics') || '', getConfig('battery_capacity_kwh') || '', getConfig('solar_install_date') || '', data, expectation, RECAP_VERSION];
  return require('crypto').createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}
const RECAP_VERSION = 1;   // bumped when the figures are worked out differently, so kept recaps are redone

/**
 * The recap of a finished year: { recap } kept or worked out now, or { error, status } for a year still running or with
 * no history.
 */
async function getRecap(year, { db = getDb(), now = new Date(), settings = loadSettings(), roles, fresh = false } = {}) {
  if (!Number.isInteger(year)) return { status: 400, error: 'Not a year' };
  if (!isOpen(year, now)) return { status: 404, error: `The ${year} recap is ready on 1 December ${year}` };
  if (!availableYears(db, now).includes(year)) return { status: 404, error: `No history for ${year}` };
  const expectation = await pvgisExpectation(settings);
  const hash = inputsHash(db, year, settings, expectation, now);
  if (!fresh) {
    const kept = db.prepare('SELECT inputs_hash, json FROM recap_cache WHERE year = ?').get(year);
    if (kept && kept.inputs_hash === hash) { try { return { recap: JSON.parse(kept.json) }; } catch (_) { /* worked out again */ } }
  }
  const recap = computeRecap(year, { db, now, settings, roles, expectation });
  db.prepare('INSERT OR REPLACE INTO recap_cache (year, computed_at, inputs_hash, json) VALUES (?, ?, ?, ?)')
    .run(year, Math.floor(now.getTime() / 1000), hash, JSON.stringify(recap));
  return { recap };
}

/** A recap as a visitor sees it: no lifetime baseline, and the battery and EV charging only when every reading is shared. */
function forVisitor(recap, seesAll) {
  const out = { ...recap, lifetime: { ...recap.lifetime } };
  delete out.lifetime.baselineKwh;
  delete out.lifetime.installDateConfirmed;
  if (!seesAll) { out.battery = { available: false }; out.ev = { available: false }; }
  return out;
}

module.exports = {
  tick, resetTickForTests: () => { lastTickCheck = 0; tickBusy = false; },
  getRecap, forVisitor, inputsHash, pvgisExpectation, pvgisInputs, comparison,
  setFetchForTests: fn => { fetchJson = fn || defaultFetchJson; pvgisFailed.clear(); },
  DEFAULTS, cleanSettings, loadSettings, saveSettings,
  yearBounds, yearDays, dayParts, dailyCoverage, readYear, energyFromPower,
  summarise, perspective, computeRecap, availableYears, MONTHS,
  monthlySoc, evSessions, evYear, lifetimeSection, MILESTONES_KWH,
};
