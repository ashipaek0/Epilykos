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
 * A "limit" automation (limit.js) works differently: it steers one number setting up and down to keep the grid
 * draw under a limit. runLimit() below runs it.
 *
 * All outside effects come in through `deps` so tests drive it with a fake
 * clock and fake devices (see index.js for the real wiring):
 *   now() getMetrics() catalog() list() readCurrent(entry) send(entry, step, current, a)
 *   logRun(run) notify(type, fields) paused()
 */
const { evaluateConditions, timePart } = require('./evaluate');
const { drawOf, decide, decideOutside } = require('./limit');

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
const wantedText = step => (step.op === 'set' ? String(step.value) : step.op);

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
   * One "keep grid draw under X" automation, one tick. Outside its active hours (if it has them) the setting is put
   * back to its normal value once and then left alone. Inside them: read the draw; if a change is due (not within
   * `interval_s` of the last one, nor of a failed one), decide from the setting's value and send at most one change.
   * The setting is read from the inverter only when a change may be needed, or every VERIFY_DEVICE_MS (someone may
   * have changed it), so the inverter isn't asked every 15 seconds. Nothing happens on a missing or old reading.
   * Every change and failure is logged; only failures raise an alert, since a busy evening can mean many small changes.
   */
  async function runLimit(a, metrics, nowMs, catalog) {
    let st = states.get(a.id);
    if (!st || st.version !== a.updated_at) {
      st = { version: a.updated_at, kind: 'limit', nextChange: 0, tries: 0, note: '', draw: null, current: null, readAt: 0, inHours: null };
      states.set(a.id, st);
    }
    let inHours = true;
    if (a.window) {
      const t = timePart(a.window, nowMs);
      if (t.met === null) { st.note = t.reason; return; }
      inHours = t.met;
    }
    if (inHours !== st.inHours) { st.inHours = inHours; st.readAt = 0; st.nextChange = 0; }   // the hours just began or ended: look again now

    let d = null;
    if (inHours) {
      d = drawOf(a, metrics, nowMs);
      if (d.error) { st.note = d.error; st.draw = null; return; }
      st.draw = d.draw;
    } else st.draw = null;
    if (nowMs < st.nextChange) return;   // let the last change (or failure) settle first
    const choose = value => (inHours ? decide(a, d.draw, value) : decideOutside(a, value));

    const entry = findTarget(catalog, a);
    if (!entry) { st.note = 'That setting is no longer available'; st.nextChange = nowMs + RETRY_MS; return; }
    // A value read recently is good enough to see that nothing needs to change.
    const noteOf = c => (c.action === 'hold' && (c.reason.includes('lowest') || !inHours) ? c.reason : '');
    const cached = st.current !== null && nowMs - st.readAt < VERIFY_DEVICE_MS ? choose(st.current) : null;
    if (cached && cached.action === 'hold') { st.note = noteOf(cached); return; }
    const r = await deps.readCurrent(entry);
    if (!r || r.error || r.value === undefined || r.value === null) {
      st.note = `Could not read ${entry.label}${r && r.error ? ': ' + r.error : ''}`;
      st.nextChange = nowMs + RETRY_MS;
      return;
    }
    st.current = Number(r.value);
    st.readAt = nowMs;
    const choice = choose(r.value);
    st.note = noteOf(choice);
    if (choice.action === 'hold') { st.tries = 0; return; }
    const step = { target: a.target, op: 'set', value: choice.value };
    const label = `${entry.label} (${entry.device})`;
    let result;
    try { result = await deps.send(entry, step, { known: true, value: r.value }, a); } catch (e) { result = { ok: false, error: e.message }; }
    if (result.ok) {
      st.tries = 0;
      st.current = choice.value;
      st.nextChange = nowMs + a.interval_s * 1000;
      deps.logRun({ automationId: a.id, name: a.name, branch: choice.action, step: 0, target: label, wanted: String(choice.value), outcome: 'done', detail: choice.reason });
      return;
    }
    st.tries++;
    st.readAt = 0;   // it may or may not have changed: read it again next time
    st.nextChange = nowMs + Math.min(RETRY_MS * st.tries, RETRY_MAX_MS);
    st.note = `The last change failed: ${result.error || 'no reason given'}`;
    deps.logRun({ automationId: a.id, name: a.name, branch: choice.action, step: 0, target: label, wanted: String(choice.value), outcome: 'failed', detail: result.error || 'The change failed' });
    if (st.tries === 1 || st.tries === MAX_TRIES) {
      deps.notify('automation.failed', { title: `Automation "${a.name}" could not make a change`, message: `${label} → ${choice.value}: ${result.error || 'The change failed'}`, subject: String(a.id), severity: 'warning' });
    }
  }

  /**
   * One automation, one tick. Its conditions decide the branch: 'then' once they have held for `for_s` seconds,
   * 'else' otherwise. Each step of the branch is checked in order: already as wanted (nothing sent), or sent and
   * checked again later. A step that can't be made stops the steps after it, so they never run out of order.
   */
  async function runOne(a, metrics, nowMs, catalog) {
    if (a.type === 'limit') return runLimit(a, metrics, nowMs, catalog);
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
    const steps = a[branch] || [];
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
      const cur = await currentOf(entry, step, a, metrics, nowMs);
      if (matches(step, cur)) {
        // Already as wanted: check again later in case someone changes it back.
        ss.ok = true;
        ss.sentOk = false;
        ss.tries = 0;
        ss.nextCheck = nowMs + (entry.source === 'device' ? VERIFY_DEVICE_MS : VERIFY_METRIC_MS);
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
        ss.nextCheck = nowMs + (entry.source === 'device' ? VERIFY_DEVICE_MS : CONFIRM_METRIC_MS);
        deps.logRun({ automationId: a.id, name: a.name, branch, step: i, target: labelOf(entry, step), wanted: wantedText(step), outcome: 'done', detail: result.unchanged ? 'Already set' : '' });
        if (!result.unchanged) deps.notify('automation.ran', { title: `Automation "${a.name}" ran`, message: `${labelOf(entry, step)} → ${wantedText(step)}`, subject: String(a.id), severity: 'info' });
        continue;
      }
      ss.sentOk = false;
      ss.nextCheck = nowMs + Math.min(RETRY_MS * ss.tries, RETRY_MAX_MS);
      fail(a, branch, i, step, entry, result.error || 'The change failed');
      break;
    }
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
      const autos = deps.list().filter(a => a.enabled && !(a.paused_until === -1 || a.paused_until > nowMs));   // taken over: left alone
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
    if (def.type === 'limit') {
      const t = def.window ? timePart(def.window, nowMs) : { met: true };
      const inHours = t.met;
      const d = inHours ? drawOf(def, metrics, nowMs) : {};
      const entry = findTarget(catalog, def);
      const out = { kind: 'limit', inHours, draw: d.draw === undefined ? null : d.draw, current: null, action: 'hold', value: null, reason: t.reason || d.error || '' };
      if (inHours === null || d.error || !entry) return { ...out, reason: out.reason || 'That setting is not available' };
      const r = await deps.readCurrent(entry);
      if (!r || r.error || r.value === undefined || r.value === null) return { ...out, reason: `Could not read ${entry.label}${r && r.error ? ': ' + r.error : ''}` };
      const choice = inHours ? decide(def, d.draw, r.value) : decideOutside(def, r.value);
      return { ...out, current: Number(r.value), action: choice.action, value: choice.value === undefined ? null : choice.value, reason: choice.reason, target: `${entry.label} (${entry.device})`, unit: entry.unit || '' };
    }
    const res = evaluateConditions(def, metrics, nowMs, false);
    const branch = res.met === null ? null : (res.met ? 'then' : 'else');
    const steps = [];
    for (const step of branch ? (def[branch] || []) : []) {
      const entry = findTarget(catalog, step);
      if (!entry) {
        steps.push({ target: step.target.entity, wanted: wantedText(step), error: 'not available' });
        continue;
      }
      const cur = await currentOf(entry, step, def, metrics, nowMs);
      steps.push({ target: labelOf(entry, step), wanted: wantedText(step), current: cur.known ? cur.value : null, wouldSend: !matches(step, cur) });
    }
    return { met: res.met, parts: res.parts, branch, steps, forSeconds: def.for_s, inHours: res.hours ? res.hours.met : null };
  }

  /** How an automation is doing, for the page: its branch, a note, and whether it is waiting out `for_s`. */
  const status = id => {
    const s = states.get(id);
    if (!s) return null;
    if (s.kind === 'limit') return { kind: 'limit', note: s.note, draw: s.draw, current: s.current, inHours: s.inHours };
    return { active: s.active, branch: s.branch, note: s.note, pending: !!s.trueSince && !s.active, parts: s.parts || [], inHours: s.inHours === undefined ? null : s.inHours };
  };
  const reset = () => states.clear();
  return { tick, dryRun, status, reset };
}

module.exports = { createEngine, MAX_TRIES, VERIFY_DEVICE_MS, VERIFY_METRIC_MS, CONFIRM_METRIC_MS };
