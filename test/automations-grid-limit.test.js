'use strict';
const checks = require('./_checks');
/**
 * "Keep grid draw under X" automations (modules/automations/limit.js and the engine's runLimit):
 * - validation explains every problem, and only a number setting of an inverter or battery can be steered;
 * - over the limit the setting goes down a step, at most once per interval, never below its lowest value;
 * - with room under the limit (less the margin) it goes back up a step at a time, never above its normal value;
 * - an old or missing reading changes nothing; a failed change backs off and alerts once;
 * - the inverter is not read on every check while nothing needs to change;
 * - outside its active hours the setting goes back to its normal value, once.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-grid-limit-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
const database = require('../modules/database');
database.initializeDatabase();
const { validateDefinition } = require('../modules/automations/definition');
const { decide, drawOf, decideOutside } = require('../modules/automations/limit');
const { createEngine, VERIFY_DEVICE_MS } = require('../modules/automations/engine');
const store = require('../modules/automations/store');

let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`ok - ${name}`); }

const T0 = new Date(2026, 10, 24, 18, 0, 0).getTime();   // a Tuesday, 18:00 local time
const CATALOG = [
  { key: 'device|Lux|ac_charge_battery_current', source: 'device', device: 'Lux', entity: 'ac_charge_battery_current', label: 'Max grid charging current', kind: 'number', ops: ['set'], min: 0, max: 140, step: 1, unit: 'A', metric: '', deviceKind: 'dongle' },
  { key: 'device|Lux|grid_charge', source: 'device', device: 'Lux', entity: 'grid_charge', label: 'Grid charge', kind: 'switch', ops: ['on', 'off'], metric: '', deviceKind: 'dongle' },
  { key: 'tuya|Geyser|relay', source: 'tuya', device: 'Geyser', entity: 'relay', label: 'relay', kind: 'value', ops: ['on', 'off', 'set'], metric: 'relay' },
];
const amps = { source: 'device', device: 'Lux', entity: 'ac_charge_battery_current' };
const base = over => ({ type: 'limit', name: 'Grid under 2.5 kW', enabled: true, metric: 'grid_power', limit_w: 2500, target: amps, low: 0, high: 100, step_down: 20, step_up: 10, ...over });

(async () => {
  await check('validation: cleans a definition and explains every problem', () => {
    const v = validateDefinition(base({ limit_w: '2500', window: { from: '17:00', to: '22:00', days: [1, 2, 3, 4, 5, 6, 0] } }), CATALOG);
    assert.ok(v.ok, v.errors.join());
    assert.deepStrictEqual(v.def, { type: 'limit', name: 'Grid under 2.5 kW', enabled: true, negative_is_import: false, metric: 'grid_power', limit_w: 2500, margin_w: 200,
      interval_s: 60, max_age_s: 120, window: { from: '17:00', to: '22:00' }, target: amps, low: 0, high: 100, step_down: 20, step_up: 10 }, 'defaults filled in; every day = no day list');
    for (const [bad, re] of [
      [base({ target: { source: 'device', device: 'Lux', entity: 'grid_charge' } }), /not a number setting/],
      [base({ target: { source: 'tuya', device: 'Geyser', entity: 'relay' } }), /not a number setting/],
      [base({ target: { source: 'device', device: 'Lux', entity: 'nope' } }), /Choose the setting/],
      [base({ low: 100, high: 50 }), /lowest value must be below/],
      [base({ high: 200 }), /0 to 140 A/],
      [base({ step_down: 2.5 }), /steps of 1/],
      [base({ step_up: 0 }), /above 0/],
      [base({ step_down: 150 }), /at most 100/],
      [base({ margin_w: 2500 }), /margin/],
      [base({ limit_w: -1 }), /watts above 0/],
      [base({ metric: '' }), /grid power reading/],
      [base({ interval_s: 5 }), /30 to 3600/],
      [base({ window: { from: '25:00', to: '06:00' } }), /times like/],
      [base({ window: { from: '06:00', to: '06:00' } }), /the same/],
    ]) {
      const r = validateDefinition(bad, CATALOG);
      assert.ok(!r.ok, JSON.stringify(bad)); assert.match(r.errors.join(' '), re);
    }
  });

  await check('deciding: down a step over the limit, up a step with room, never past the ends', () => {
    const def = validateDefinition(base({ step_down: 30 }), CATALOG).def;
    assert.deepStrictEqual([decide(def, 2600, 100).action, decide(def, 2600, 100).value], ['lower', 70]);
    assert.strictEqual(decide(def, 2600, 20).value, 0, 'not below the lowest value');
    assert.strictEqual(decide(def, 2600, 0).action, 'hold');
    assert.match(decide(def, 2600, 0).reason, /already at its lowest/);
    assert.deepStrictEqual([decide(def, 2000, 70).action, decide(def, 2000, 70).value], ['raise', 80], 'under 2,300 W: back up');
    assert.strictEqual(decide(def, 2000, 95).value, 100, 'not above the normal value');
    assert.strictEqual(decide(def, 2000, 100).action, 'hold');
    assert.strictEqual(decide(def, 2400, 70).action, 'hold', 'between 2,300 and 2,500 W: left alone');
    assert.deepStrictEqual([decide(def, 1000, 120).action, decide(def, 1000, 120).value], ['lower', 100], 'above its normal value: back to it');
    assert.strictEqual(decide(def, 2600, 'n/a').action, 'hold');
    assert.deepStrictEqual(decideOutside({ ...def, window: { from: '17:00', to: '22:00' } }, 40), { action: 'raise', value: 100, reason: 'Outside its hours (17:00–22:00): back to the normal value' });
    assert.strictEqual(decideOutside(def, 100).action, 'hold');
  });

  await check('the reading: old, missing, not a number, or negative for import', () => {
    const def = validateDefinition(base(), CATALOG).def;
    assert.strictEqual(drawOf(def, { grid_power: { value: 2600, timestamp: T0 - 10000 } }, T0).draw, 2600);
    assert.match(drawOf(def, { grid_power: { value: 2600, timestamp: T0 - 600000 } }, T0).error, /not updated for 10 min/);
    assert.match(drawOf(def, {}, T0).error, /No reading/);
    assert.match(drawOf(def, { grid_power: { value: 'n/a', timestamp: T0 } }, T0).error, /not a usable number/);
    assert.strictEqual(drawOf({ ...def, negative_is_import: true }, { grid_power: { value: -2600, timestamp: T0 } }, T0).draw, 2600);
  });

  // ── the engine on a fake clock with a fake inverter ──
  function rig(defs) {
    const r = { now: T0, metrics: {}, setting: 100, sent: [], reads: 0, runs: [], events: [], sendFails: 0, autos: [] };
    r.autos = defs.map((d, i) => { const v = validateDefinition(d, CATALOG); assert.ok(v.ok, v.errors.join()); return { id: i + 1, ...v.def, updated_at: 1 }; });
    r.engine = createEngine({
      now: () => r.now, getMetrics: () => r.metrics, catalog: () => CATALOG, list: () => r.autos, paused: () => false,
      readCurrent: async () => { r.reads++; return { value: r.setting }; },
      send: async (entry, step) => {
        r.sent.push(step.value);
        if (r.sendFails > 0) { r.sendFails--; return { ok: false, error: 'timeout' }; }
        r.setting = step.value;
        return { ok: true };
      },
      logRun: x => r.runs.push(x), notify: (type, f) => r.events.push([type, f.subject]), error: (a, e) => { throw e; },
    });
    r.grid = w => { r.metrics.grid_power = { value: w, timestamp: r.now }; };
    r.tick = async (seconds = 15) => { r.now += seconds * 1000; if (r.metrics.grid_power) r.metrics.grid_power.timestamp = r.now; await r.engine.tick(); };
    return r;
  }

  await check('engine: steps down while over the limit, one change per interval, then holds at the lowest', async () => {
    const r = rig([base({ step_down: 40 })]);
    r.grid(3200); await r.engine.tick();
    assert.deepStrictEqual(r.sent, [60]);
    for (let i = 0; i < 3; i++) await r.tick(15);          // 45 s: still within the 60 s interval
    assert.deepStrictEqual(r.sent, [60], 'waits for the change to take effect');
    await r.tick(15);
    assert.deepStrictEqual(r.sent, [60, 20]);
    await r.tick(60); await r.tick(60);
    assert.deepStrictEqual(r.sent, [60, 20, 0], 'not below the lowest value');
    assert.match(r.engine.status(1).note, /already at its lowest/);
    assert.deepStrictEqual(r.runs.map(x => [x.branch, x.wanted, x.outcome]), [['lower', '60', 'done'], ['lower', '20', 'done'], ['lower', '0', 'done']]);
    assert.match(r.runs[0].detail, /Grid draw 3,200 W, over the 2,500 W limit/);
    assert.ok(!r.events.length, 'changes are logged, not announced');
  });

  await check('engine: goes back up a step at a time once there is room, and stops at its normal value', async () => {
    const r = rig([base()]);
    r.setting = 70;
    r.grid(2400); await r.engine.tick();
    assert.deepStrictEqual(r.sent, [], 'inside the margin: left alone');
    r.grid(1500);
    for (let i = 0; i < 8; i++) await r.tick(60);
    assert.deepStrictEqual(r.sent, [80, 90, 100]);
    assert.strictEqual(r.engine.status(1).current, 100);
    assert.strictEqual(r.engine.status(1).draw, 1500);
  });

  await check('engine: the inverter is not read on every check while nothing needs to change', async () => {
    const r = rig([base()]);
    r.grid(2400); await r.engine.tick();
    assert.strictEqual(r.reads, 1);
    for (let i = 0; i < 10; i++) await r.tick(15);
    assert.strictEqual(r.reads, 1, 'the value read 150 s ago still says "hold"');
    await r.tick(VERIFY_DEVICE_MS / 1000);
    assert.strictEqual(r.reads, 2, 'read again after five minutes, in case someone changed it');
    r.grid(2700); await r.tick(15);
    assert.strictEqual(r.reads, 3, 'over the limit: read before changing');
    assert.deepStrictEqual(r.sent, [80]);
  });

  await check('engine: an old reading changes nothing; a failed change backs off and alerts once', async () => {
    const r = rig([base()]);
    r.metrics.grid_power = { value: 4000, timestamp: T0 - 3600000 };
    await r.engine.tick();
    assert.deepStrictEqual(r.sent, []);
    assert.match(r.engine.status(1).note, /not updated/);
    r.grid(4000); r.sendFails = 2;
    await r.engine.tick();
    assert.deepStrictEqual(r.sent, [80]);
    assert.deepStrictEqual(r.events, [['automation.failed', '1']]);
    assert.match(r.engine.status(1).note, /The last change failed: timeout/);
    await r.tick(30);
    assert.strictEqual(r.sent.length, 1, 'waits a minute after a failure');
    await r.tick(30);
    assert.strictEqual(r.sent.length, 2, 'then tries again, reading the setting first');
    assert.strictEqual(r.events.length, 1, 'the second failure is not announced again');
    await r.tick(120);
    assert.deepStrictEqual(r.sent, [80, 80, 80]);
    assert.strictEqual(r.setting, 80);
    assert.deepStrictEqual(r.runs.map(x => x.outcome), ['failed', 'failed', 'done']);
  });

  await check('engine: outside its hours the setting goes back to normal once and is left alone', async () => {
    const r = rig([base({ window: { from: '19:00', to: '22:00' } })]);   // it is 18:00
    r.setting = 30;
    r.grid(4000); await r.engine.tick();
    assert.deepStrictEqual(r.sent, [100], 'outside the hours: back to the normal value, whatever the draw');
    assert.strictEqual(r.engine.status(1).inHours, false);
    const reads = r.reads;
    for (let i = 0; i < 10; i++) await r.tick(15);
    assert.strictEqual(r.reads, reads, 'and then left alone');
    await r.tick(3600 - 150);                                         // 19:00: the hours begin
    assert.deepStrictEqual(r.sent, [100, 80], 'inside the hours it steers again');
    assert.strictEqual(r.engine.status(1).inHours, true);
  });

  await check('engine: active hours across midnight; an unset clock changes nothing', async () => {
    const r = rig([base({ window: { from: '22:00', to: '06:00' } })]);
    r.now = new Date(2026, 10, 25, 2, 0, 0).getTime();
    r.grid(4000); await r.engine.tick();
    assert.deepStrictEqual(r.sent, [80], '02:00 is inside 22:00–06:00');
    const u = rig([base({ window: { from: '22:00', to: '06:00' } })]);
    u.now = 1000; u.grid(4000); await u.engine.tick();
    assert.deepStrictEqual(u.sent, []);
    assert.match(u.engine.status(1).note, /clock has not been set/);
  });

  await check('test now: says what it would do and sends nothing', async () => {
    const r = rig([]);
    r.grid(3000);
    const def = validateDefinition(base(), CATALOG).def;
    const res = await r.engine.dryRun(def);
    assert.deepStrictEqual({ ...res, reason: undefined }, { kind: 'limit', inHours: true, draw: 3000, current: 100, action: 'lower', value: 80, reason: undefined, target: 'Max grid charging current (Lux)', unit: 'A' });
    assert.deepStrictEqual(r.sent, []);
    r.metrics = {};
    assert.match((await r.engine.dryRun(def)).reason, /No reading/);
  });

  await check('storage: a grid limit is saved and listed with its kind', () => {
    const def = validateDefinition(base({ window: { from: '17:00', to: '22:00', days: [1, 2] } }), CATALOG).def;
    const a = store.create(def, 'admin');
    const back = store.get(a.id);
    assert.strictEqual(back.type, 'limit');
    assert.deepStrictEqual(back.window, { from: '17:00', to: '22:00', days: [1, 2] });
    assert.strictEqual(back.limit_w, 2500);
    assert.ok(validateDefinition(back, CATALOG).ok, 'what was saved validates again (as the editor sends it back)');
  });

  checks.done(passed);
})().catch(e => { console.error(e); process.exit(1); });
