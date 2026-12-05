/**
 * The dashboard's data (mounted at /api). Mostly public: visitors get what the dashboards shared with
 * them show (modules/publicMetrics.js), signed-in users everything.
 *
 *   GET /dashboard-state       everything a dashboard page shows (also pushed over the live connection)
 *   GET /dashboard-config      the dashboards (a visitor gets the ones shared with them)
 *   GET /public-config         title, logo, colours and the other look settings
 *   GET /current               the latest role readings in kW / kWh
 *   GET /metrics/current       every metric's latest value      GET /metrics/names   their names
 *   GET /metrics/history       one metric over a time range
 *   GET /history               role history over a range, for the power chart
 *   GET /history/power-stats   mean, min, max and latest power over a range
 *   GET /energy/hourly         a day's energy per hour (with the forecast)
 *   GET /daily  /monthly       energy per day / per month
 *   GET /peaks  /histogram     the daily peaks, and how the readings are spread
 *   GET /grid/status  /grid/timeline     the grid now, and when it was on and off
 *   GET /savings               what the solar saved
 *   GET /solar-forecast  /solar/intraday the forecast, and today's forecast against what came in
 *   GET /network-config        the local and remote addresses, for the app's connection switching
 *
 * @module routes/metrics
 */
const express = require('express');
const { logger } = require('../modules/logger');
const { getConfig, getDb } = require('../modules/database');
const { computeTodaySolar, getSolarForecast } = require('../modules/solar');
const { getGridHours, getGridDailyHours, getGridTimeline, getCurrentGridStatus } = require('../modules/grid');
const { getGeneratorHours, getGeneratorDailyHours, getGeneratorTimeline, getCurrentGeneratorStatus } = require('../modules/generator');
const { getSavings } = require('../modules/savings');
const metricSanity = require('../modules/metricSanity');
const { getDashboardConfig } = require('../modules/dashboard-config');
const { forVisitor } = require('../modules/dashboardVisibility');
const publicMetrics = require('../modules/publicMetrics');
const { localDateString } = require('../modules/localTime');
const { readHistorySeries, readDailySnapshots, readPowerStats } = require('../modules/timeseriesReader');
const { computeSavings } = require('../modules/solarValue');
const { readHourlyEnergy } = require('../modules/energyHourly');
const { hourlyForecast, projectBattery } = require('../modules/energyForecast');
const peaks = require('../modules/peaks');

const { getCurrentMetrics, getMetricHistory } = require('../modules/metrics');

const router = express.Router();

const POWER_HISTORY_BUCKET_SECONDS = 600;
const POWER_HISTORY_FIELDS = ['consumption', 'solar', 'battery_charge', 'battery_discharge', 'grid_import', 'grid_export', 'battery_soc', 'generator'];

/**
 * Re-bucket readHistorySeries() instant rows (5-min aggregate avgs + raw
 * points, each carrying a `<field>_count`) into POWER_HISTORY_BUCKET_SECONDS
 * (10-min) buckets using count-weighted averaging — a naive mean-of-means
 * would under-weight a 5-min aggregate bucket (count=60) against a lone raw
 * point (count=1) that happens to land in the same 10-min window.
 */
function bucketPowerHistory(rows) {
  const buckets = new Map();
  for (const row of rows) {
    const timestamp = Math.floor(row.timestamp / POWER_HISTORY_BUCKET_SECONDS) * POWER_HISTORY_BUCKET_SECONDS;
    let bucket = buckets.get(timestamp);
    if (!bucket) { bucket = { timestamp, sums: {}, counts: {} }; buckets.set(timestamp, bucket); }
    for (const field of POWER_HISTORY_FIELDS) {
      const value = row[field];
      if (value == null) continue;
      const count = row[`${field}_count`] || 1;
      bucket.sums[field] = (bucket.sums[field] || 0) + value * count;
      bucket.counts[field] = (bucket.counts[field] || 0) + count;
    }
  }
  return [...buckets.values()]
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(bucket => {
      const out = { timestamp: bucket.timestamp };
      for (const field of POWER_HISTORY_FIELDS) out[field] = bucket.counts[field] ? bucket.sums[field] / bucket.counts[field] : null;
      return out;
    });
}

/**
 * Latest history row projected to the dashboard's "current" shape (kW / kWh,
 * savings). Returns null when no history row exists yet.
 */
function buildCurrentData(db, savings) {
  const latest = db.prepare('SELECT * FROM history ORDER BY timestamp DESC LIMIT 1').get();
  if (!latest) return null;
  const dailySolarKwh = computeTodaySolar();
  savings = savings || computeSavings({ todaySolarKwh: dailySolarKwh, db });
  return {
    consumption_kw: latest.consumption / 1000,
    solar_kw: latest.solar / 1000,
    battery_charge_kw: latest.battery_charge / 1000,
    battery_discharge_kw: latest.battery_discharge / 1000,
    battery_power_kw: (latest.battery_charge - latest.battery_discharge) / 1000,
    grid_import_kw: latest.grid_import / 1000,
    grid_export_kw: latest.grid_export / 1000,
    battery_soc: latest.battery_soc,
    daily_consumption_kwh: latest.daily_consumption,
    daily_solar_kwh: dailySolarKwh,
    daily_battery_charge_kwh: latest.daily_battery_charge,
    daily_battery_discharge_kwh: latest.daily_battery_discharge,
    daily_grid_import_kwh: latest.daily_grid_import,
    daily_grid_export_kwh: latest.daily_grid_export,
    generator_kw: (latest.generator || 0) / 1000,
    daily_generator_kwh: latest.daily_generator,
    savings_currency: savings.currency,
    savings_rate: savings.rate,
    generator_price: savings.generatorPrice,
    today_savings: savings.today,
    all_time_savings: savings.all,
    timestamp: latest.timestamp * 1000
  };
}

/**
 * What energy cost, per period: each day's counter (kWh) times a price from
 * Settings. Unavailable when no daily counter is mapped, rather than a
 * misleading 0.
 */
function computeEnergyCost(db, { role, price: priceKey, fallback }) {
  let roles = {};
  try { roles = JSON.parse(getConfig('role_metrics') || '{}') || {}; } catch (e) { roles = {}; }
  if (!roles[role]) return { available: false };
  const n = parseFloat(getConfig(priceKey));
  const price = Number.isFinite(n) && n >= 0 ? n : fallback;
  const now = new Date();
  const today = localDateString(now);
  const dow = now.getDay();
  const weekStart = localDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (dow === 0 ? 6 : dow - 1)));
  const kwh = { day: 0, week: 0, month: 0, year: 0, all: 0 };
  for (const r of readDailySnapshots(db, { fields: [role], cached: true })) {
    const v = Number(r[role]);
    if (!Number.isFinite(v) || v <= 0 || r.day > today) continue;
    kwh.all += v;
    if (r.day.slice(0, 4) === today.slice(0, 4)) kwh.year += v;
    if (r.day.slice(0, 7) === today.slice(0, 7)) kwh.month += v;
    if (r.day >= weekStart) kwh.week += v;
    if (r.day === today) kwh.day += v;
  }
  const cost = Object.fromEntries(Object.entries(kwh).map(([k, v]) => [k, Math.round(v * price * 100) / 100]));
  return { available: true, currency: getConfig('savings_currency') || '€', price, kwh, cost };
}

/** What the grid energy bought cost: the daily grid import times the grid buy price. */
function computeGridCost(db) {
  return computeEnergyCost(db, { role: 'daily_grid_import', price: 'savings_rate', fallback: 0.30 });
}

/** What the generator's energy cost: the daily generator counter times the generator price. */
function computeGeneratorCost(db) {
  const out = computeEnergyCost(db, { role: 'daily_generator', price: 'generator_price', fallback: 0 });
  // No price set: a cost of 0 would read as free power.
  return out.available && !(out.price > 0) ? { available: false, needsPrice: true } : out;
}

const NO_TIMELINE = { configured: false, available: false, segments: [], windowStart: 0, windowEnd: 0 };
const DAILY_FIELDS = ['daily_solar', 'daily_consumption', 'daily_battery_charge', 'daily_battery_discharge', 'daily_grid_import', 'daily_grid_export', 'daily_generator'];

/**
 * Hours on per period, the 24-hour timeline and the last 30 days, for the grid or the generator.
 * All zeros when no status metric is set up for it.
 */
async function onOffSummary(status, { hours, timeline, daily }) {
  const [day, week, month, year, all, line] = status.configured
    ? await Promise.all([hours('day'), hours('week'), hours('month'), hours('year'), hours('all'), timeline()])
    : [0, 0, 0, 0, 0, NO_TIMELINE];
  return {
    hours: { day, week, month, year, all, configured: status.configured, available: status.available },
    timeline: line,
    daily: { configured: status.configured, days: status.configured ? daily(30) : [] },
  };
}

/**
 * Everything a dashboard page is sent: the latest values, every metric, savings, grid and generator
 * status, the last 24 hours of power, the last 7 days of energy, and the parts behind combined totals.
 * The polling cycle builds this every 30 seconds; pages get it over HTTP and the live connection.
 */
async function buildDashboardState() {
  const db = getDb();
  const start = Date.now();
  // Today's solar once per build: the same figure feeds the savings and the forecast cards.
  const todaySolarKwh = computeTodaySolar({ fresh: true });
  const computedSavings = computeSavings({ todaySolarKwh, db });
  const currentData = buildCurrentData(db, computedSavings);

  const gridStatus = await getCurrentGridStatus();
  const generatorStatus = await getCurrentGeneratorStatus();
  const now = Math.floor(Date.now() / 1000);

  const [metrics, savings] = await Promise.all([getCurrentMetrics(), getSavings(computedSavings)]);

  const grid = await onOffSummary(gridStatus, { hours: getGridHours, timeline: () => getGridTimeline('24h'), daily: getGridDailyHours });
  const generator = await onOffSummary(generatorStatus, { hours: getGeneratorHours, timeline: getGeneratorTimeline, daily: getGeneratorDailyHours });

  // The last 24 hours of power, in 10-minute steps, in kW.
  const historyRows = bucketPowerHistory(readHistorySeries(db, { from: now - 86400, to: now, toInclusive: true, fields: POWER_HISTORY_FIELDS }));
  const powerHistory = historyRows.map(r => ({
    timestamp: r.timestamp * 1000,
    consumption_kw: r.consumption / 1000,
    solar_kw: r.solar / 1000,
    battery_charge_kw: r.battery_charge / 1000,
    battery_discharge_kw: r.battery_discharge / 1000,
    battery_power_kw: (r.battery_charge - r.battery_discharge) / 1000,
    grid_import_kw: r.grid_import / 1000,
    grid_export_kw: r.grid_export / 1000,
    generator_kw: (r.generator || 0) / 1000,
    battery_soc: r.battery_soc ?? null,
  }));

  // The last 7 days' energy, for the daily bars.
  const dailyEnergyBar = readDailySnapshots(db, { from: now - 7 * 86400, to: now, toInclusive: true, fields: DAILY_FIELDS }).map(r => ({
    day: r.day,
    solar_kwh: r.daily_solar,
    consumption_kwh: r.daily_consumption,
    battery_charge_kwh: r.daily_battery_charge,
    battery_discharge_kwh: r.daily_battery_discharge,
    grid_import_kwh: r.daily_grid_import,
    grid_export_kwh: r.daily_grid_export,
    generator_kwh: r.daily_generator,
  }));

  logger.debug(`buildDashboardState took ${Date.now() - start}ms`);

  return {
    current: currentData,
    metrics,
    savings,
    gridStatus,
    gridHours: grid.hours,
    gridTimeline: grid.timeline,
    gridDaily: grid.daily,
    gridCost: computeGridCost(db),
    generatorStatus,
    generatorHours: generator.hours,
    generatorTimeline: generator.timeline,
    generatorDaily: generator.daily,
    generatorCost: computeGeneratorCost(db),
    powerHistory,
    dailyEnergyBar,
    breakdowns: safeBreakdowns(),
    // Energy produced today, pushed with the live readings so the forecast and PV Today
    // cards update with them. No timestamp: an unchanged value must stay an empty delta.
    solarToday: { kwh: Math.round(todaySolarKwh * 1000) / 1000, date: localDateString() },
  };
}

/**
 * The dashboard state for page loads: a page asks for it over HTTP and again
 * when its live connection opens, and the editor asks twice, so builds a
 * moment apart share one. The polling broadcast still builds fresh.
 */
const SHARED_STATE_MS = 2000;
let sharedState = null;   // { at, promise }
function sharedDashboardState() {
  const db = getDb();
  if (sharedState && sharedState.db === db && Date.now() - sharedState.at < SHARED_STATE_MS) return sharedState.promise;
  const entry = { db, at: Date.now(), promise: buildDashboardState() };
  entry.promise.catch(() => { if (sharedState === entry) sharedState = null; });
  sharedState = entry;
  return entry.promise;
}

// The parts behind combined totals, for cards that can show them (never fails the state).
function safeBreakdowns() {
  try { return require('../modules/combinedMetrics').buildBreakdowns(); }
  catch (err) { logger.warn('[dashboard] breakdowns unavailable:', err.message); return { metrics: {}, roles: {} }; }
}

router.get('/public-config', async (req, res) => {
  try {
    const keys = ['dashboard_title', 'dashboard_logo', 'dashboard_favicon', 'dashboard_bg_color', 'dashboard_bg_color_light', 'dashboard_bg_color_dark', 'dashboard_bg_image', 'transparent_blocks', 'square_corners', 'glass_cards', 'glass_blur', 'glass_frost', 'desktop_dashboard', 'mobile_dashboard', 'tabs_position', 'savings_currency', 'savings_rate', 'solar_capacity_kwp'];
    const config = {};
    for (const key of keys) config[key] = getConfig(key);
    config.dashboard_title = config.dashboard_title || '⚡ Epilykos';
    config.savings_currency = config.savings_currency || '€';
    config.savings_rate = config.savings_rate || '0.30';
    // Looks (square corners, colours, title) are changed in Settings and must show on
    // the next page load: the browser asks again every time (a 304 when unchanged).
    res.set('Cache-Control', 'no-cache');
    res.json(config);
  } catch (err) {
    logger.error('Error in /api/public-config:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/current', async (req, res) => {
  try {
    const current = buildCurrentData(getDb());
    res.set('Cache-Control', 'public, max-age=10');
    if (current) {
      const sanity = metricSanity.getStatus();
      res.json({ ...current, metric_sanity: publicMetrics.seesAll(req) ? sanity : publicMetrics.filterMap(sanity, publicMetrics.allowedNames()) });
    } else {
      res.json({ error: 'No data yet' });
    }
  } catch (err) {
    logger.error('Error in /api/current:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/history/power-stats', (req, res) => {
  const invalid = message => res.status(400).json({ error: { code: 'invalid_request', message } });
  const integerParam = value => typeof value === 'string' && /^-?(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
  const from = integerParam(req.query.from), to = integerParam(req.query.to);
  if (from === null || to === null) return invalid('from and to must be safe integer Unix epoch seconds');
  if (from >= to) return invalid('from must be less than to');
  if (to - from > 7 * 86400) return invalid('range must not exceed 7 days');
  if (typeof req.query.fields !== 'string' || !req.query.fields.trim()) return invalid('fields must be a comma-separated list');
  const fields = [...new Set(req.query.fields.split(',').map(value => value.trim()).filter(Boolean))];
  if (!fields.length || fields.length > 7) return invalid('fields must contain 1 to 7 unique field IDs');
  try { res.json(readPowerStats(getDb(), { from, to, fields })); }
  catch (err) { logger.error('Error in /api/history/power-stats:', err); res.status(500).json({ error: { code: 'internal_error', message: 'Internal server error' } }); }
});

// Hourly kWh, energy flows, battery charge and costs for one local day.
router.get('/energy/hourly', async (req, res) => {
  const date = req.query.date ? String(req.query.date) : localDateString();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date + 'T12:00:00').getTime())) {
    return res.status(400).json({ error: { code: 'invalid_request', message: 'date must be YYYY-MM-DD' } });
  }
  const price = key => { const n = parseFloat(getConfig(key)); return Number.isFinite(n) && n >= 0 ? n : 0; };
  try {
    const out = readHourlyEnergy(getDb(), { date, prices: { buy: price('savings_rate'), sell: price('energy_sell_price'), batteryWear: price('battery_wear_cost'), generator: price('generator_price') } });
    out.currency = getConfig('savings_currency') || '';
    // ?forecast=1 adds consumption, base load and solar forecasts per hour.
    if (req.query.forecast === '1') {
      let solar = null;
      if (date >= localDateString()) { try { solar = await getSolarForecast(); } catch (err) { logger.warn('[energy/hourly] solar forecast unavailable:', err.message); } }
      out.forecast = hourlyForecast(getDb(), { date, solarForecast: solar });
      if (date === localDateString()) out.forecast.battery = projectBattery(out, out.forecast, { capacityKwh: price('battery_capacity_kwh'), minSoc: price('battery_min_soc') });
    }
    res.json(out);
  } catch (err) {
    logger.error('Error in /api/energy/hourly:', err);
    res.status(500).json({ error: { code: 'internal_error', message: 'Internal server error' } });
  }
});

router.get('/history', async (req, res) => {
  const requestedDays = parseInt(req.query.days);
  if (isNaN(requestedDays) || requestedDays < 1) return res.status(400).json({ error: 'days must be a positive integer (1-7)' });
  const days = Math.min(requestedDays, 7);
  const now = Math.floor(Date.now() / 1000);
  const since = now - (days * 24 * 3600);
  try {
    const db = getDb();
    const rows = readHistorySeries(db, { from: since, to: now, toInclusive: true, fields: ['consumption', 'solar', 'battery_charge', 'battery_discharge', 'grid_import', 'grid_export', 'battery_soc', 'daily_consumption', 'daily_solar', 'daily_battery_charge', 'daily_battery_discharge', 'daily_grid_import', 'daily_grid_export'] });
    res.json(rows.map(r => ({
      consumption: r.consumption, solar: r.solar, battery_charge: r.battery_charge,
      battery_discharge: r.battery_discharge, grid_import: r.grid_import, grid_export: r.grid_export,
      battery_soc: r.battery_soc, daily_consumption: r.daily_consumption, daily_solar: r.daily_solar,
      daily_battery_charge: r.daily_battery_charge, daily_battery_discharge: r.daily_battery_discharge,
      daily_grid_import: r.daily_grid_import, daily_grid_export: r.daily_grid_export,
      consumption_kw: r.consumption / 1000,
      solar_kw: r.solar / 1000,
      battery_charge_kw: r.battery_charge / 1000,
      battery_discharge_kw: r.battery_discharge / 1000,
      battery_power_kw: (r.battery_charge - r.battery_discharge) / 1000,
      grid_import_kw: r.grid_import / 1000,
      grid_export_kw: r.grid_export / 1000,
      timestamp: r.timestamp * 1000
    })));
  } catch (err) {
    logger.error('Error in /api/history:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Daily role -> table column.
const PART_FIELDS = { daily_consumption: 'consumption_kwh', daily_solar: 'solar_kwh', daily_battery_charge: 'battery_charge_kwh', daily_battery_discharge: 'battery_discharge_kwh', daily_grid_import: 'grid_import_kwh', daily_grid_export: 'grid_export_kwh' };
/**
 * Add `parts` to table rows: for each column whose daily role is a combined
 * total with recorded parts, { [field]: [{ label, value, parts? }] } with the
 * kWh of the row's days added up. Rows without recorded parts get none.
 */
function attachParts(rows, fromDay, toDay, daysOf) {
  let byRole;
  try { byRole = require('../modules/combinedMetrics').partDays(fromDay, toDay); } catch (err) { logger.warn('[tables] parts unavailable:', err.message); return; }
  for (const [role, info] of Object.entries(byRole)) {
    const field = PART_FIELDS[role]; if (!field) continue;
    for (const row of rows) {
      const days = daysOf(row).filter(d => info.days[d]);
      if (!days.length) continue;
      const fill = tree => tree.map(p => {
        const o = { label: p.label, value: Math.round(days.reduce((s, d) => s + (info.days[d][p.metric] || 0), 0) * 1000) / 1000 };
        if (p.parts) o.parts = fill(p.parts);
        return o;
      });
      (row.parts = row.parts || {})[field] = fill(info.tree);
      // A month whose parts start part-way (recording began then, or gaps):
      // say from when, since its total covers every day.
      const all = daysOf(row), today = localDateString();
      if (all.length > 1 && all.some(d => d < days[0] && d <= today)) (row.partsSince = row.partsSince || {})[field] = days[0];
    }
  }
}

router.get('/daily', async (req, res) => {
  const requestedDays = parseInt(req.query.days);
  // 366: the energy chart's year view starts on the 1st of the month 11 months back.
  if (isNaN(requestedDays) || requestedDays < 1) return res.status(400).json({ error: 'days must be a positive integer (1-366)' });
  const days = Math.min(requestedDays, 366);
  const now = new Date();
  const dateArray = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    dateArray.push(localDateString(d));
  }
  const startUnix = Math.floor(new Date(dateArray[0] + 'T00:00:00').getTime() / 1000);
  const endUnix = Math.floor(now.getTime() / 1000);
  try {
    const db = getDb();
    const rows = readDailySnapshots(db, { from: startUnix, to: endUnix, toInclusive: true, fields: ['daily_consumption', 'daily_solar', 'daily_battery_charge', 'daily_battery_discharge', 'daily_grid_import', 'daily_grid_export', 'daily_generator'] }).map(r => ({ day: r.day, consumption_kwh: r.daily_consumption, solar_kwh: r.daily_solar, battery_charge_kwh: r.daily_battery_charge, battery_discharge_kwh: r.daily_battery_discharge, grid_import_kwh: r.daily_grid_import, grid_export_kwh: r.daily_grid_export, generator_kwh: r.daily_generator }));
    const dataMap = {};
    rows.forEach(r => { dataMap[r.day] = r; });
    const result = dateArray.map(date => {
      const d = dataMap[date];
      return {
        day: date,
        consumption_kwh: d?.consumption_kwh || 0,
        solar_kwh: d?.solar_kwh || 0,
        battery_charge_kwh: d?.battery_charge_kwh || 0,
        battery_discharge_kwh: d?.battery_discharge_kwh || 0,
        grid_import_kwh: d?.grid_import_kwh || 0,
        grid_export_kwh: d?.grid_export_kwh || 0,
        generator_kwh: d?.generator_kwh || 0
      };
    });
    attachParts(result, dateArray[0], dateArray[dateArray.length - 1], row => [row.day]);
    res.json(result);
  } catch (err) {
    logger.error('Error in /api/daily:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Peaks and histograms (Daily peak and Histogram cards; modules/peaks.js) ──
const MAX_PEAK_DAYS = 3660;
function peakParams(req) {
  const days = parseInt(req.query.days, 10);
  const source = req.query.source === 'metric' ? 'metric' : 'solar';
  const metric = String(req.query.metric || '').trim().slice(0, 200);
  if (!Number.isInteger(days) || days < 1 || days > MAX_PEAK_DAYS) return { error: `days must be a whole number from 1 to ${MAX_PEAK_DAYS}` };
  if (source === 'metric' && !metric) return { error: 'metric is needed when source is metric' };
  const now = new Date(), { from, fromDay } = peaks.windowOf(days, now);
  return { days, source, metric, now, from, fromDay, to: Math.floor(now.getTime() / 1000) + 1 };
}
function peakMap(db, p) {
  return p.source === 'metric' ? peaks.dailyMetricPeaks(db, p.metric, p.from, p.to, p.fromDay) : peaks.dailySolarPeaks(db, p.from, p.to, p.fromDay);
}

/** The highest value of each of the last `days` days: stored solar power (W) or one metric's daily highest. */
router.get('/peaks', (req, res) => {
  const p = peakParams(req);
  if (p.error) return res.status(400).json({ error: p.error });
  try {
    const series = peaks.peaksSeries(peakMap(getDb(), p), p.days, p.now);
    const values = series.map(d => d.value).filter(v => v !== null);
    const best = series.reduce((b, d) => (d.value !== null && (!b || d.value > b.value) ? d : b), null);
    res.json({ source: p.source, metric: p.source === 'metric' ? p.metric : undefined, unit: p.source === 'solar' ? 'W' : undefined, days: series, highest: best, median: peaks.median(values), daysWithData: values.length });
  } catch (err) {
    logger.error('Error in /api/peaks:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * A histogram: mode=peaks counts days by their peak; mode=time (solar only) counts hours by
 * the 5-minute average power, night left out unless night=1.
 */
router.get('/histogram', (req, res) => {
  const p = peakParams(req);
  if (p.error) return res.status(400).json({ error: p.error });
  const mode = req.query.mode === 'time' ? 'time' : 'peaks';
  const bins = Math.min(40, Math.max(2, parseInt(req.query.bins, 10) || 10));
  try {
    const db = getDb();
    if (mode === 'time') {
      const includeNight = req.query.night === '1' || req.query.night === 'true';
      const samples = peaks.solarPowerSamples(db, p.from, p.to, { includeNight });
      const h = peaks.histogram(samples, { bins, fromZero: true, weight: 5 / 60 });
      return res.json({ mode, source: 'solar', unit: 'W', includeNight, nightBelowWatts: includeNight ? 0 : peaks.NIGHT_WATTS, ...h });
    }
    const values = [...peakMap(db, p).values()];
    res.json({ mode, source: p.source, metric: p.source === 'metric' ? p.metric : undefined, unit: p.source === 'solar' ? 'W' : undefined, ...peaks.histogram(values, { bins }) });
  } catch (err) {
    logger.error('Error in /api/histogram:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/monthly', async (req, res) => {
  try {
    const now = new Date();
    const allMonths = req.query.all === '1' || req.query.all === 'true';
    const months = [];
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push({
        key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
        display: `${monthNames[d.getMonth()]} ${d.getFullYear().toString().slice(2)}`
      });
    }
    const db = getDb();
    const dailyRows = readDailySnapshots(db, { fields: ['daily_consumption', 'daily_solar', 'daily_battery_charge', 'daily_battery_discharge', 'daily_grid_import', 'daily_grid_export', 'daily_generator'], cached: true });
    const monthTotals = new Map();
    for (const r of dailyRows) {
      const month = r.day.slice(0, 7);
      const total = monthTotals.get(month) || { month, consumption_kwh: 0, solar_kwh: 0, battery_charge_kwh: 0, battery_discharge_kwh: 0, grid_import_kwh: 0, grid_export_kwh: 0, generator_kwh: 0 };
      total.generator_kwh += r.daily_generator || 0;
      total.consumption_kwh += r.daily_consumption || 0; total.solar_kwh += r.daily_solar || 0; total.battery_charge_kwh += r.daily_battery_charge || 0; total.battery_discharge_kwh += r.daily_battery_discharge || 0; total.grid_import_kwh += r.daily_grid_import || 0; total.grid_export_kwh += r.daily_grid_export || 0;
      monthTotals.set(month, total);
    }
    // ?all=1 — every month with recorded days, oldest first (the energy chart's year-on-year view).
    if (allMonths) {
      const round = v => Math.round(v * 1000) / 1000;
      return res.json([...monthTotals.values()].sort((a, b) => a.month.localeCompare(b.month)).map(t => ({
        month: t.month,
        consumption_kwh: round(t.consumption_kwh), solar_kwh: round(t.solar_kwh),
        battery_charge_kwh: round(t.battery_charge_kwh), battery_discharge_kwh: round(t.battery_discharge_kwh),
        grid_import_kwh: round(t.grid_import_kwh), grid_export_kwh: round(t.grid_export_kwh), generator_kwh: round(t.generator_kwh)
      })));
    }
    const rows = [...monthTotals.values()].sort((a, b) => b.month.localeCompare(a.month)).slice(0, 12);
    const dataMap = {};
    rows.forEach(r => { dataMap[r.month] = r; });
    const result = months.map(m => {
      const d = dataMap[m.key];
      return {
        month: m.key,
        display: m.display,
        consumption_kwh: d?.consumption_kwh || 0,
        solar_kwh: d?.solar_kwh || 0,
        battery_charge_kwh: d?.battery_charge_kwh || 0,
        battery_discharge_kwh: d?.battery_discharge_kwh || 0,
        grid_import_kwh: d?.grid_import_kwh || 0,
        grid_export_kwh: d?.grid_export_kwh || 0,
        generator_kwh: d?.generator_kwh || 0
      };
    });
    // Each month's parts are the sum of its days.
    const monthDays = key => { const [y, mo] = key.split('-').map(Number); const n = new Date(y, mo, 0).getDate(); return Array.from({ length: n }, (_, i) => `${key}-${String(i + 1).padStart(2, '0')}`); };
    attachParts(result, `${months[0].key}-01`, `${months[months.length - 1].key}-31`, row => monthDays(row.month));
    res.json(result);
  } catch (err) {
    logger.error('Error in /api/monthly:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/grid/status', async (req, res) => {
  try {
    res.json(await getCurrentGridStatus());
  } catch (err) {
    logger.error('Error in /api/grid/status:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/grid/timeline', async (req, res) => {
  try {
    const period = req.query.period || '24h';
    res.json(await getGridTimeline(period));
  } catch (err) {
    logger.error('Error in /api/grid/timeline:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/savings', async (req, res) => {
  try {
    res.json(await getSavings());
  } catch (err) {
    logger.error('Error in /api/savings:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/solar-forecast', async (req, res) => {
  try {
    // S5-front-A: per-card rest_map from dashboard config (JSON string).
    // Missing/malformed/non-object -> {} (backend identity aliases apply).
    let restMap = {};
    const rawMap = req.query.rest_map;
    if (rawMap != null && rawMap !== '') {
      try {
        const parsed = JSON.parse(rawMap);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) restMap = parsed;
      } catch { restMap = {}; }
    }
    res.json(await getSolarForecast(req.query.source, restMap));
  } catch (err) {
    logger.error('Error in /api/solar-forecast:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/solar/intraday', async (req, res) => {
  try {
    const field = req.query.field || 'solar';
    const allowed = ['solar', 'consumption', 'battery_charge', 'battery_discharge', 'grid_import', 'grid_export'];
    if (!allowed.includes(field)) return res.status(400).json({ error: `Invalid field. Allowed: ${allowed.join(', ')}` });
    const now = new Date();
    const todayStart = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000);
    const db = getDb();
    const rows = db.prepare(`SELECT timestamp, ${field} as watts, daily_solar FROM history WHERE timestamp >= ? ORDER BY timestamp ASC`).all(todayStart);
    res.json(rows.map(r => ({ timestamp: r.timestamp, watts: r.watts, daily_solar: r.daily_solar })));
  } catch (err) {
    logger.error('Error in /api/solar/intraday:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/dashboard-state', async (req, res) => {
  try {
    const state = await sharedDashboardState();
    // A visitor gets the readings the public dashboards show, not every metric (modules/publicMetrics.js).
    res.json(publicMetrics.seesAll(req) ? state : publicMetrics.filterState(state, publicMetrics.allowedNames()));
  } catch (err) {
    logger.error('Aggregated state error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/dashboard-config', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  try {
    const config = getDashboardConfig();
    // A visitor gets only the dashboards chosen as the default or expressly made visible (Settings → Appearance).
    if (req.session && req.session.authenticated) return res.json(config);
    res.json(forVisitor(config, {
      desktop: getConfig('desktop_dashboard'), mobile: getConfig('mobile_dashboard'), extra: getConfig('public_dashboards'),
    }));
  } catch (err) {
    logger.error('Error fetching dashboard config:', err);
    const fallback = {
      dashboards: [{ id: 'main', name: 'Main', layout: [] }],
      activeDashboard: 'main'
    };
    res.status(500).json(fallback);
  }
});


// ── Readings: every metric, one metric's history, the names ──
// A visitor reads what the dashboards shown to them use (modules/publicMetrics.js) and a thinned history; signed in, everything.
router.get('/metrics/current', async (req, res) => {
  try {
    const metrics = getCurrentMetrics();
    res.json(publicMetrics.seesAll(req) ? metrics : publicMetrics.filterMap(metrics, publicMetrics.allowedNames()));
  } catch (err) {
    logger.error('Error in /api/metrics/current:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const PUBLIC_HISTORY_MAX_POINTS = 2016;   // a week of 5-minute points
router.get('/metrics/history', async (req, res) => {
  const metric = req.query.metric;
  if (!metric || typeof metric !== 'string' || metric.length > 128) return res.status(400).json({ error: 'metric is required (max 128 chars)' });
  const hours = parseInt(req.query.hours) || 24;
  // Public (dashboard) reads are capped at the 7 days the cards ask for: a
  // year of raw readings is a heavy response anyone could request. Signed in,
  // up to a year.
  const signedIn = !!(req.session && req.session.authenticated);
  // A visitor reads the readings the dashboards visible to them show; the rest need a sign-in (or sharing on).
  if (!publicMetrics.seesAll(req) && !publicMetrics.allowedNames().has(metric)) return res.status(403).json({ error: 'This reading is not shown on a public dashboard. Sign in to see it.' });
  const maxHours = signedIn ? 8760 : 168;
  if (isNaN(hours) || hours < 1) return res.status(400).json({ error: `hours must be 1-${maxHours}` });
  if (hours > maxHours) return res.status(signedIn ? 400 : 403).json({ error: signedIn ? 'hours must be 1-8760' : 'Without signing in, history covers up to 7 days (168 hours).' });
  try {
    // Without signing in, a long series is thinned to the stored 5-minute resolution (2,016 points for a week): the
    // cards need no more, and an anonymous request should not cost a raw week of a fast metric.
    res.json(getMetricHistory(metric, hours, signedIn ? {} : { maxPoints: PUBLIC_HISTORY_MAX_POINTS }));
  } catch (err) {
    logger.error('Error in /api/metrics/history:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/metrics/names', async (req, res) => {
  try {
    const rows = getDb().prepare('SELECT metric FROM latest_metrics ORDER BY metric').all();
    const names = rows.map(r => r.metric);
    res.json(publicMetrics.seesAll(req) ? names : names.filter(n => publicMetrics.allowedNames().has(n)));
  } catch (err) {
    logger.error('Error in /api/metrics/names:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/network-config', (req, res) => {
  const localURL = getConfig('network_local_url') || '';
  const remoteURL = getConfig('network_remote_url') || '';
  res.json({ localURL, remoteURL });
});

module.exports = { router, buildDashboardState, sharedDashboardState, computeGridCost, computeGeneratorCost };
