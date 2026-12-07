'use strict';
/**
 * modules/automations/engine.js — runs automations.
 *
 * State-based: an automation says what the settings should be while its
 * conditions hold ("then") and optionally while they don't ("else"). Each
 * tick the engine decides which branch applies, reads each step's target,
 * and sends a change only when the target is not already as wanted. So a
 * missed write is retried, a restart needs no catch-up, and nothing is sent
 * twice. It does nothing when a condition's data is missing or too old.
 *
 * A "lower by" or "raise by" step is the exception: instead of a fixed value it moves a number setting a step at a
 * time, at most once every `every_s` seconds, for as long as its branch applies, and stops at its limit. With a
 * margin on the condition this keeps, say, the grid draw under a limit: lower the charging current while the draw
 * is over it, raise it again once the draw has dropped below the margin.
 *
 * A "keep … under" step does that by itself: while its branch applies it watches a reading and turns a number setting
 * down when the reading is over a value and back up when there is room. When its branch stops applying, the setting
 * goes back to its normal value once (a step added in front of the other branch's steps) and is then left alone.
 *
 * All outside effects come in through `deps` so tests drive it with a fake
 * clock and fake devices (see index.js for the real wiring):
 *   now() getMetrics() catalog() list() readCurrent(entry) send(entry, step, current, a)
 *   logRun(run) notify(type, fields) paused()
 */
const { evaluateConditions } = require('./evaluate');

const MAX_TRIES = 4;
const VERIFY_DEVICE_MS = 300000;   // inverter/BMS settings are re-read this often
const VERIFY_METRIC_MS = 30000;    // switches report back through their polled metric
const CONFIRM_METRIC_MS = 45000;   // wait for a Tuya/MQTT/HA switch to show its new state before judging a send
const RETRY_MS = 60000, RETRY_MAX_MS = 600000;

const ON = new Set(['on', 'true', '1', 'yes', 'open']), OFF = new Set(['off', 'false', '0', 'no', 'closed']);
function asBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1 ? true : v === 0 ? false : null;
  const t = String(v).trim().toLowerCase();
  return ON.has(t) ? true : OFF.has(t) ? false : null;
}
function same(a, b) {
  const na = Number(a), nb = Number(b);
  if (a !== '' && b !== '' && Number.isFinite(na) && Number.isFinite(nb)) return Math.abs(na - nb) < 1e-6;
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}
const wantedOf = step => (step.op === 'on' ? true : step.op === 'off' ? false : step.value);
const ADJUST = new Set(['lower', 'raise']);
const NUMERIC = new Set(['lower', 'raise', 'keep_under']);   // steps that read their target as a number
const OP_WORDS = { gt: 'above', gte: 'at or above', lt: 'below', lte: 'at or below' };
const wantedText = step => (step.op === 'set' ? String(step.value)
  : step.op === 'keep_under' ? `keep ${step.metric} under ${step.max}`
  : ADJUST.has(step.op) ? `${step.op} by ${step.by} (${step.op === 'lower' ? 'not below' : 'not above'} ${step.limit})${step.only ? `, only while ${step.only.metric} is ${OP_WORDS[step.only.operator]} ${step.only.value}` : ''}` : step.op);
/** A step's "only while" check: true, false, or { unknown: reason } when its reading is missing or too old. */
function onlyWhile(step, def, metrics, nowMs) {
  if (!step.only) return true;
  const m = metrics && metrics[step.only.metric];
  const v = m ? Number(m.value) : NaN;
  if (!m || m.value === null || m.value === '' || !Number.isFinite(v)) return { unknown: `No reading for ${step.only.metric}` };
  if (nowMs - Number(m.timestamp) > def.max_age_s * 1000) return { unknown: `${step.only.metric} has not updated for ${Math.round((nowMs - Number(m.timestamp)) / 60000)} min` };
  const x = step.only.value;
  return { gt: v > x, gte: v >= x, lt: v < x, lte: v <= x }[step.only.operator];
}
/** A "keep … under" step's reading (made positive when `negative`), or { error } when it is missing or too old. */
function readingOf(step, def, metrics, nowMs) {
  const m = metrics && metrics[step.metric];
  const v = m ? Number(m.value) : NaN;
  if (!m || m.value === null || m.value === '' || !Number.isFinite(v)) return { error: `No reading for ${step.metric}` };
  if (nowMs - Number(m.timestamp) > def.max_age_s * 1000) return { error: `${step.metric} has not updated for ${Math.round((nowMs - Number(m.timestamp)) / 60000)} min` };
  return { value: step.negative ? -v : v };
}
/**
 * Where a "keep … under" step takes the setting, from the reading and the setting's value: a step down when the reading
 * is over, a step up when it is `margin` under and the setting is below normal, else nowhere. { next|null, atLowest }
 */
function steer(step, reading, cur) {
  if (reading > step.max) return cur <= step.low ? { next: null, atLowest: true } : { next: Math.max(step.low, round6(cur - step.step_down)), atLowest: false };
  if (cur > step.high) return { next: step.high, atLowest: false };
  if (reading < step.max - step.margin && cur < step.high) return { next: Math.min(step.high, round6(cur + step.step_up)), atLowest: false };
  return { next: null, atLowest: false };
}
/**
 * The steps a branch runs: its own, after a one-off "back to normal" for each "keep … under" target of the other branch
 * that this branch doesn't set itself.
 */
function branchSteps(def, branch) {
  const own = def[branch] || [];
  const other = def[branch === 'then' ? 'else' : 'then'] || [];
  const key = t => `${t.source}|${t.device}|${t.entity}`;
  const mine = new Set(own.map(x => key(x.target)));
  const back = other.filter(x => x.op === 'keep_under' && !mine.has(key(x.target)))
    .map(x => ({ target: x.target, op: 'set', value: x.high, once: true }));
  return [...back, ...own];
}

/** Where a "lower by" / "raise by" step takes the value `cur` next, or null when it is already at its limit. */
function adjusted(step, cur) {
  if (step.op === 'lower') return cur <= step.limit ? null : Math.max(step.limit, round6(cur - step.by));
  return cur >= step.limit ? null : Math.min(step.limit, round6(cur + step.by));
}
const round6 = n => Math.round(n * 1e6) / 1e6;

function createEngine(deps) {
  const states = new Map();   // automation id → { version, active, trueSince, branch, steps[] }
  let running = false;

  const labelOf = (entry, step) => `${entry ? entry.label : step.target.entity} (${step.target.device})`;

  /** { known, value } for a step's target. */
  async function currentOf(entry, step, def, metrics, nowMs) {
    let raw;
    if (entry.source === 'device') {
      const r = await deps.readCurrent(entry);
      if (!r || r.error || r.value === undefined || r.value === null) return { known: false, error: r && r.error };
      raw = r.value;
    } else {
      const m = entry.metric && metrics[entry.metric];
      if (!m || m.value === undefined || m.value === null) return { known: false };
      if (nowMs - Number(m.timestamp) > def.max_age_s * 1000) return { known: false };
      raw = m.value;
    }
    if (step.op === 'set') return { known: true, value: raw };
    if (NUMERIC.has(step.op)) { const n = Number(raw); return raw !== '' && Number.isFinite(n) ? { known: true, value: n } : { known: false }; }
    const b = asBool(raw);
    return b === null ? { known: false } : { known: true, value: b };
  }
  const matches = (step, cur) => cur.known && (step.op === 'set' ? same(cur.value, step.value) : cur.value === wantedOf(step));

  function stateFor(a) {
    let st = states.get(a.id);
    if (!st || st.version !== a.updated_at) { st = { version: a.updated_at, active: false, trueSince: 0, branch: null, steps: [], note: '' }; states.set(a.id, st); }
    return st;
  }

  /** The target a step points at, from the catalog of everything that can be changed (or undefined). */
  const findTarget = (catalog, step) => catalog.find(c => c.source === step.target.source && c.device === step.target.device && c.entity === step.target.entity);

  /**
   * One automation, one tick. Its conditions decide the branch: 'then' once they have held for `for_s` seconds,
   * 'else' otherwise. Each step of the branch is checked in order: already as wanted (nothing sent), or sent and
   * checked again later. A step that can't be made stops the steps after it, so they never run out of order.
   */
  async function runOne(a, metrics, nowMs, catalog) {
    const st = stateFor(a);
    const res = evaluateConditions(a, metrics, nowMs, st.active);
    st.parts = res.parts;
    st.inHours = res.hours ? res.hours.met : null;
    if (res.met === null) {
      // A reading is missing or too old: nothing is decided until it is back.
      st.trueSince = 0;
      st.note = (res.parts.find(p => p.met === null) || {}).reason || 'Waiting for data';
      return;
    }
    st.note = '';
    if (res.met) {
      if (!st.active) {
        if (!st.trueSince) st.trueSince = nowMs;
        if (nowMs - st.trueSince < a.for_s * 1000) {
          st.note = `Conditions met; waiting ${a.for_s} s`;
          return;
        }
        st.active = true;
      }
    } else {
      st.trueSince = 0;
      st.active = false;
    }

    const branch = st.active ? 'then' : 'else';
    if (branch !== st.branch) {
      // The other branch: its steps start afresh.
      st.branch = branch;
      st.steps = [];
    }
    const steps = branchSteps(a, branch);
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const ss = st.steps[i] || (st.steps[i] = { nextCheck: 0, tries: 0, gaveUp: false, ok: false, sent: false });
      if (ss.gaveUp) break;
      // Not time to look at this step again: carry on past it if it is done, else wait here.
      if (nowMs < ss.nextCheck) {
        if (ss.ok || ss.sentOk) continue;
        break;
      }
      const entry = findTarget(catalog, step);
      if (!entry) {
        ss.nextCheck = nowMs + RETRY_MS;
        fail(a, branch, i, step, null, 'That device or setting is no longer available');
        break;
      }
      if (ADJUST.has(step.op)) {
        if (await adjustStep(a, branch, i, step, ss, entry, metrics, nowMs) === 'stop') break;
        continue;
      }
      if (step.op === 'keep_under') {
        if (await keepUnderStep(a, branch, i, step, ss, entry, metrics, nowMs) === 'stop') break;
        continue;
      }
      const cur = await currentOf(entry, step, a, metrics, nowMs);
      if (matches(step, cur)) {
        // Already as wanted: check again later in case someone changes it back (a one-off "back to normal": never).
        ss.ok = true;
        ss.sentOk = false;
        ss.tries = 0;
        ss.nextCheck = step.once ? Infinity : nowMs + (entry.source === 'device' ? VERIFY_DEVICE_MS : VERIFY_METRIC_MS);
        continue;
      }
      if (!cur.known && ss.sent && entry.source !== 'device') {
        ss.nextCheck = nowMs + VERIFY_METRIC_MS;   // cannot read it back: trust the earlier send
        continue;
      }
      if (ss.tries >= MAX_TRIES) {
        ss.gaveUp = true;
        fail(a, branch, i, step, entry, `Gave up after ${MAX_TRIES} attempts; it will try again when the conditions change`, true);
        break;
      }
      let result;
      try { result = await deps.send(entry, step, cur, a); } catch (e) { result = { ok: false, error: e.message }; }
      ss.tries++;
      ss.sent = true;
      ss.ok = false;
      if (result.ok) {
        ss.sentOk = true;
        ss.nextCheck = step.once ? Infinity : nowMs + (entry.source === 'device' ? VERIFY_DEVICE_MS : CONFIRM_METRIC_MS);
        deps.logRun({ automationId: a.id, name: a.name, branch, step: i, target: labelOf(entry, step), wanted: wantedText(step), outcome: 'done', detail: result.unchanged ? 'Already set' : step.once ? 'Back to its normal value' : '' });
        if (!result.unchanged) deps.notify('automation.ran', { title: `Automation "${a.name}" ran`, message: `${labelOf(entry, step)} → ${wantedText(step)}`, subject: String(a.id), severity: 'info' });
        continue;
      }
      ss.sentOk = false;
      ss.nextCheck = nowMs + Math.min(RETRY_MS * ss.tries, RETRY_MAX_MS);
      fail(a, branch, i, step, entry, result.error || 'The change failed');
      break;
    }
    // A "lower by" step that has reached its limit while its conditions still hold is worth saying on the page.
    const held = steps.map((step, i) => {
      const ss = st.steps[i];
      if (!ss) return null;
      if (step.op === 'lower' && ss.atLimit) return `${labelOf(findTarget(catalog, step), step)} is at its lowest (${step.limit}) and the conditions still hold`;
      if (step.op === 'keep_under' && ss.atLowest) return `${labelOf(findTarget(catalog, step), step)} is at its lowest (${step.low}) and ${step.metric} is still over ${step.max}`;
      if (step.op === 'keep_under' && ss.noReading) return ss.noReading;
      return null;
    }).filter(Boolean);
    st.held = held.join('. ');
  }

  /**
   * A "keep … under" step, at each check while its branch applies. The reading is looked at every check; the setting is
   * read from the device only when a change may be needed (or every VERIFY_DEVICE_MS), using the value from the last
   * read or change otherwise. After a change it waits `every_s` seconds for the reading to catch up. Changes are logged,
   * not announced; a failure backs off, alerts once and stops the steps after it.
   * @returns {Promise<'next'|'stop'>}
   */
  async function keepUnderStep(a, branch, i, step, ss, entry, metrics, nowMs) {
    const r = readingOf(step, a, metrics, nowMs);
    ss.ok = true;
    if (r.error) { ss.noReading = `Not steering ${entry.label}: ${r.error}`; return 'next'; }
    ss.noReading = '';
    const known = ss.current !== undefined && ss.current !== null && nowMs - ss.readAt < VERIFY_DEVICE_MS;
    if (known) {
      const guess = steer(step, r.value, ss.current);
      ss.atLowest = guess.atLowest;
      if (guess.next === null) return 'next';
    }
    const cur = await currentOf(entry, step, a, metrics, nowMs);
    if (!cur.known) {
      ss.ok = false;
      ss.tries++;
      ss.nextCheck = nowMs + Math.min(RETRY_MS * ss.tries, RETRY_MAX_MS);
      fail(a, branch, i, step, entry, `Could not read ${entry.label} as a number`);
      return 'stop';
    }
    ss.current = cur.value; ss.readAt = nowMs;
    const { next, atLowest } = steer(step, r.value, cur.value);
    ss.atLowest = atLowest;
    if (next === null) { ss.tries = 0; return 'next'; }
    if (ss.tries >= MAX_TRIES) {
      ss.gaveUp = true;
      fail(a, branch, i, step, entry, `Gave up after ${MAX_TRIES} attempts; it will try again when the conditions change`, true);
      return 'stop';
    }
    let result;
    try { result = await deps.send(entry, { target: step.target, op: 'set', value: next }, cur, a); } catch (e) { result = { ok: false, error: e.message }; }
    ss.tries++;
    if (result.ok) {
      Object.assign(ss, { sentOk: true, tries: 0, sent: true, current: next });
      ss.atLowest = next === step.low && r.value > step.max;
      ss.nextCheck = nowMs + step.every_s * 1000;
      deps.logRun({ automationId: a.id, name: a.name, branch, step: i, target: labelOf(entry, step), wanted: String(next),
        outcome: 'done', detail: `${next < cur.value ? 'Lowered' : 'Raised'} from ${cur.value}: ${step.metric} ${Math.round(r.value * 100) / 100} (keeping it under ${step.max})` });
      return 'next';
    }
    ss.ok = false;
    ss.sentOk = false;
    ss.readAt = 0;
    ss.nextCheck = nowMs + Math.min(RETRY_MS * ss.tries, RETRY_MAX_MS);
    fail(a, branch, i, step, entry, result.error || 'The change failed');
    return 'stop';
  }

  /**
   * A "lower by" / "raise by" step, when it is due: read the setting, move it one step towards its limit (or leave it
   * there), and look again `every_s` seconds after a change, or VERIFY_* later when it is at its limit (someone may
   * change it). Changes are logged but not announced: keeping a limit can mean many small ones. A failure is retried
   * with a back-off, alerts once, and stops the steps after it, as for any other step.
   * @returns {Promise<'next'|'stop'>}
   */
  async function adjustStep(a, branch, i, step, ss, entry, metrics, nowMs) {
    // "Only while" says no (or can't tell): leave the setting as it is, and look again at the next check.
    if (onlyWhile(step, a, metrics, nowMs) !== true) { Object.assign(ss, { ok: true, waiting: true }); return 'next'; }
    ss.waiting = false;
    const cur = await currentOf(entry, step, a, metrics, nowMs);
    if (!cur.known) {
      ss.ok = false;
      ss.tries++;
      ss.nextCheck = nowMs + Math.min(RETRY_MS * ss.tries, RETRY_MAX_MS);
      fail(a, branch, i, step, entry, `Could not read ${entry.label} as a number`);
      return 'stop';
    }
    const next = adjusted(step, cur.value);
    if (next === null) {
      Object.assign(ss, { ok: true, sentOk: false, tries: 0, atLimit: true });
      ss.nextCheck = nowMs + (entry.source === 'device' ? VERIFY_DEVICE_MS : VERIFY_METRIC_MS);
      return 'next';
    }
    ss.atLimit = false;
    if (ss.tries >= MAX_TRIES) {
      ss.gaveUp = true;
      fail(a, branch, i, step, entry, `Gave up after ${MAX_TRIES} attempts; it will try again when the conditions change`, true);
      return 'stop';
    }
    let result;
    try { result = await deps.send(entry, { target: step.target, op: 'set', value: next }, cur, a); } catch (e) { result = { ok: false, error: e.message }; }
    ss.tries++;
    if (result.ok) {
      Object.assign(ss, { ok: true, sentOk: true, tries: 0, sent: true, atLimit: next === step.limit && step.op === 'lower' });
      ss.nextCheck = nowMs + step.every_s * 1000;
      deps.logRun({ automationId: a.id, name: a.name, branch, step: i, target: labelOf(entry, step), wanted: String(next), outcome: 'done', detail: `${step.op === 'lower' ? 'Lowered' : 'Raised'} from ${cur.value}` });
      return 'next';
    }
    ss.ok = false;
    ss.sentOk = false;
    ss.nextCheck = nowMs + Math.min(RETRY_MS * ss.tries, RETRY_MAX_MS);
    fail(a, branch, i, step, entry, result.error || 'The change failed');
    return 'stop';
  }

  function fail(a, branch, i, step, entry, detail, final) {
    deps.logRun({ automationId: a.id, name: a.name, branch, step: i, target: labelOf(entry, step), wanted: wantedText(step), outcome: 'failed', detail });
    const st = states.get(a.id);
    if (final || st.steps[i].tries <= 1) {
      deps.notify('automation.failed', { title: `Automation "${a.name}" could not make a change`, message: `${labelOf(entry, step)} → ${wantedText(step)}: ${detail}`, subject: String(a.id), severity: 'warning' });
    }
  }

  /** One pass over every enabled automation, one at a time so writes never overlap. */
  async function tick() {
    if (running) return { skipped: 'busy' };
    running = true;
    try {
      if (deps.paused()) return { skipped: 'paused' };
      const nowMs = deps.now();
      const autos = deps.list().filter(a => a.enabled && !(a.paused_until === -1 || a.paused_until > nowMs));   // suspended: left alone
      if (!autos.length) return { ran: 0 };
      const metrics = deps.getMetrics();
      const catalog = deps.catalog();
      for (const a of autos) {
        try {
          await runOne(a, metrics, nowMs, catalog);
        } catch (e) {
          // One automation failing never stops the others.
          if (states.get(a.id)) states.get(a.id).note = `Error: ${e.message}`;
          if (deps.error) deps.error(a, e);
        }
      }
      return { ran: autos.length };
    } finally { running = false; }
  }

  /** What would happen right now, without sending anything. */
  async function dryRun(def) {
    const nowMs = deps.now();
    const metrics = deps.getMetrics(), catalog = deps.catalog();
    const res = evaluateConditions(def, metrics, nowMs, false);
    const branch = res.met === null ? null : (res.met ? 'then' : 'else');
    const steps = [];
    for (const step of branch ? branchSteps(def, branch) : []) {
      const entry = findTarget(catalog, step);
      if (!entry) {
        steps.push({ target: step.target.entity, wanted: wantedText(step), error: 'not available' });
        continue;
      }
      const cur = await currentOf(entry, step, def, metrics, nowMs);
      if (step.op === 'keep_under') {
        const r = readingOf(step, def, metrics, nowMs);
        const g = cur.known && !r.error ? steer(step, r.value, cur.value) : { next: null, atLowest: false };
        steps.push({ target: labelOf(entry, step), wanted: wantedText(step), current: cur.known ? cur.value : null, wouldSend: g.next !== null, next: g.next, unit: entry.unit || '',
          held: r.error || (g.atLowest ? `at its lowest; ${step.metric} is still over ${step.max}` : g.next === null && cur.known ? `${step.metric} is ${Math.round(r.value * 100) / 100}: nothing to change` : '') });
        continue;
      }
      if (ADJUST.has(step.op)) {
        const only = onlyWhile(step, def, metrics, nowMs);
        const next = cur.known && only === true ? adjusted(step, cur.value) : null;
        steps.push({ target: labelOf(entry, step), wanted: wantedText(step), current: cur.known ? cur.value : null, wouldSend: next !== null, next, unit: entry.unit || '',
          held: only === true ? (cur.known && next === null ? 'already at its limit' : '') : only === false ? `${step.only.metric} is not ${OP_WORDS[step.only.operator]} ${step.only.value}` : only.unknown });
        continue;
      }
      steps.push({ target: labelOf(entry, step), wanted: wantedText(step), current: cur.known ? cur.value : null, wouldSend: !matches(step, cur) });
    }
    return { met: res.met, parts: res.parts, branch, steps, forSeconds: def.for_s, inHours: res.hours ? res.hours.met : null };
  }

  /** How an automation is doing, for the page: its branch, a note, and whether it is waiting out `for_s`. */
  const status = id => {
    const s = states.get(id);
    if (!s) return null;
    return { active: s.active, branch: s.branch, note: s.note, held: s.held || '', pending: !!s.trueSince && !s.active, parts: s.parts || [], inHours: s.inHours === undefined ? null : s.inHours };
  };
  const reset = () => states.clear();
  return { tick, dryRun, status, reset };
}

module.exports = { createEngine, MAX_TRIES, VERIFY_DEVICE_MS, VERIFY_METRIC_MS, CONFIRM_METRIC_MS };
