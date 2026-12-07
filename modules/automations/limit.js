'use strict';
/**
 * modules/automations/limit.js — "keep grid draw under X": a second kind of automation (pure parts).
 *
 * A rule automation sets things to fixed values while its conditions hold. This one steers: it watches a power
 * reading (the grid draw) and moves one number setting (say, the inverter's maximum grid charging current) down a
 * step when the draw is over the limit, and back up a step when there is room again, until it is at its normal value.
 * The house load itself is not limited: only the part of the draw the setting controls (the battery charging from
 * the grid) is turned down to make room for it.
 *
 *   { type:'limit', name, enabled, metric, limit_w, margin_w, negative_is_import,
 *     target:{source,device,entity}, low, high, step_down, step_up, interval_s, max_age_s, window? }
 *
 *   metric              the grid power reading, in W
 *   limit_w             the most the grid should supply
 *   margin_w            the setting goes back up only once the draw is this far under the limit (so it doesn't flap)
 *   negative_is_import  the reading is negative when power comes from the grid
 *   low / high          the lowest value it may set, and the normal value it returns to
 *   step_down / step_up how far one change moves the setting
 *   interval_s          at least this long between two changes, so the inverter and the reading catch up
 *   max_age_s           a reading older than this is not used, and nothing changes
 *   window              optional { from:'HH:MM', to:'HH:MM', days?: [0..6] }: only steer then (to < from crosses
 *                       midnight). Outside it the setting is put back to its normal value and left alone.
 */
const { findTarget } = require('./catalog');
const { validateWindow } = require('./evaluate');

const DEFAULTS = { margin_w: 200, interval_s: 60, max_age_s: 120 };
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const toNum = v => (isNum(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
const onStep = (n, entry) => !(entry.step > 0) || Math.abs((n - (isNum(entry.min) ? entry.min : 0)) / entry.step - Math.round((n - (isNum(entry.min) ? entry.min : 0)) / entry.step)) < 1e-6;

/** @returns {{ ok: boolean, errors: string[], def: object|null }} def is the cleaned copy */
function validateLimit(input, catalog) {
  const errors = [];
  const d = input && typeof input === 'object' ? input : {};
  const name = typeof d.name === 'string' ? d.name.trim().slice(0, 80) : '';
  if (!name) errors.push('Give the automation a name');
  const def = { type: 'limit', name, enabled: d.enabled === true, negative_is_import: d.negative_is_import === true };

  if (typeof d.metric !== 'string' || !d.metric) errors.push('Choose the grid power reading');
  else def.metric = d.metric;
  const limit = toNum(d.limit_w);
  if (limit === null || limit <= 0 || limit > 1000000) errors.push('The limit must be a number of watts above 0');
  else def.limit_w = limit;
  const margin = d.margin_w === undefined || d.margin_w === null || d.margin_w === '' ? DEFAULTS.margin_w : toNum(d.margin_w);
  if (margin === null || margin < 0 || (limit !== null && margin >= limit)) errors.push('The margin must be from 0 to less than the limit');
  else def.margin_w = margin;
  for (const [key, label, min, max] of [['interval_s', 'Time between changes', 30, 3600], ['max_age_s', '"Ignore a reading older than"', 60, 172800]]) {
    const n = d[key] === undefined || d[key] === null || d[key] === '' ? DEFAULTS[key] : toNum(d[key]);
    if (n === null || n < min || n > max) errors.push(`${label} must be ${min} to ${max} seconds`);
    else def[key] = Math.round(n);
  }

  if (d.window !== undefined && d.window !== null) {
    const w = validateWindow(d.window, errors);
    if (w) def.window = w;
  }

  const entry = d.target && findTarget(catalog, d.target);
  if (!entry) { errors.push('Choose the setting to adjust'); return finish(); }
  if (entry.source !== 'device' || entry.kind !== 'number') { errors.push(`${entry.label} is not a number setting of an inverter or battery`); return finish(); }
  def.target = { source: entry.source, device: entry.device, entity: entry.entity };
  const range = `${entry.min} to ${entry.max}${entry.unit ? ' ' + entry.unit : ''}`;
  const low = toNum(d.low), high = toNum(d.high);
  for (const [n, label] of [[low, 'The lowest value'], [high, 'The normal value']]) {
    if (n === null) errors.push(`${label} must be a number`);
    else if ((isNum(entry.min) && n < entry.min) || (isNum(entry.max) && n > entry.max)) errors.push(`${label} must be ${range}`);
    else if (!onStep(n, entry)) errors.push(`${label} must be in steps of ${entry.step}`);
  }
  if (low !== null && high !== null && low >= high) errors.push('The lowest value must be below the normal value');
  def.low = low; def.high = high;
  for (const [key, label] of [['step_down', 'The step down'], ['step_up', 'The step up']]) {
    const n = toNum(d[key]);
    if (n === null || n <= 0) errors.push(`${label} must be a number above 0`);
    else if (low !== null && high !== null && n > high - low) errors.push(`${label} must be at most ${high - low}`);
    else if (entry.step > 0 && Math.abs(n / entry.step - Math.round(n / entry.step)) > 1e-6) errors.push(`${label} must be in steps of ${entry.step}`);
    else def[key] = n;
  }
  return finish();

  function finish() { return { ok: errors.length === 0, errors, def: errors.length ? null : def }; }
}

/**
 * The grid draw (W, from the grid) a reading means, or { error }. Readings older than the automation allows, missing
 * or not a number are not used.
 */
function drawOf(def, metrics, nowMs) {
  const m = metrics && metrics[def.metric];
  if (!m || m.value === undefined || m.value === null || m.value === '') return { error: `No reading for ${def.metric}` };
  const age = (nowMs - Number(m.timestamp)) / 1000;
  if (!(age <= def.max_age_s)) return { error: `${def.metric} has not updated for ${Math.max(1, Math.round(age / 60))} min` };
  const v = Number(m.value);
  if (!Number.isFinite(v)) return { error: `${def.metric} is not a usable number` };
  return { draw: def.negative_is_import ? -v : v };
}

const fmtW = w => `${Math.round(w).toLocaleString('en-US')} W`;

/** Outside the active hours: back to the normal value, then nothing. */
function decideOutside(def, current) {
  const cur = Number(current), hours = def.window ? `${def.window.from}–${def.window.to}` : '';
  if (!Number.isFinite(cur)) return { action: 'hold', reason: 'The setting\'s current value could not be read as a number' };
  if (cur !== def.high) return { action: cur < def.high ? 'raise' : 'lower', value: def.high, reason: `Outside its hours (${hours}): back to the normal value` };
  return { action: 'hold', reason: `Outside its hours (${hours})` };
}

/**
 * What to do with the setting, given the draw and the setting's current value:
 *   { action: 'lower' | 'raise', value, reason }  change it to `value`
 *   { action: 'hold', reason }                    leave it
 */
function decide(def, draw, current) {
  const cur = Number(current);
  const over = draw > def.limit_w, room = draw < def.limit_w - def.margin_w;
  const now = `Grid draw ${fmtW(draw)}`;
  if (!Number.isFinite(cur)) return { action: 'hold', reason: 'The setting\'s current value could not be read as a number' };
  if (over) {
    if (cur <= def.low) return { action: 'hold', reason: `${now}, over the ${fmtW(def.limit_w)} limit, but the setting is already at its lowest (${def.low}): the rest of the house is drawing that much` };
    return { action: 'lower', value: Math.max(def.low, cur - def.step_down), reason: `${now}, over the ${fmtW(def.limit_w)} limit` };
  }
  if (room && cur < def.high) {
    return { action: 'raise', value: Math.min(def.high, cur + def.step_up), reason: `${now}, under ${fmtW(def.limit_w - def.margin_w)}: room to go back up` };
  }
  if (cur > def.high) return { action: 'lower', value: def.high, reason: `${now}; the setting is above its normal value (${def.high})` };
  return { action: 'hold', reason: `${now} (limit ${fmtW(def.limit_w)})` };
}

module.exports = { validateLimit, drawOf, decide, decideOutside, DEFAULTS };
