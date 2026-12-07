'use strict';
const checks = require('./_checks');
/**
 * LuxPower profiles: the two "function enable" registers (holding 110 and 179) as one on/off reading per flag, and
 * Take load together, AC coupling and the AC coupling limits as settings that can be changed.
 *
 * The 24 V GETA 3.6 kW profile gets Take load together, the flags its register table names for registers 110 and 179,
 * and AC coupling (179 bit 11, set on the owner's unit). It has no AC coupling limits (docs/luxpower/README.md).
 */
const assert = require('assert');
const path = require('path');
process.env.LOG_TO_FILE = 'false';
const { decodeLuxpowerMetrics } = require('../modules/dongle');
const { dongleProfileEntities } = require('../modules/entityCatalog');
const settings = require('../modules/dongle/luxpowerSettings');

const load = f => require(path.join(__dirname, '..', 'profiles', 'dongles', f));
const main = load('luxpower-geta.json'), small = load('luxpower-geta-3k6-24v.json');

// A transport holding one fake register map, recording writes (LuxPower words are little-endian).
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
// Holding 19 says single-phase type 13: a GETA (bit 0 = phase, bits 1-4 = device type).
const GETA_WORD = 13 << 1;

(async () => {
  const cases = [
    ['main', main, 24, [['take_load_together_enabled', 110, 10], ['ac_coupling_enabled', 179, 11]]],
    ['3K6', small, 8, [['take_load_together_enabled', 110, 10], ['ac_coupling_enabled', 179, 11]]],
  ];
  for (const [label, profile, flagCount, switches] of cases) {
    // Every flag reading decodes its own bit of the word, under a unique key the picker can map.
    const flags = profile.metrics.filter(m => /^#b\d+$/.test(m.key_suffix || ''));
    assert.equal(flags.length, flagCount, `${label}: one reading per flag`);
    const mappings = Object.fromEntries(flags.map(m => [m.name, `holding:${m.register}${m.key_suffix}`]));
    const word110 = (1 << 10) | (1 << 14), word179 = (1 << 11) | (1 << 0);
    const { metrics } = decodeLuxpowerMetrics(profile, { name: 'Lux', mappings }, { 'holding:110': word110, 'holding:179': word179 });
    assert.equal(metrics.take_load_together_flag, 1, `${label}: take load together on`);
    assert.equal(metrics.green_mode_flag, 1);
    assert.equal(metrics.eco_mode_flag, 0);
    assert.equal(metrics.ac_coupling_flag, 1, `${label}: AC coupling on`);
    if (label === 'main') {
      assert.equal(metrics.ac_ct_direction_reversed_flag, 1);
      assert.equal(metrics.on_grid_always_on_flag, 0);
    } else {
      assert.equal(metrics.ac_ct_direction_reversed_flag, undefined, 'the 3K6 shows only the bits its register table names');
      assert.equal(metrics.battery_charge_control_by_voltage_flag, 0);
    }
    const ids = dongleProfileEntities(profile).map(e => e.id);
    assert.equal(new Set(ids).size, ids.length, `${label}: every catalog entry has its own id`);
    for (const key of Object.values(mappings)) assert.ok(ids.includes(key), `${label}: ${key} can be picked`);

    // The two switches change their own bit only, after reading the current value, and read it back.
    for (const [name, register, bit] of switches) {
      const control = profile.geta_controls.find(c => c.name === name);
      assert.ok(control, `${label}: ${name} is a control`);
      const holding = { 19: GETA_WORD, [register]: 0b1010000010000000 & ~(1 << bit) };
      const before = holding[register];
      const t = fakeTransport(holding);
      const result = await settings.change(t, control, false, true);
      assert.equal(result.success, true, `${label}: ${name} changed (${result.error || ''})`);
      assert.deepEqual(t.writes, [[register, before | (1 << bit)]], `${label}: ${name} sets only bit ${bit}`);
      const stale = await settings.change(fakeTransport({ 19: GETA_WORD, [register]: before }), control, true, false);
      assert.equal(stale.success, false, `${label}: refused when the page's value is out of date`);
    }
  }

  // The AC coupling limits (main profile only: the 3K6 profile doesn't read those registers, and their voltage
  // ranges are for 48 V batteries).
  const limit = name => main.geta_controls.find(c => c.name === name);
  for (const name of ['ac_couple_start_soc_limit', 'ac_couple_end_soc_limit', 'ac_couple_start_voltage_limit', 'ac_couple_end_voltage_limit']) {
    assert.ok(limit(name), name);
    assert.ok(!small.geta_controls.some(c => c.name === name), `${name} not offered on the 3K6`);
  }
  const t = fakeTransport({ 19: GETA_WORD, 222: 480 });
  const volts = await settings.change(t, limit('ac_couple_start_voltage_limit'), 48, 50.5);
  assert.equal(volts.success, true, volts.error);
  assert.deepEqual(t.writes, [[222, 505]], 'written in 0.1 V');
  assert.throws(() => settings.encode(limit('ac_couple_start_voltage_limit'), 60), /between 40 and 59.5/);
  assert.throws(() => settings.encode(limit('ac_couple_end_soc_limit'), 101), /between 0 and 100/);

  console.log('ok - function-enable flags readable one by one; Take load together, AC coupling and its limits changeable');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
