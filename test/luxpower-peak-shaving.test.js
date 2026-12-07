'use strict';
const checks = require('./_checks');
/**
 * Grid peak shaving on the generic LuxPower profile (luxpower-geta.json): on/off (179 bit 7), the most the grid supplies
 * (206, 0.1 kW), the battery level it stops at (207) and two time windows (209-212).
 * - each change writes only its own bit or register, after the identity and current-value checks;
 * - 2.5 kW is written as 25 (0.1 kW), and the range is 0 to 25.5 kW;
 * - window times are hour in the low byte, minute in the high byte, as the other LuxPower windows;
 * - the 24 V GETA profile has none of it (the GETA app does not offer peak shaving).
 */
const assert = require('assert');
const path = require('path');
process.env.LOG_TO_FILE = 'false';
const { decodeLuxpowerMetrics } = require('../modules/dongle');
const settings = require('../modules/dongle/luxpowerSettings');

const load = f => require(path.join(__dirname, '..', 'profiles', 'dongles', f));
const main = load('luxpower-geta.json'), small = load('luxpower-geta-3k6-24v.json');
const control = name => main.geta_controls.find(c => c.name === name);

function fakeTransport(holding) {
  const writes = [];
  return {
    writes,
    async readRegisters(start, count) {
      const b = Buffer.alloc(count * 2);
      for (let i = 0; i < count; i++) b.writeUInt16LE(holding[start + i] || 0, i * 2);
      return b;
    },
    async writeRegister(address, value) { writes.push([address, value]); holding[address] = value; },
  };
}
// Holding 19: a single-phase hybrid (bit 0 = phase, bits 1-4 = device type). The generic controls take any LuxPower identity.
const HYBRID_WORD = (6 << 1) | 1;

(async () => {
  // On/off: bit 7 of 179 only; AC coupling (bit 11) and on-grid always on (bit 15) are kept.
  let t = fakeTransport({ 19: HYBRID_WORD, 179: 0x8800 });
  let r = await settings.change(t, control('grid_peak_shaving_enabled'), false, true);
  assert.strictEqual(r.success, true, r.error);
  assert.deepStrictEqual(t.writes, [[179, 0x8880]], 'only bit 7 is set');
  r = await settings.change(fakeTransport({ 19: HYBRID_WORD, 179: 0x8880 }), control('grid_peak_shaving_enabled'), false, false);
  assert.strictEqual(r.success, false, 'refused when the page\'s value is out of date');

  // The power: 0.1 kW.
  t = fakeTransport({ 19: HYBRID_WORD, 206: 50 });
  r = await settings.change(t, control('grid_peak_shaving_power_limit'), 5, 2.5);
  assert.strictEqual(r.success, true, r.error);
  assert.deepStrictEqual(t.writes, [[206, 25]], '2.5 kW is written as 25');
  assert.throws(() => settings.encode(control('grid_peak_shaving_power_limit'), 26), /between 0 and 25.5/);
  assert.strictEqual(decodeLuxpowerMetrics(main, { name: 'Lux', mappings: { grid_peak_shaving_power: 'holding:0x00CE' } }, { 'holding:206': 25 }).metrics.grid_peak_shaving_power, 2.5,
    'the reading shows the same value');

  // The battery level it stops at.
  t = fakeTransport({ 19: HYBRID_WORD, 207: 20 });
  r = await settings.change(t, control('grid_peak_shaving_stop_soc'), 20, 35);
  assert.strictEqual(r.success, true, r.error);
  assert.deepStrictEqual(t.writes, [[207, 35]]);

  // The windows: hour in the low byte, minute in the high byte.
  t = fakeTransport({ 19: HYBRID_WORD, 209: 0 });
  r = await settings.change(t, control('grid_peak_shaving_start_time'), '00:00', '17:30');
  assert.strictEqual(r.success, true, r.error);
  assert.deepStrictEqual(t.writes, [[209, 17 | (30 << 8)]]);
  for (const [name, reg] of [['grid_peak_shaving_end_time', 0x00D2], ['grid_peak_shaving_start_time_2', 0x00D3], ['grid_peak_shaving_end_time_2', 0x00D4]]) {
    assert.strictEqual(control(name).register, '0x' + reg.toString(16).toUpperCase().padStart(4, '0'), name);
    assert.strictEqual(control(name).kind, 'time');
  }

  // Every one is marked untried on hardware, has help text, and is for the generic profile only.
  for (const c of main.geta_controls.filter(x => /peak_shaving/.test(x.name))) {
    assert.strictEqual(c.hardware_verified, false, c.name);
    assert.strictEqual(c.family, 'luxpower', c.name);
    assert.ok(c.description, c.name);
  }
  assert.strictEqual(main.geta_controls.filter(x => /peak_shaving/.test(x.name)).length, 7);
  assert.ok(!small.geta_controls.some(c => /peak_shaving/.test(c.name)), 'not on the 24 V GETA');
  assert.ok(!small.metrics.some(m => /peak_shaving/.test(m.name)));

  console.log('ok - grid peak shaving: on/off, power limit, stop level and windows, each writing only its own part');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
