'use strict';
/**
 * Reading stored history back out, for charts, totals, reports and the recap.
 *
 * Readings are kept in two forms (see retentionJob.js):
 *   - raw, every poll, for the last 30 days (`metrics`, `history`);
 *   - 5-minute summaries (average, min, max, count, last) for everything older (`metrics_5m`,
 *     `history_5m`).
 * These functions read both and join them seamlessly, so callers never need to know where the
 * line between them falls.
 *
 * `metrics` holds any named reading; `history` holds the fixed "roles" (solar, consumption,
 * battery, grid...) each poll, which the charts and daily totals use.
 */
const { localDateString } = require('./localTime');

const BUCKET_SECONDS = 300;                       // one summary per 5 minutes
const RETENTION_SECONDS = 30 * 24 * 60 * 60;      // raw readings are kept this long
const INSTANT_FIELDS = new Set(['consumption', 'solar', 'battery_charge', 'battery_discharge', 'grid_import', 'grid_export', 'battery_soc', 'generator']);
const DAILY_FIELDS = new Set(['daily_consumption', 'daily_solar', 'daily_battery_charge', 'daily_battery_discharge', 'daily_grid_import', 'daily_grid_export', 'daily_generator']);
// Readings older than this have been folded into summaries.
const cutoffNow = () => Math.floor(Date.now() / 1000) - RETENTION_SECONDS;
const toOperator = inclusive => inclusive ? '<=' : '<';

/**
 * One metric's readings over [from, to): [{ timestamp, value, count }], oldest first. A summary row
 * stands for its 5 minutes (count = how many readings it summarises); raw rows have count 1.
 */
function readMetricSeries(db, { metric, from, to, toInclusive = false }) {
  const cutoff = cutoffNow();
  const op = toOperator(toInclusive);
  const aggregates = db.prepare(`SELECT bucket_start AS timestamp, value_avg AS value, value_count AS count
    FROM metrics_5m WHERE metric = ? AND bucket_start > ? AND bucket_start ${op} ?`).all(metric, from - BUCKET_SECONDS, Math.min(to, cutoff));
  const rolledBuckets = new Set(aggregates.map(row => row.timestamp));
  const raw = db.prepare(`SELECT timestamp, value, 1 AS count FROM metrics WHERE metric = ?
    AND timestamp >= ? AND timestamp ${op} ?`).all(metric, Math.max(from, cutoff), to)
    .filter(row => !rolledBuckets.has(Math.floor(row.timestamp / BUCKET_SECONDS) * BUCKET_SECONDS));
  return [...aggregates, ...raw].sort((a, b) => a.timestamp - b.timestamp || (a.count === 1 ? -1 : 1));
}

/**
 * The role history over [from, to) for the fields asked for: [{ timestamp, <field>, <field>_count }].
 * Power fields come back as averages per 5 minutes in the older part; daily counters as their last value.
 */
function readHistorySeries(db, { from, to, toInclusive = false, fields }) {
  const requested = [...new Set(fields || [])];
  for (const field of requested) {
    if (!INSTANT_FIELDS.has(field) && !DAILY_FIELDS.has(field)) throw new Error(`Unsupported history field: ${field}`);
  }
  const cutoff = cutoffNow();
  const op = toOperator(toInclusive);
  const rows = new Map();
  const instantaneous = requested.filter(field => INSTANT_FIELDS.has(field));
  const daily = requested.filter(field => DAILY_FIELDS.has(field));
  if (requested.length) {
    const rawCols = ['timestamp', ...requested].join(', ');
    const raw = db.prepare(`SELECT ${rawCols} FROM history WHERE timestamp >= ? AND timestamp ${op} ?`).all(Math.max(from, cutoff), to);
    for (const row of raw) {
      const output = { timestamp: row.timestamp };
      for (const field of requested) { output[field] = row[field]; if (INSTANT_FIELDS.has(field)) output[`${field}_count`] = 1; }
      rows.set(row.timestamp, { output, aggregate: false });
    }
    const aggCols = ['bucket_start AS timestamp', ...instantaneous.flatMap(field => [`${field}_avg AS ${field}`, `${field}_count AS ${field}_count`]), ...daily.map(field => `${field}_last AS ${field}`)].join(', ');
    const aggregates = db.prepare(`SELECT ${aggCols} FROM history_5m WHERE bucket_start > ? AND bucket_start ${op} ?`).all(from - BUCKET_SECONDS, Math.min(to, cutoff));
    for (const row of aggregates) {
      const output = { timestamp: row.timestamp };
      for (const field of requested) { output[field] = row[field]; if (INSTANT_FIELDS.has(field)) output[`${field}_count`] = row[`${field}_count`]; }
      rows.set(row.timestamp, { output, aggregate: true });
    }
    const rolled = new Set(aggregates.map(row => row.timestamp));
    for (const [timestamp, item] of rows) {
      if (!item.aggregate && rolled.has(Math.floor(timestamp / BUCKET_SECONDS) * BUCKET_SECONDS)) rows.delete(timestamp);
    }
  }
  return [...rows.values()].map(item => item.output).sort((a, b) => a.timestamp - b.timestamp);
}

// Every time zone in use is a whole number of 15 minutes from UTC (and DST
// moves by 30 or 60 minutes), so a 15-minute bucket never straddles a local
// midnight. Grouping by bucket in SQL is cheap integer arithmetic; SQLite's
// 'localtime' per row (the old way) took seconds over a month of readings.
const DAY_PART_SECONDS = 900;
// How long into a day a counter may still show the previous day's total.
const CARRY_OVER_SECONDS = 2 * 3600;

// All-time reads (no from/to) with `cached: true` keep the finished days for a
// while and only re-read today: the dashboard asks for all-time totals on every
// load, and past days don't change. Refreshed every few minutes and when the
// local day changes, so an import or late rollup still shows up.
const ALL_TIME_CACHE_MS = 10 * 60 * 1000;
const allTimeCache = new WeakMap();   // db -> Map(fields key -> { today, at, past })

/**
 * Each local day's totals from the daily counters (daily_solar, daily_consumption, ...):
 * [{ day: 'YYYY-MM-DD', <field>: kWh | null }]. A day's total is the highest value its counter
 * reached, except for the first two hours, when the counter may still show yesterday's total.
 */
function readDailySnapshots(db, { from, to, toInclusive = false, fields, cached = false }) {
  if (cached && (from === undefined || from === null) && (to === undefined || to === null)) return readAllTimeCached(db, fields);
  const requested = [...new Set(fields || [])];
  for (const field of requested) if (!DAILY_FIELDS.has(field)) throw new Error(`Unsupported daily field: ${field}`);
  if (!requested.length) return [];
  const op = toOperator(toInclusive);
  const hasFrom = from !== undefined && from !== null, hasTo = to !== undefined && to !== null;
  const rawWhere = [hasFrom ? 'timestamp >= @from' : '', hasTo ? `timestamp ${op} @to` : ''].filter(Boolean).join(' AND ') || '1=1';
  const aggWhere = [hasFrom ? 'bucket_start > @fromBucket' : '', hasTo ? `bucket_start ${op} @to` : ''].filter(Boolean).join(' AND ') || '1=1';
  const params = {};
  // One day earlier than asked: the first day's carry-over check needs the
  // previous day's final values. That day is left out of the result.
  const firstDay = hasFrom ? localDateString(new Date(Number(from) * 1000)) : null;
  if (hasFrom) { params.from = Number(from) - 86400; params.fromBucket = params.from - BUCKET_SECONDS; }
  if (hasTo) params.to = Number(to);
  const parts = db.prepare(`SELECT part, ${requested.map(field => `MAX(${field}) AS ${field}`).join(', ')} FROM (
    SELECT timestamp / ${DAY_PART_SECONDS} AS part, ${requested.join(', ')} FROM history WHERE ${rawWhere}
    UNION ALL
    SELECT bucket_start / ${DAY_PART_SECONDS} AS part, ${requested.map(field => `${field}_last AS ${field}`).join(', ')} FROM history_5m WHERE ${aggWhere}
  ) GROUP BY part ORDER BY part ASC`).all(params);
  const days = new Map();
  // A day's counters start out carrying the previous day's final totals until
  // the source resets them (its own clock decides when) or, if it is offline,
  // until it next reports. Taken as the day's maximum, that carry-over made
  // "today" repeat yesterday's totals. Early in a day, a value at or above
  // the previous day's final value is that carry-over, not today's energy.
  let prevDay = null, prevFinal = {}, last = {};
  for (const row of parts) {
    const partStart = row.part * DAY_PART_SECONDS;
    const date = new Date(partStart * 1000);
    const day = localDateString(date);
    let out = days.get(day);
    if (!out) {
      const yesterday = localDateString(new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1, 12));
      prevFinal = prevDay === yesterday ? last : {};
      prevDay = day;
      last = {};
      out = { day }; for (const field of requested) out[field] = null; days.set(day, out);
    }
    const sinceMidnight = partStart - Math.floor(new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / 1000);
    const lookbackOnly = hasFrom && partStart + DAY_PART_SECONDS <= Number(from);
    for (const field of requested) {
      const v = row[field];
      if (v === null || v === undefined) continue;
      last[field] = v;
      if (lookbackOnly) continue;
      if (sinceMidnight < CARRY_OVER_SECONDS && prevFinal[field] > 0 && v >= prevFinal[field]) continue;
      if (out[field] === null || v > out[field]) out[field] = v;
    }
  }
  return [...days.values()].filter(d => firstDay === null || d.day >= firstDay);
}

/** Forget cached finished days (after writing into past days directly). */
let cacheGeneration = 0;
function clearDailySnapshotCache(db) { if (db) allTimeCache.delete(db); cacheGeneration++; }
/** Bumped by clearDailySnapshotCache, so other caches of past days follow it. */
function dailyCacheGeneration() { return cacheGeneration; }

/** All-time daily totals: finished days come from a cache, only today is read again. */
function readAllTimeCached(db, fields) {
  const key = [...new Set(fields || [])].sort().join(',');
  const now = new Date();
  const today = localDateString(now);
  const todayStart = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000);
  let byFields = allTimeCache.get(db);
  if (!byFields) { byFields = new Map(); allTimeCache.set(db, byFields); }
  let entry = byFields.get(key);
  if (!entry || entry.today !== today || Date.now() - entry.at > ALL_TIME_CACHE_MS) {
    const all = readDailySnapshots(db, { fields });
    entry = { today, at: Date.now(), past: all.filter(row => row.day < today) };
    byFields.set(key, entry);
  }
  const current = readDailySnapshots(db, { from: todayStart, fields }).filter(row => row.day >= today);
  return entry.past.concat(current);
}

// The power figures the power chart can ask for, and the history column each comes from.
const POWER_STATS_FIELDS = Object.freeze({
  pv_power: 'solar', grid_power: 'grid_import', load_power: 'consumption',
  battery_charge_power: 'battery_charge', battery_discharge_power: 'battery_discharge',
  battery_power: 'battery_power', grid_export_power: 'grid_export',
  generator_power: 'generator'
});

const STATS = ['mean', 'min', 'max', 'last'];

/** The 5-minute summary columns to read for a power field (battery power has its own net columns). */
function rollupColumns(field) {
  if (field === 'battery_power') {
    return ['sum', 'avg', 'min', 'max', 'count', 'last_value', 'last_timestamp'].map(c => `battery_power_${c} AS battery_power_${c}`);
  }
  const column = POWER_STATS_FIELDS[field];
  return ['avg', 'min', 'max', 'count', 'last_value', 'last_timestamp'].map(c => `${column}_${c} AS ${field}_${c}`);
}

/** A fresh running total for one field. */
function newPowerState() {
  return { sum: 0, sumOverflow: false, count: 0, min: Infinity, max: -Infinity, last: null, lastUnknownAt: null, unavailable: new Set(), warnings: [] };
}

/** Adds to the running sum, noting (rather than storing) a sum too big to be a number. */
function addToSum(state, amount) {
  const next = state.sum + amount;
  if (!Number.isFinite(amount) || !Number.isFinite(next)) state.sumOverflow = true;
  else if (!state.sumOverflow) state.sum = next;
}

/** Whether the latest reading can't be known: a summary without it is newer than the one we have. */
function lastIsUnknown(state) {
  return state.lastUnknownAt !== null && (!state.last || state.lastUnknownAt > state.last.timestamp);
}

/** Adds one raw reading. */
function addRawReading(state, timestamp, value) {
  addToSum(state, value);
  state.count++;
  state.min = Math.min(state.min, value);
  state.max = Math.max(state.max, value);
  if (!state.last || timestamp > state.last.timestamp) state.last = { timestamp, value };
}

/** Adds one 5-minute summary row. A summary only partly inside the range can't be used for any figure. */
function addRollup(state, field, row, from, to) {
  const complete = row.bucket_start >= from && row.bucket_start + BUCKET_SECONDS <= to;
  if (!complete) {
    for (const stat of STATS) state.unavailable.add(stat);
    state.warnings.push({ code: 'partial_edge_bucket', stats: [...STATS] });
    return;
  }
  const count = row[`${field}_count`], avg = row[`${field}_avg`];
  const min = row[`${field}_min`], max = row[`${field}_max`];
  if (Number.isSafeInteger(count) && count > 0 && Number.isFinite(avg) && Number.isFinite(min) && Number.isFinite(max)) {
    // Battery power has an exact sum; for the rest, average × count is the sum.
    const exactSum = field === 'battery_power' && Number.isFinite(row.battery_power_sum) ? row.battery_power_sum : avg * count;
    addToSum(state, exactSum);
    state.count += count;
    state.min = Math.min(state.min, min);
    state.max = Math.max(state.max, max);
  } else if (field === 'battery_power') {
    // Summaries from before the net battery columns existed can't give a net power figure.
    for (const stat of ['mean', 'min', 'max']) state.unavailable.add(stat);
    state.warnings.push({ code: 'legacy_rollup_lacks_net_aggregates', stats: ['mean', 'min', 'max'] });
  }
  const ts = row[`${field}_last_timestamp`], value = row[`${field}_last_value`];
  if (Number.isSafeInteger(ts) && Number.isFinite(value) && ts >= from && ts < to) {
    if (!state.last || ts > state.last.timestamp) state.last = { timestamp: ts, value };
  } else {
    // An older summary doesn't record its last reading: the latest value may be hidden in it.
    state.lastUnknownAt = Math.max(state.lastUnknownAt ?? -Infinity, row.bucket_start + BUCKET_SECONDS - 1);
  }
}

/** Turns a field's running totals into its reply: the figures, how sure they are, and why not. */
function finishPowerStat(state) {
  const warnings = [...state.warnings];
  if (state.sumOverflow) warnings.push({ code: 'numeric_overflow', stats: ['mean'] });
  if (lastIsUnknown(state)) warnings.push({ code: 'legacy_rollup_lacks_last', stats: ['last'] });

  const isUnavailable = stat => state.unavailable.has(stat) || (stat === 'last' && lastIsUnknown(state));
  const availableStats = STATS.filter(stat => !isUnavailable(stat) && (stat === 'last' ? Boolean(state.last) : state.count > 0));
  // Older readings stored a missing value as 0, so a figure may include zeros that were really gaps.
  const legacyStats = availableStats.filter(stat => !state.unavailable.has(stat));
  if (state.count > 0 && legacyStats.length) warnings.push({ code: 'legacy_missing_zero_possible', stats: legacyStats });

  const valueFor = stat => {
    if (isUnavailable(stat) || (stat === 'mean' && state.sumOverflow)) return null;
    if (stat === 'mean') return state.count ? state.sum / state.count : null;
    if (stat === 'min') return state.count ? state.min : null;
    if (stat === 'max') return state.count ? state.max : null;
    return state.last;
  };
  const values = { mean: valueFor('mean'), min: valueFor('min'), max: valueFor('max'), last: valueFor('last') };
  const anyValue = Object.values(values).some(v => v !== null);
  const someMissing = Object.values(values).some(v => v === null) || state.sumOverflow;
  const status = !anyValue ? (state.count ? 'unavailable' : 'no_data') : someMissing ? 'partial' : 'ok';

  const fidelity = {};
  for (const stat of STATS) fidelity[stat] = values[stat] === null ? 'unavailable' : 'stored_observations';
  if (!state.count) warnings.push({ code: 'no_valid_observations', stats: [...STATS] });
  fidelity.warnings = warnings;

  return {
    status, unit: 'W',
    sum: state.count && !state.sumOverflow ? state.sum : null,
    count: state.count,
    ...values,
    fidelity,
  };
}

/**
 * Mean, min, max and latest of power readings over [from, to), for the power chart's figures.
 * Recent days come from the raw readings, older ones from the 5-minute summaries. Each figure
 * says whether it could be worked out exactly, and if not, why (the `fidelity` warnings).
 */
function readPowerStats(db, { from, to, fields }) {
  const requested = [...new Set(fields)];
  const supported = requested.filter(field => Object.hasOwn(POWER_STATS_FIELDS, field));
  const cutoff = cutoffNow();

  // Summaries for the part of the range older than the raw readings kept.
  let rollups = [];
  if (supported.length && from < cutoff) {
    const columns = supported.flatMap(rollupColumns).join(', ');
    rollups = db.prepare(`SELECT bucket_start, ${columns} FROM history_5m WHERE bucket_start < ? AND bucket_start > ?`)
      .all(Math.min(to, cutoff), from - BUCKET_SECONDS);
  }
  const rolledBuckets = new Set(rollups.map(row => row.bucket_start));

  // Raw readings for the recent part. Battery power is worked out from charge and discharge.
  const rawColumns = [...new Set(supported.flatMap(field => field === 'battery_power' ? ['battery_charge', 'battery_discharge'] : [POWER_STATS_FIELDS[field]]))];
  const raw = supported.length && to > cutoff
    ? db.prepare(`SELECT timestamp, ${rawColumns.join(', ')} FROM history WHERE timestamp >= ? AND timestamp < ?`).all(Math.max(from, cutoff), to)
    : [];

  const stats = Object.fromEntries(requested.map(field => [field, newPowerState()]));
  for (const field of supported) {
    const column = POWER_STATS_FIELDS[field];
    for (const row of raw) {
      if (rolledBuckets.has(Math.floor(row.timestamp / BUCKET_SECONDS) * BUCKET_SECONDS)) continue;   // the summary has it
      const value = field === 'battery_power'
        ? (Number.isFinite(row.battery_charge) && Number.isFinite(row.battery_discharge) ? row.battery_charge - row.battery_discharge : null)
        : row[column];
      if (Number.isSafeInteger(row.timestamp) && row.timestamp >= from && row.timestamp < to && Number.isFinite(value)) {
        addRawReading(stats[field], row.timestamp, value);
      }
    }
  }
  for (const row of rollups) {
    if (!Number.isSafeInteger(row.bucket_start)) continue;
    for (const field of supported) addRollup(stats[field], field, row, from, to);
  }

  const fieldsOut = Object.create(null);
  for (const field of requested) {
    fieldsOut[field] = supported.includes(field)
      ? finishPowerStat(stats[field])
      : emptyPowerStat('unsupported', [{ code: 'unsupported_series', stats: [...STATS] }]);
  }
  return { schemaVersion: 1, range: { from, to, boundary: '[from,to)' }, fields: fieldsOut };
}

function emptyPowerStat(status, warnings) {
  return { status, unit: 'W', sum: null, count: 0, mean: null, min: null, max: null, last: null, fidelity: { mean: 'unavailable', min: 'unavailable', max: 'unavailable', last: 'unavailable', warnings } };
}

module.exports = { readMetricSeries, readHistorySeries, readDailySnapshots, readPowerStats, clearDailySnapshotCache, dailyCacheGeneration, BUCKET_SECONDS, RETENTION_SECONDS };
