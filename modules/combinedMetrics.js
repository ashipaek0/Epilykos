'use strict';
/**
 * Combined metrics: new metrics computed from existing ones, from any source.
 *
 * Each definition (config `combined_metrics`, edited in Settings > Metrics):
 *   { id, name, unit, enabled, fn, inputs: [metric names], ... }
 *
 * fn:
 *   sum, mean, min, max      over the inputs (e.g. four MPPT powers -> PV total)
 *   difference               first input minus the others
 *   product                  inputs multiplied (e.g. voltage x current -> power)
 *   weighted_mean            inputs weighted by `weights` (e.g. SoC by capacity)
 *   scale                    first input x `factor` + `offset`
 *   energy_today             kWh today from power, integrated over time, reset
 *                            at local midnight (inputs summed first; `input_unit`
 *                            'W' or 'kW')
 *   energy_total             lifetime kWh from power (never resets; `start`
 *                            sets the starting value)
 *   counter_today            today's increase of a lifetime counter
 *   threshold                1 (On) or 0 (Off) from one input: On when it is at or above
 *                            `on_at` (`when: 'above'`, the default) or at or below it
 *                            (`when: 'below'`). `off_at` makes a gap so a reading that
 *                            hovers near the limit does not flip back and forth: Off only
 *                            when it falls below `off_at` (or rises above it, for 'below');
 *                            in between it keeps the last state. Without `off_at` it
 *                            is a plain comparison with `on_at`.
 *   average_per_day          the average of a metric's daily figure over every day on record (or the last N
 *                            days): the day's total, energy worked out from power, the day's average or the
 *                            day's highest (modules/dailyAverages.js). Worked out from the stored history, so
 *                            it needs no start-up time; refreshed once a day (every 10 minutes with `include_today`)
 *   peak_today               the highest value so far today (inputs summed first, e.g. all PV
 *                            strings -> the day's peak solar power), starting again at local
 *                            midnight; the last value of a day is that day's peak
 *
 * An input counts only while it is fresh (updated within `stale_seconds`,
 * default 300). With `missing: 'skip'` (default) nothing is written while any
 * input is stale or missing, so a sum never quietly drops an inverter; with
 * 'zero' a missing input counts as 0. Energy pauses across gaps longer than
 * 10 minutes rather than guessing what happened.
 *
 * Runs every poll cycle, before the history table is filled, so a role mapped
 * to a combined metric gets this cycle's value. Definitions may use other
 * combined metrics; they run in dependency order and cycles are refused.
 *
 * @module combinedMetrics
 */

const { getDb, getConfig, setConfig, queueMetricValue, flushMetrics } = require('./database');
const { logger } = require('./logger');
const { localDateString } = require('./localTime');
const { averagePerDay, MODES: DAILY_MODES, MAX_DAYS: AVERAGE_MAX_DAYS } = require('./dailyAverages');

const CONFIG_KEY = 'combined_metrics';
const STATE_KEY = 'combined_metrics_state';
const FNS = ['sum', 'mean', 'min', 'max', 'difference', 'product', 'weighted_mean', 'scale', 'energy_today', 'energy_total', 'counter_today', 'peak_today', 'threshold', 'average_per_day'];
const ENERGY_FNS = new Set(['energy_today', 'energy_total']);
const MAX_GAP_SECONDS = 600;
const MAX_INPUTS = 64;   // e.g. 6 inverters x 4 MPPTs fits with room to spare
const NAME_RE = /^[A-Za-z0-9_.:\- ()%]+$/;

function loadDefinitions() {
  try { const v = JSON.parse(getConfig(CONFIG_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; }
}
function loadState() {
  try { const v = JSON.parse(getConfig(STATE_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
}

/** Seconds after which an input counts as late (default 300). */
function staleSecondsOf(def) { return Number(def && def.stale_seconds) >= 10 ? Number(def.stale_seconds) : 300; }

/**
 * Every metric in a sum's tree (its inputs, and inputs of sums inside it),
 * each once, down to MAX_DEPTH. `sums`: Map name -> sum definition.
 */
function sumTreeMetrics(sums, name) {
  const out = [];
  const walk = (n, depth) => {
    for (const m of sums.get(n).inputs.map(x => String(x).trim())) {
      if (out.includes(m)) continue;
      out.push(m);
      if (sums.has(m) && depth < MAX_DEPTH) walk(m, depth + 1);
    }
  };
  walk(name, 1);
  return out;
}

const isNum = v => v !== null && v !== '' && v !== undefined && Number.isFinite(Number(v));

/** Problems with a threshold's limits, as plain sentences. */
function validateThreshold(def) {
  const errors = [];
  if (def.when != null && !['above', 'below'].includes(def.when)) errors.push('Turn On when the input is above or below the limit.');
  if (!isNum(def.on_at)) { errors.push('Give the value it turns On at.'); return errors; }
  if (def.off_at != null && def.off_at !== '') {
    if (!isNum(def.off_at)) errors.push('The value it turns Off at must be a number.');
    else if (def.when === 'below' ? Number(def.off_at) < Number(def.on_at) : Number(def.off_at) > Number(def.on_at)) {
      errors.push(def.when === 'below' ? 'The Off value must be the same as the On value or higher.' : 'The Off value must be the same as the On value or lower.');
    }
  }
  return errors;
}

/** Problems with an average per day's settings, as plain sentences. */
function validateAverage(def) {
  const errors = [];
  if (def.daily != null && !DAILY_MODES.includes(def.daily)) errors.push('Pick what each day\u2019s figure is.');
  if (def.days != null && def.days !== '' && !(Number.isInteger(Number(def.days)) && Number(def.days) >= 1 && Number(def.days) <= AVERAGE_MAX_DAYS)) errors.push(`Days: a whole number from 1 to ${AVERAGE_MAX_DAYS}, or empty for every day on record.`);
  if (def.include_today != null && typeof def.include_today !== 'boolean') errors.push('Include today: yes or no.');
  return errors;
}

/** Problems with one definition, as plain sentences ([] when fine). */
function validateDefinition(def, others = []) {
  const errors = [];
  if (!def || typeof def !== 'object') return ['Definition must be an object.'];
  const name = String(def.name || '').trim();
  if (!name) errors.push('Give the combined metric a name.');
  else if (!NAME_RE.test(name) || name.length > 64) errors.push('Name: up to 64 letters, numbers, spaces and _ . : - ( ) %.');
  if (others.some(o => o && o.id !== def.id && String(o.name || '').trim().toLowerCase() === name.toLowerCase())) errors.push(`Another combined metric is already called "${name}".`);
  if (!FNS.includes(def.fn)) errors.push('Pick what to compute.');
  const inputs = Array.isArray(def.inputs) ? def.inputs.map(s => String(s || '').trim()).filter(Boolean) : [];
  const single = ['scale', 'counter_today', 'threshold', 'average_per_day'].includes(def.fn);
  if (!inputs.length) errors.push('Pick at least one input metric.');
  if (inputs.length > MAX_INPUTS) errors.push(`Up to ${MAX_INPUTS} inputs (this has ${inputs.length}). Split them into groups, then add the groups together.`);
  if (new Set(inputs).size !== inputs.length) errors.push('Each input can only be used once.');
  if (single && inputs.length > 1) errors.push('This calculation takes one input.');
  if (['difference'].includes(def.fn) && inputs.length < 2) errors.push('A difference needs two or more inputs.');
  if (inputs.includes(name)) errors.push('A combined metric cannot use itself as an input.');
  if (def.fn === 'weighted_mean') {
    const w = Array.isArray(def.weights) ? def.weights : [];
    if (w.length !== inputs.length || !w.every(x => Number.isFinite(Number(x)) && Number(x) >= 0) || !w.some(x => Number(x) > 0)) errors.push('Give each input a weight of 0 or more (at least one above 0).');
  }
  if (def.fn === 'threshold') errors.push(...validateThreshold(def));
  if (def.fn === 'average_per_day') errors.push(...validateAverage(def));
  if (def.fn === 'scale' && (!Number.isFinite(Number(def.factor ?? 1)) || !Number.isFinite(Number(def.offset ?? 0)))) errors.push('Factor and offset must be numbers.');
  if ((ENERGY_FNS.has(def.fn) || def.fn === 'average_per_day') && def.input_unit && !['W', 'kW'].includes(def.input_unit)) errors.push('Input unit must be W or kW.');
  if (def.stale_seconds != null && def.stale_seconds !== '' && !(Number(def.stale_seconds) >= 10 && Number(def.stale_seconds) <= 86400)) errors.push('Stale after: 10 seconds to 1 day.');
  if (def.missing && !['skip', 'zero'].includes(def.missing)) errors.push('Missing inputs: skip or count as zero.');
  return errors;
}

/** Definitions in an order where each runs after the combined metrics it uses; cycles are dropped. */
function orderDefinitions(defs) {
  const byName = new Map(defs.map(d => [String(d.name).trim(), d]));
  const out = [], state = new Map(), cyclic = new Set();
  const visit = (d, stack) => {
    const key = String(d.name).trim();
    if (state.get(key) === 'done') return true;
    if (state.get(key) === 'busy') { stack.forEach(n => cyclic.add(n)); return false; }
    state.set(key, 'busy');
    let ok = true;
    for (const input of d.inputs || []) { const dep = byName.get(String(input).trim()); if (dep && !visit(dep, [...stack, key])) ok = false; }
    state.set(key, 'done');
    if (ok && !cyclic.has(key)) out.push(d);
    return ok;
  };
  defs.forEach(d => visit(d, []));
  return { ordered: out.filter(d => !cyclic.has(String(d.name).trim())), cyclic: [...cyclic] };
}

const AVERAGE_RETRY_S = 600;   // an average that includes today, or that found nothing yet, is looked at again after this long

/**
 * Average per day (modules/dailyAverages.js): worked out from the stored history, not from the latest
 * reading, so a late or offline input does not matter. The result is kept in the state and reused until
 * the day changes (or the settings do); nothing is returned as `state` while it is reused.
 */
function evaluateAverage(def, prev, now) {
  const input = String((def.inputs || [])[0] || '').trim();
  const sig = [input, def.daily || 'total', Number(def.days) || 0, def.include_today === true ? 1 : 0, def.input_unit === 'kW' ? 'kW' : 'W'].join('|');
  const today = localDateString(new Date(now * 1000));
  if (prev && prev.sig === sig && prev.day === today) {
    if (Number.isFinite(prev.value) && (def.include_today !== true || now - prev.at < AVERAGE_RETRY_S)) return { value: prev.value, note: prev.note };
    if (prev.skip && now - prev.at < AVERAGE_RETRY_S) return { skip: prev.skip };
  }
  let r;
  try { r = averagePerDay(getDb(), def, new Date(now * 1000)); } catch (err) {
    logger.warn(`[combined] average per day of ${input}: ${err.message}`);
    return { skip: 'could not read the history' };
  }
  if (r.skip) return { skip: r.skip, state: { sig, day: today, at: now, skip: r.skip } };
  const note = `over ${r.days} day${r.days === 1 ? '' : 's'} (${r.from}${r.from === r.to ? '' : ' to ' + r.to})`;
  return { value: r.value, note, state: { sig, day: today, at: now, value: r.value, note } };
}

/**
 * Compute one definition. `read(name)` returns { value, timestamp } or null.
 * Returns { value } to write, or { skip: reason }.
 */
function evaluate(def, read, prevState, now) {
  if (def.fn === 'average_per_day') return evaluateAverage(def, prevState, now);
  const stale = staleSecondsOf(def);
  const zeroMissing = def.missing === 'zero';
  const inputs = (def.inputs || []).map(s => String(s).trim()).filter(Boolean);
  const vals = [];
  for (const name of inputs) {
    const r = read(name);
    const fresh = r && Number.isFinite(r.value) && now - r.timestamp <= stale;
    if (fresh) vals.push(r.value);
    else if (zeroMissing) vals.push(0);
    else return { skip: `${name} is ${r ? 'stale' : 'missing'}` };
  }
  const sum = vals.reduce((a, b) => a + b, 0);
  switch (def.fn) {
    case 'sum': return { value: sum };
    case 'mean': return { value: sum / vals.length };
    case 'min': return { value: Math.min(...vals) };
    case 'max': return { value: Math.max(...vals) };
    case 'difference': return { value: vals[0] - vals.slice(1).reduce((a, b) => a + b, 0) };
    case 'product': return { value: vals.reduce((a, b) => a * b, 1) };
    case 'weighted_mean': {
      const w = (def.weights || []).map(Number), total = w.reduce((a, b) => a + b, 0);
      return { value: vals.reduce((a, v, i) => a + v * w[i], 0) / total };
    }
    case 'scale': return { value: vals[0] * Number(def.factor ?? 1) + Number(def.offset ?? 0) };
    case 'energy_today':
    case 'energy_total': {
      const kw = def.input_unit === 'kW' ? sum : sum / 1000;
      const today = localDateString(new Date(now * 1000));
      const s = { ...(prevState || {}) };
      if (def.fn === 'energy_today' && s.day !== today) { s.day = today; s.kwh = 0; }
      if (def.fn === 'energy_total' && s.kwh == null) s.kwh = Number(def.start) || 0;
      if (s.kwh == null) s.kwh = 0;
      // Trapezoid between this reading and the last; gaps and resets add nothing.
      if (Number.isFinite(s.lastTs) && Number.isFinite(s.lastKw) && now > s.lastTs && now - s.lastTs <= MAX_GAP_SECONDS) {
        s.kwh += Math.max(0, (s.lastKw + kw) / 2) * (now - s.lastTs) / 3600;
      }
      s.lastTs = now; s.lastKw = kw;
      return { value: Math.round(s.kwh * 10000) / 10000, state: s };
    }
    case 'counter_today': {
      const today = localDateString(new Date(now * 1000));
      const s = { ...(prevState || {}) };
      if (s.day !== today || !Number.isFinite(s.base)) {
        // A new day (or the first reading): today counts from here.
        s.day = today;
        s.base = vals[0];
        s.carried = 0;
      } else if (vals[0] < s.last) {
        // The counter went down (reset or replaced): keep what today already counted.
        s.carried = (s.carried || 0) + (s.last - s.base);
        s.base = vals[0];
      }
      s.last = vals[0];
      return { value: Math.max(0, (s.carried || 0) + vals[0] - s.base), state: s };
    }
    case 'threshold': {
      const below = def.when === 'below';
      const on = Number(def.on_at);
      const off = def.off_at == null || def.off_at === '' ? on : Number(def.off_at);
      const v = vals[0];
      // On at the On limit; Off past the Off limit; in the gap, whatever it was.
      const turnsOn = below ? v <= on : v >= on;
      const turnsOff = below ? v > off : v < off;
      const was = prevState && (prevState.on === 1 || prevState.on === 0) ? prevState.on : null;
      const next = turnsOn ? 1 : turnsOff ? 0 : (was === null ? 0 : was);
      return { value: next, state: { on: next } };
    }
    case 'peak_today': {
      const today = localDateString(new Date(now * 1000));
      const s = { ...(prevState || {}) };
      if (s.day !== today || !Number.isFinite(s.peak)) { s.day = today; s.peak = sum; }
      else if (sum > s.peak) s.peak = sum;
      return { value: s.peak, state: s };
    }
    default: return { skip: 'unknown calculation' };
  }
}

/** One poll cycle: compute every enabled definition and queue its value. */
function runCombinedMetrics(now = Math.floor(Date.now() / 1000)) {
  const defs = loadDefinitions().filter(d => d && d.enabled !== false && validateDefinition(d).length === 0);
  if (!defs.length) return { written: 0 };
  flushMetrics();
  const db = getDb();
  const stmt = db.prepare('SELECT value, timestamp FROM latest_metrics WHERE metric = ?');
  const computed = new Map();   // results from this cycle, for chained definitions
  const read = name => {
    if (computed.has(name)) return { value: computed.get(name), timestamp: now };
    const row = stmt.get(name);
    if (!row || row.value == null) return null;
    const ts = Number(row.timestamp) > 1e12 ? Math.floor(Number(row.timestamp) / 1000) : Number(row.timestamp);
    return { value: Number(row.value), timestamp: ts };
  };
  const { ordered, cyclic } = orderDefinitions(defs);
  if (cyclic.length) logger.warn(`[combined] skipping metrics that depend on each other: ${cyclic.join(', ')}`);
  const state = loadState();
  let written = 0, stateChanged = false;
  const status = {};
  for (const def of ordered) {
    const key = def.id || def.name;
    const result = evaluate(def, read, state[key], now);
    if (result.state) { state[key] = result.state; stateChanged = true; }
    if (result.skip) { status[key] = { ok: false, reason: result.skip, at: now }; continue; }
    if (!Number.isFinite(result.value)) { status[key] = { ok: false, reason: 'not a number', at: now }; continue; }
    if (def.fn === 'energy_today') {
      // Each input's own share of today's energy, for cards that show the parts.
      const parts = partEnergy(def, read, state[`${key}#parts`], now, defs);
      if (parts) {
        state[`${key}#parts`] = parts;
        stateChanged = true;
      }
    }
    computed.set(String(def.name).trim(), result.value);
    queueMetricValue(String(def.name).trim(), result.value, now);
    status[key] = { ok: true, value: result.value, at: now, ...(result.note ? { note: result.note } : {}) };
    written++;
  }
  if (stateChanged) setConfig(STATE_KEY, JSON.stringify(state));
  try { recordPartDays(defs, state, computed, read, now); } catch (err) { logger.warn('[combined] could not record daily parts:', err.message); }
  lastStatus = status;
  return { written, cyclic };
}

// ── Breakdowns: the parts behind a combined total, for cards that show them ──
const SPLITTABLE = new Set(['sum', 'mean', 'weighted_mean']);
const MAX_DEPTH = 4;

function parseList(key) { try { const v = JSON.parse(getConfig(key) || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; } }

/**
 * Which source writes a metric: from each source's own mappings first, then by
 * its metric prefix. Returns (metric) => { name, prefix } or null.
 */
function sourceLookup() {
  const owners = new Map(), prefixes = [];
  for (const key of ['dongle_config', 'modbus_devices', 'rs232_devices']) {
    for (const d of parseList(key)) {
      if (!d || !d.name) continue;
      const src = { name: String(d.name).trim(), prefix: String(d.prefix || '').trim() };
      for (const m of Object.keys(d.mappings && typeof d.mappings === 'object' ? d.mappings : {})) if (!owners.has(m)) owners.set(m, src);
      if (src.prefix) prefixes.push(src);
    }
  }
  for (const d of parseList('bms_devices')) {
    if (d && d.name) prefixes.push({ name: String(d.name).trim(), prefix: `bms_${d.name}_`.replace(/[^a-zA-Z0-9_]/g, '_') });
  }
  prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
  return m => owners.get(m) || prefixes.find(x => m.startsWith(x.prefix)) || null;
}

const NOISE_WORDS = new Set(['power', 'energy', 'today', 'total', 'daily', 'kwh', 'kw', 'w', 'wh', 'watts', 'value']);
const UPPER = /^(pv|mppt|ac|dc|l|bms|soc)\d*$/i;
function humanise(tokens) {
  return tokens.map((t, i) => (UPPER.test(t) ? t.toUpperCase() : i === 0 ? t.charAt(0).toUpperCase() + t.slice(1) : t)).join(' ');
}

/**
 * Short labels for sibling parts: the source name when they come from
 * different sources, plus whatever tells them apart within one source
 * (inv1_pv1_power, inv1_pv2_power -> "PV1", "PV2"; across two inverters
 * "Phocos 1 PV1" ...). Words every part shares ("power") are left out.
 */
function partLabels(metrics, sourceOf = () => null, custom = {}) {
  const split = metrics.map(m => {
    const p = sourceOf(m);
    const rest = p && p.prefix && m.startsWith(p.prefix) ? m.slice(p.prefix.length) : m;
    return { source: p ? p.name : '', tokens: rest.split(/[_\s.]+/).filter(Boolean) };
  });
  const common = split.length > 1 ? split[0].tokens.filter(t => split.every(s => s.tokens.includes(t))) : [];
  // Words that describe the quantity, not which part it is (inv1_pv vs inv2_pv_power).
  for (const sp of split) {
    const kept = sp.tokens.filter(t => !NOISE_WORDS.has(t.toLowerCase()));
    if (kept.length) sp.tokens = kept;
  }
  const manySources = new Set(split.map(s => s.source)).size > 1;
  return metrics.map((m, i) => {
    if (custom[m]) return String(custom[m]);
    const s = split[i];
    const rest = humanise(s.tokens.filter(t => !common.includes(t)));
    const label = [manySources || !rest ? s.source : '', rest].filter(Boolean).join(' ');
    return label || humanise(s.tokens) || m;
  });
}

/**
 * { metrics: { [combined name]: { fn, unit, parts: [{ metric, label, parts? }] } },
 *   roles: { [role]: combined name } } for enabled sums and averages. A part
 * that is itself a combined sum or average carries its own parts.
 */
function buildBreakdowns() {
  const defs = loadDefinitions().filter(d => d && d.enabled !== false && SPLITTABLE.has(d.fn) && validateDefinition(d).length === 0);
  if (!defs.length) return { metrics: {}, roles: {} };
  const byName = new Map(defs.map(d => [String(d.name).trim(), d]));
  const sourceOf = sourceLookup();
  const tree = (def, depth, seen) => {
    const inputs = def.inputs.map(s => String(s).trim()).filter(Boolean);
    const labels = partLabels(inputs, sourceOf, def.labels && typeof def.labels === 'object' ? def.labels : {});
    return inputs.map((metric, i) => {
      const part = { metric, label: labels[i] };
      const sub = byName.get(metric);
      if (sub && depth < MAX_DEPTH && !seen.has(metric)) part.parts = tree(sub, depth + 1, new Set([...seen, metric]));
      return part;
    });
  };
  const metrics = {};
  for (const d of defs) {
    const name = String(d.name).trim();
    metrics[name] = { fn: d.fn, unit: d.unit || '', parts: tree(d, 1, new Set([name])) };
  }
  // Energy today from a sum's power: the sum's parts, with today's kWh of each.
  const state = loadState(), today = localDateString(new Date());
  for (const d of loadDefinitions()) {
    if (!d || d.enabled === false || d.fn !== 'energy_today' || validateDefinition(d).length) continue;
    const input = String((d.inputs || [])[0] || '').trim(), sum = byName.get(input);
    if ((d.inputs || []).length !== 1 || !sum || sum.fn !== 'sum') continue;
    const kwh = state[`${d.id || d.name}#parts`] || {};
    const withValues = parts => parts.map(p => {
      const s = kwh[p.metric];
      const out = { ...p, value: s && s.day === today && Number.isFinite(s.kwh) ? Math.round(s.kwh * 1000) / 1000 : 0 };
      if (p.parts) out.parts = withValues(p.parts);
      return out;
    });
    metrics[String(d.name).trim()] = { fn: d.fn, unit: 'kWh', parts: withValues(metrics[input].parts) };
  }
  let roleMap = {}; try { roleMap = JSON.parse(getConfig('role_metrics') || '{}') || {}; } catch (_) { roleMap = {}; }
  const roles = {};
  for (const [role, name] of Object.entries(roleMap)) if (typeof name === 'string' && metrics[name.trim()]) roles[role] = name.trim();
  return { metrics, roles };
}

/**
 * Energy today from a total's power, per part of that total: when the input of
 * an energy_today metric is a combined sum, each metric in the sum (and in sums
 * inside it) is integrated the same way, so cards can show today's kWh per MPPT
 * or inverter. Kept in the state only; no metrics are written.
 * Returns the new { [metric]: state } or null when the input is not a sum.
 */
function partEnergy(def, read, prev, now, defs) {
  const inputs = (def.inputs || []).map(s => String(s).trim()).filter(Boolean);
  if (inputs.length !== 1) return null;
  const sums = new Map(defs.filter(d => d.fn === 'sum').map(d => [String(d.name).trim(), d]));
  if (!sums.has(inputs[0])) return null;
  const metrics = sumTreeMetrics(sums, inputs[0]);
  const out = {};
  for (const m of metrics) {
    const r = evaluate({ fn: 'energy_today', inputs: [m], input_unit: def.input_unit, stale_seconds: def.stale_seconds }, read, prev && prev[m], now);
    out[m] = r.state || (prev && prev[m]) || null;
    if (!out[m]) delete out[m];
  }
  return out;
}

/**
 * Today's kWh of every part of each daily total, kept per day for the Daily and
 * Monthly tables (table combined_part_daily). A daily total is either energy
 * today from a sum of power (parts from partEnergy) or a sum in kWh, such as
 * each inverter's own daily yield added up (parts are their readings).
 * Rows older than PART_DAYS_KEPT days are removed once a day.
 */
const PART_DAYS_KEPT = 400;
const PART_WRITE_MS = 5 * 60 * 1000;   // write at most this often (and at each new day)
let lastPrune = '';
const pendingParts = new Map();        // 'day|total|part' -> [day, total, part, kwh]
let pendingDay = '', lastPartWrite = 0;
function recordPartDays(defs, state, computed, read, now) {
  const today = localDateString(new Date(now * 1000));
  const sums = new Map(defs.filter(d => d.fn === 'sum').map(d => [String(d.name).trim(), d]));
  const keep = (day, total, part, kwh) => pendingParts.set(`${day}|${total}|${part}`, [day, total, part, kwh]);
  for (const d of defs) {
    const total = String(d.name).trim();
    if (d.fn === 'energy_today') {
      const input = String((d.inputs || [])[0] || '').trim();
      const kwh = state[`${d.id || d.name}#parts`];
      if ((d.inputs || []).length !== 1 || !sums.has(input) || !kwh) continue;
      for (const m of sumTreeMetrics(sums, input)) { const s = kwh[m]; if (s && s.day === today && Number.isFinite(s.kwh)) keep(today, total, m, Math.round(s.kwh * 1000) / 1000); }
    } else if (d.fn === 'sum' && String(d.unit || '').toLowerCase() === 'kwh' && computed.has(total)) {
      for (const m of sumTreeMetrics(sums, total)) { const r = read(m); if (r && Number.isFinite(r.value) && now - r.timestamp <= staleSecondsOf(d)) keep(today, total, m, r.value); }
    }
  }
  // Values change every cycle; storing them every few minutes is enough, but
  // a new day writes the last values of the old one first.
  const dayChanged = pendingDay && pendingDay !== today;
  pendingDay = today;
  if (dayChanged || Date.now() - lastPartWrite >= PART_WRITE_MS) flushPartDays();
  if (lastPrune !== today) {
    lastPrune = today;
    const cutoff = localDateString(new Date((now - PART_DAYS_KEPT * 86400) * 1000));
    getDb().prepare('DELETE FROM combined_part_daily WHERE day < ?').run(cutoff);
  }
}
let upsertFor = null, upsertStmt = null;
/** Write the buffered per-part values (also before the tables read them). */
function flushPartDays() {
  lastPartWrite = Date.now();
  if (!pendingParts.size) return;
  const db = getDb();
  if (upsertFor !== db) { upsertFor = db; upsertStmt = db.prepare('INSERT INTO combined_part_daily (day, total, part, kwh) VALUES (?, ?, ?, ?) ON CONFLICT(day, total, part) DO UPDATE SET kwh = excluded.kwh'); }
  const rows = [...pendingParts.values()];
  db.transaction(list => { for (const r of list) upsertStmt.run(...r); })(rows);
  pendingParts.clear();
}

/**
 * Parts of the daily roles for a range of days, for the tables:
 * { [role]: { total, tree: [{ metric, label, parts? }], days: { [day]: { [metric]: kwh } } } }.
 * Only roles that point at a daily total with recorded parts are included.
 */
function partDays(fromDay, toDay) {
  try { flushPartDays(); } catch (err) { logger.warn('[combined] could not write daily parts:', err.message); }
  const b = buildBreakdowns();
  const out = {};
  const stmt = getDb().prepare('SELECT day, part, kwh FROM combined_part_daily WHERE total = ? AND day >= ? AND day <= ?');
  for (const [role, total] of Object.entries(b.roles)) {
    if (!/^daily_/.test(role) || !b.metrics[total]) continue;
    const days = {};
    for (const r of stmt.all(total, fromDay, toDay)) (days[r.day] = days[r.day] || {})[r.part] = r.kwh;
    if (Object.keys(days).length) out[role] = { total, tree: b.metrics[total].parts.map(stripValues), days };
  }
  return out;
}
/** A parts tree with its values left out: only the metric and label of each part. */
function stripValues(p) {
  const o = { metric: p.metric, label: p.label };
  if (p.parts) o.parts = p.parts.map(stripValues);
  return o;
}

/**
 * After the definitions are saved: drop the state of deleted ones (energy
 * counters, per-part kWh). Switched-off ones keep theirs, so switching one
 * back on carries on counting.
 */
function pruneState(defs = loadDefinitions()) {
  const ids = new Set((defs || []).filter(Boolean).map(d => String(d.id || d.name)));
  const state = loadState();
  let changed = false;
  for (const k of Object.keys(state)) if (!ids.has(k.split('#')[0])) { delete state[k]; changed = true; }
  if (changed) setConfig(STATE_KEY, JSON.stringify(state));
  return changed;
}

let lastStatus = {};
/** What each definition did on the last cycle: { [id]: { ok, value | reason, at } }. */
function getCombinedStatus() { return lastStatus; }

/** The labels cards would show for each definition's inputs, ignoring custom ones: { [id]: { input: label } }. */
function autoLabels() {
  const sourceOf = sourceLookup(), out = {};
  for (const d of loadDefinitions()) {
    if (!d || !SPLITTABLE.has(d.fn)) continue;
    const inputs = (d.inputs || []).map(s => String(s).trim()).filter(Boolean);
    const labels = partLabels(inputs, sourceOf);
    out[d.id || d.name] = Object.fromEntries(inputs.map((m, i) => [m, labels[i]]));
  }
  return out;
}

module.exports = { buildBreakdowns, partLabels, autoLabels, partDays, flushPartDays, pruneState, staleSecondsOf, MAX_INPUTS, runCombinedMetrics, evaluate, validateDefinition, orderDefinitions, loadDefinitions, getCombinedStatus, FNS, CONFIG_KEY, STATE_KEY };
