'use strict';
const checks = require('./_checks');
/**
 * "Keep … under" steps (definition.js checkKeepUnder, engine.js keepUnderStep), first: the owner's example, "when the
 * solar forecast is at or below 5 kWh, turn grid charging on and keep the grid draw under 2,000 W":
 * - the setting is turned down while the reading is over, back up once it is 10% under, never past its range;
 * - when the conditions stop holding it goes back to its normal value once, and is then left alone;
 * - a missing reading stops the steering only (the other actions still run), and the page is told;
 * - the setting is read from the inverter only when a change may be needed.
 *
 * Then "lower by" and "raise by" steps (definition.js checkAdjust, engine.js adjustStep), and a grid limit made from them:
 *
 *   When grid_power is above 2,500 W → lower the charging current by 20 A, not below 0 A, every 60 s
 *   Otherwise                        → raise it by 10 A, not above 100 A, every 60 s, only while grid_power is below 2,300 W
 *
 * - over the limit the setting goes down a step at most once per interval, never below its limit, and the page is told
 *   when it is at its lowest while the draw is still over;
 * - under 2,300 W it goes back up a step at a time; between 2,300 and 2,500 W nothing moves;
 * - an old or missing reading changes nothing; a failed change backs off and alerts once; changes are not announced;
 * - the inverter is not read on every check while the setting is at its limit;
 * - outside the active hours the "otherwise" side applies, so the setting climbs back to normal.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-steering-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
const database = require('../modules/database');
database.initializeDatabase();
const { validateDefinition } = require('../modules/automations/definition');
const { createEngine, VERIFY_DEVICE_MS } = require('../modules/automations/engine');
const store = require('../modules/automations/store');

let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`ok - ${name}`); }

const T0 = new Date(2026, 10, 24, 18, 0, 0).getTime();   // a Tuesday, 18:00 local time
const CATALOG = [
  { key: 'device|Lux|ac_charge_battery_current', source: 'device', device: 'Lux', entity: 'ac_charge_battery_current', label: 'Max grid charging current', kind: 'number', ops: ['set', 'lower', 'raise'], min: 0, max: 140, step: 1, unit: 'A', metric: '', deviceKind: 'dongle' },
  { key: 'device|Lux|grid_charge', source: 'device', device: 'Lux', entity: 'grid_charge', label: 'Grid charge', kind: 'switch', ops: ['on', 'off'], metric: '', deviceKind: 'dongle' },
];
CATALOG[0].ops.push('keep_under');
const charging = { source: 'device', device: 'Lux', entity: 'grid_charge' };
const keep = over => ({ target: amps, op: 'keep_under', metric: 'grid_power', max: 2000, low: 0, high: 100, ...over });
const lowSolar = over => ({ name: 'Low solar: charge from the grid, under 2 kW', enabled: true, max_age_s: 900,
  when: [{ type: 'metric', metric: 'forecast_solar_today', operator: 'lte', value: 5 }],
  then: [{ target: charging, op: 'on' }, keep()], else: [{ target: charging, op: 'off' }], ...over });
const amps = { source: 'device', device: 'Lux', entity: 'ac_charge_battery_current' };
const lower = over => ({ target: amps, op: 'lower', by: 20, limit: 0, every_s: 60, ...over });
const raise = over => ({ target: amps, op: 'raise', by: 10, limit: 100, every_s: 60, only: { metric: 'grid_power', operator: 'lt', value: 2300 }, ...over });
const gridLimit = over => ({ name: 'Keep grid draw under 2,500 W', enabled: true, max_age_s: 120,
  when: [{ type: 'metric', metric: 'grid_power', operator: 'gt', value: 2500 }], then: [lower()], else: [raise()], ...over });

(async () => {
  await check('validation: a lower/raise step needs a step, a limit and an interval, and only a number setting has one', () => {
    const v = validateDefinition(gridLimit({ then: [lower({ by: '20', every_s: undefined })] }), CATALOG);
    assert.ok(v.ok, v.errors.join());
    assert.deepStrictEqual(v.def.then[0], { target: amps, op: 'lower', by: 20, limit: 0, every_s: 60 }, 'every 60 s by default');
    assert.deepStrictEqual(v.def.else[0].only, { metric: 'grid_power', operator: 'lt', value: 2300 });
    for (const [bad, re] of [
      [{ then: [lower({ by: 0 })] }, /how much to lower/],
      [{ then: [lower({ by: 2.5 })] }, /steps of 1/],
      [{ then: [lower({ by: 200 })] }, /whole range/],
      [{ then: [lower({ limit: 150 })] }, /lowest value must be between 0 and 140 A/],
      [{ then: [lower({ limit: '' })] }, /give the lowest value/],
      [{ else: [raise({ limit: undefined })] }, /give the highest value/],
      [{ then: [lower({ every_s: 10 })] }, /30 to 3600 seconds/],
      [{ then: [{ target: { source: 'device', device: 'Lux', entity: 'grid_charge' }, op: 'lower', by: 1, limit: 0 }] }, /Grid charge cannot be lowered a step at a time/],
      [{ else: [raise({ only: { metric: 'grid_power', operator: 'eq', value: 1 } })] }, /above or below/],
      [{ else: [raise({ only: { metric: '', operator: 'lt', value: 1 } })] }, /choose the reading/],
      [{ else: [raise({ only: { metric: 'grid_power', operator: 'lt', value: 'x' } })] }, /needs a number/],
    ]) {
      const r = validateDefinition(gridLimit(bad), CATALOG);
      assert.ok(!r.ok, JSON.stringify(bad)); assert.match(r.errors.join(' '), re);
    }
  });

  await check('keep under: defaults filled in, and every problem explained', () => {
    const v = validateDefinition(lowSolar(), CATALOG);
    assert.ok(v.ok, v.errors.join());
    assert.deepStrictEqual(v.def.then[1], { target: amps, op: 'keep_under', metric: 'grid_power', max: 2000, margin: 200, negative: false, low: 0, high: 100, step_down: 20, step_up: 5, every_s: 60 },
      'margin 10% of the limit, steps a fifth and a twentieth of the range, every 60 s');
    for (const [bad, re] of [
      [keep({ metric: '' }), /choose the reading/],
      [keep({ max: '' }), /value to keep the reading under/],
      [keep({ low: 100, high: 50 }), /lowest value must be below the normal value/],
      [keep({ high: 200 }), /normal value must be between 0 and 140 A/],
      [keep({ step_down: 2.5 }), /steps of 1/],
      [keep({ step_up: 500 }), /at most 100 A/],
      [keep({ margin: -1 }), /margin/],
      [keep({ every_s: 5 }), /30 to 3600/],
      [{ target: charging, op: 'keep_under', metric: 'grid_power', max: 1, low: 0, high: 1 }, /Grid charge cannot be turned down to keep a reading under a value/],
    ]) {
      const r = validateDefinition(lowSolar({ then: [bad] }), CATALOG);
      assert.ok(!r.ok, JSON.stringify(bad)); assert.match(r.errors.join(' '), re);
    }
  });

  function rigMany(defs, devices) {
    const r = { now: T0, metrics: {}, devices: { ...devices }, sent: [], reads: 0, runs: [], events: [] };
    const autos = defs.map((d, i) => { const v = validateDefinition(d, CATALOG); assert.ok(v.ok, v.errors.join()); return { id: i + 1, ...v.def, updated_at: 1 }; });
    r.engine = createEngine({
      now: () => r.now, getMetrics: () => r.metrics, catalog: () => CATALOG, list: () => autos, paused: () => false,
      readCurrent: async entry => { r.reads++; return { value: r.devices[entry.entity] }; },
      send: async (entry, step) => { r.sent.push([entry.entity, step.op === 'set' ? step.value : step.op]); r.devices[entry.entity] = step.op === 'set' ? step.value : step.op === 'on'; return { ok: true }; },
      logRun: x => r.runs.push(x), notify: (type, f) => r.events.push([type, f.subject]), error: (a, e) => { throw e; },
    });
    r.set = (name, v) => { r.metrics[name] = { value: v, timestamp: r.now }; };
    r.tick = async (seconds = 15) => { r.now += seconds * 1000; for (const m of Object.values(r.metrics)) m.timestamp = r.now; await r.engine.tick(); };
    return r;
  }

  await check('the owner\'s example: low solar turns grid charging on and keeps the grid draw under 2,000 W', async () => {
    const r = rigMany([lowSolar()], { grid_charge: false, ac_charge_battery_current: 100 });
    r.set('forecast_solar_today', 4.2); r.set('grid_power', 2600);
    await r.engine.tick();
    assert.deepStrictEqual(r.sent, [['grid_charge', 'on'], ['ac_charge_battery_current', 80]], 'grid charging on, and the charging current down a step');
    await r.tick(30);
    assert.strictEqual(r.sent.length, 2, 'waits 60 s for the reading to catch up');
    await r.tick(30);
    assert.deepStrictEqual(r.sent.slice(-1), [['ac_charge_battery_current', 60]]);
    r.set('grid_power', 1900);                               // under 2,000 but not 200 under: left alone
    const reads = r.reads;
    for (let i = 0; i < 8; i++) await r.tick(15);
    assert.strictEqual(r.sent.length, 3);
    assert.ok(r.reads - reads <= 1, 'the charging current is not read every 15 seconds');
    r.set('grid_power', 1500);
    await r.tick(15);
    assert.deepStrictEqual(r.sent.slice(-1), [['ac_charge_battery_current', 65]], 'room again: back up a step');
    assert.match(r.runs.slice(-1)[0].detail, /Raised from 60: grid_power 1500 \(keeping it under 2000\)/);

    // The house alone is over the limit: down to the lowest, and the page says so.
    r.set('grid_power', 3500);
    for (let i = 0; i < 6; i++) await r.tick(60);
    assert.strictEqual(r.devices.ac_charge_battery_current, 0);
    assert.match(r.engine.status(1).held, /Max grid charging current \(Lux\) is at its lowest \(0\) and grid_power is still over 2000/);

    // Sunny after all: grid charging off, and the charging current back to normal, once.
    r.set('forecast_solar_today', 9);
    const before = r.sent.length;
    await r.tick(15);
    assert.deepStrictEqual(r.sent.slice(before), [['ac_charge_battery_current', 100], ['grid_charge', 'off']]);
    assert.strictEqual(r.runs.find(x => x.wanted === '100').detail, 'Back to its normal value');
    r.devices.ac_charge_battery_current = 50;                // someone sets it by hand
    for (let i = 0; i < 30; i++) await r.tick(60);
    assert.strictEqual(r.devices.ac_charge_battery_current, 50, 'left alone after that');
    assert.ok(!r.events.some(e => e[0] === 'automation.failed'));
  });

  await check('keep under: a missing reading stops the steering only, and the reading can be negative for import', async () => {
    const r = rigMany([lowSolar({ then: [{ target: charging, op: 'on' }, keep({ negative: true })] })], { grid_charge: false, ac_charge_battery_current: 100 });
    r.set('forecast_solar_today', 3);
    await r.engine.tick();
    assert.deepStrictEqual(r.sent, [['grid_charge', 'on']], 'grid charging still turned on');
    assert.match(r.engine.status(1).held, /Not steering Max grid charging current: No reading for grid_power/);
    r.set('grid_power', -2600);                              // import shown as negative
    await r.tick(15);
    assert.deepStrictEqual(r.sent.slice(-1), [['ac_charge_battery_current', 80]]);
    assert.strictEqual(r.engine.status(1).held, '');
  });

  await check('keep under: test now says where it would take the setting', async () => {
    const r = rigMany([], { grid_charge: false, ac_charge_battery_current: 100 });
    r.set('forecast_solar_today', 3); r.set('grid_power', 2600);
    const def = validateDefinition(lowSolar(), CATALOG).def;
    const res = await r.engine.dryRun(def);
    assert.strictEqual(res.branch, 'then');
    assert.deepStrictEqual(res.steps[1], { target: 'Max grid charging current (Lux)', wanted: 'keep grid_power under 2000', current: 100, wouldSend: true, next: 80, unit: 'A', held: '' });
    r.set('forecast_solar_today', 8);
    const other = await r.engine.dryRun(def);
    assert.deepStrictEqual(other.steps.map(x => x.wanted), ['100', 'off'], 'otherwise: back to normal first, then grid charging off');
    assert.deepStrictEqual(r.sent, []);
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

  await check('over the limit: down a step per interval, never below the limit, and the page is told', async () => {
    const r = rig([gridLimit({ then: [lower({ by: 40 })] })]);
    r.grid(3200); await r.engine.tick();
    assert.deepStrictEqual(r.sent, [60]);
    for (let i = 0; i < 3; i++) await r.tick(15);          // 45 s: still within the 60 s interval
    assert.deepStrictEqual(r.sent, [60], 'waits for the change to take effect');
    await r.tick(15);
    assert.deepStrictEqual(r.sent, [60, 20]);
    await r.tick(60); await r.tick(60);
    assert.deepStrictEqual(r.sent, [60, 20, 0], 'not below its limit');
    assert.match(r.engine.status(1).held, /Max grid charging current \(Lux\) is at its lowest \(0\) and the conditions still hold/);
    assert.deepStrictEqual(r.runs.map(x => [x.branch, x.wanted, x.outcome, x.detail]), [['then', '60', 'done', 'Lowered from 100'], ['then', '20', 'done', 'Lowered from 60'], ['then', '0', 'done', 'Lowered from 20']]);
    assert.ok(!r.events.length, 'changes are logged, not announced');
  });

  await check('room under the limit: back up a step at a time; inside the gap nothing moves', async () => {
    const r = rig([gridLimit()]);
    r.setting = 70;
    r.grid(2400); await r.engine.tick();
    for (let i = 0; i < 8; i++) await r.tick(60);
    assert.deepStrictEqual(r.sent, [], 'between 2,300 and 2,500 W: left alone');
    assert.strictEqual(r.reads, 0, 'and the inverter is not even read');
    r.grid(1500);
    for (let i = 0; i < 8; i++) await r.tick(60);
    assert.deepStrictEqual(r.sent, [80, 90, 100], 'up to its normal value and no further');
    assert.strictEqual(r.engine.status(1).held, '', 'at its highest is normal: nothing to say');
  });

  await check('the inverter is not read on every check while the setting is at its limit', async () => {
    const r = rig([gridLimit()]);
    r.grid(1500); await r.engine.tick();
    assert.strictEqual(r.reads, 1);
    for (let i = 0; i < 10; i++) await r.tick(15);
    assert.strictEqual(r.reads, 1, 'at its normal value: looked at again later');
    await r.tick(VERIFY_DEVICE_MS / 1000);
    assert.strictEqual(r.reads, 2, 'read again after five minutes, in case someone changed it');
    r.grid(2700); await r.tick(15);
    assert.strictEqual(r.reads, 3, 'over the limit: the other side, read at once');
    assert.deepStrictEqual(r.sent, [80]);
  });

  await check('an old reading changes nothing; a failed change backs off and alerts once', async () => {
    const r = rig([gridLimit()]);
    r.metrics.grid_power = { value: 4000, timestamp: T0 - 3600000 };
    await r.engine.tick();
    assert.deepStrictEqual(r.sent, []);
    assert.match(r.engine.status(1).note, /not updated/);
    r.grid(4000); r.sendFails = 2;
    await r.engine.tick();
    assert.deepStrictEqual(r.sent, [80]);
    assert.deepStrictEqual(r.events, [['automation.failed', '1']]);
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

  await check('outside the active hours the "otherwise" side applies: the setting climbs back to normal', async () => {
    const r = rig([gridLimit({ window: { from: '19:00', to: '22:00' }, else: [raise({ only: undefined })] })]);   // it is 18:00
    r.setting = 30;
    r.grid(4000); await r.engine.tick();
    assert.deepStrictEqual(r.sent, [40], 'outside the hours: going back up, whatever the draw');
    assert.strictEqual(r.engine.status(1).inHours, false);
    for (let i = 0; i < 6; i++) await r.tick(60);
    assert.deepStrictEqual(r.sent, [40, 50, 60, 70, 80, 90, 100]);
    await r.tick(3600 - 360);                                         // 19:00: the hours begin
    assert.deepStrictEqual(r.sent.slice(-1), [80], 'inside the hours it lowers again');
  });

  await check('test now: says where each step would take the setting, and sends nothing', async () => {
    const r = rig([]);
    const def = validateDefinition(gridLimit(), CATALOG).def;
    r.grid(3000);
    let res = await r.engine.dryRun(def);
    assert.strictEqual(res.branch, 'then');
    assert.deepStrictEqual(res.steps[0], { target: 'Max grid charging current (Lux)', wanted: 'lower by 20 (not below 0)', current: 100, wouldSend: true, next: 80, unit: 'A', held: '' });
    r.grid(2400);
    res = await r.engine.dryRun(def);
    assert.strictEqual(res.branch, 'else');
    assert.strictEqual(res.steps[0].wouldSend, false);
    assert.strictEqual(res.steps[0].held, 'grid_power is not below 2300');
    r.grid(1000);
    assert.strictEqual((await r.engine.dryRun(def)).steps[0].held, 'already at its limit');
    assert.deepStrictEqual(r.sent, []);
  });

  await check('storage: a grid limit is saved and comes back as it was', () => {
    const def = validateDefinition(gridLimit({ window: { from: '17:00', to: '22:00', days: [1, 2] } }), CATALOG).def;
    const a = store.create(def, 'admin');
    const back = store.get(a.id);
    assert.deepStrictEqual(back.else, def.else);
    assert.deepStrictEqual(back.window, { from: '17:00', to: '22:00', days: [1, 2] });
    assert.ok(validateDefinition(back, CATALOG).ok, 'what was saved validates again (as the editor sends it back)');
  });

  checks.done(passed);
})().catch(e => { console.error(e); process.exit(1); });
