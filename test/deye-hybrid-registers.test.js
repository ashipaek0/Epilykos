'use strict';
/**
 * The corrected Deye hybrid profiles: the same inverter gives the same readings by cable and by stick, and mappings
 * saved with the old addresses follow their reading to the right register, once.
 */
const checks = require('./_checks');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-deye-hybrid-')));
const db = require('../modules/database');
db.initializeDatabase();
const modbus = require('../modules/modbus'), dongle = require('../modules/dongle');
const { readRegisters } = require('../modules/modbusDecode');
const { moveSavedMappings } = require('../modules/profileMoves');

const regs = { 76: 31, 77: 4, 79: 5001, 84: 122, 90: 1455, 91: 1382, 108: 187, 109: 3105, 150: 2301, 154: 2300, 167: 9999, 168: 9999, 169: -40, 175: 9999,
  178: 820, 182: 950, 183: 5312, 184: 76, 186: 900, 187: 750, 188: 9999, 190: 1500, 191: 2825, 192: 9999, 193: 5002 };
const word = a => (regs[a] || 0) & 0xFFFF;

(async () => {
  modbus.loadProfiles();
  const wired = modbus.getProfileById('Deye Inverter'), stick = dongle.getProfileById('deye-hybrid');
  const { values: w } = await readRegisters({ readHoldingRegisters: async (a, n) => ({ data: Array.from({ length: n }, (_, i) => word(a + i)) }) }, wired.registers, wired);
  assert.equal(w.grid_frequency, 50.01); assert.equal(w.inverter_frequency, 50.02);
  assert.equal(w.inverter_voltage, 230); assert.equal(w.grid_import_power, -40); assert.equal(w.load_power, 820);
  assert.equal(w.pv_power, 900); assert.equal(w.pv2_power, 750);
  assert.equal(w.inverter_temp, 45.5); assert.equal(w.radiator_temp, 38.2); assert.equal(w.battery_temp, -5);
  assert.equal(w.battery_soc, 76); assert.equal(w.battery_voltage, 53.12); assert.equal(w.battery_power, -1500, 'discharging is negative, as on the stick'); assert.equal(w.battery_current, -28.25);

  // pollInstance needs the ranges startDonglePolling works out; one long range is enough here.
  const profile = { ...stick, poll_ranges: [{ start: 60, count: 140 }] };
  await dongle.pollInstance({ name: 'S', prefix: 's_' }, { readRegisters: async (a, n) => { const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeUInt16BE(word(a + i), i * 2); return b; } }, profile);
  db.flushMetrics();
  const s = Object.fromEntries(db.getDb().prepare("SELECT metric, value FROM latest_metrics WHERE metric LIKE 's\\_%' ESCAPE '\\'").all().map(r => [r.metric.slice(2), r.value]));
  assert.deepEqual(s, { solar_power: 900, pv2_power: 750, solar_voltage: 310.5, grid_power: -40, load_power: 820, inverter_temperature: 38.2, battery_soc: 76,
    battery_power: -1500, battery_voltage: 53.12, battery_current: -28.25, daily_solar: 18.7, daily_consumption: 12.2, daily_grid_import: 3.1, daily_grid_export: 0.4 });

  // An address is never both an old place and a current one: that is what makes moving a saved mapping safe to repeat.
  for (const [p, now] of [[wired, wired.registers.map(r => r.address)], [stick, stick.metrics.map(m => Number(m.register))]]) {
    for (const [from, to] of Object.entries(p.moved)) { assert.ok(!now.includes(Number(from)), `${from} has no new meaning`); assert.ok(now.includes(Number(to))); }
  }

  const other = { name: 'Other', profile: 'Growatt-SPF-5000', mappings: { x: '167' } };
  db.setConfig('modbus_devices', JSON.stringify([{ name: 'D', profile: 'Deye Inverter', mappings: { my_load: '175', volts: '183', hz: '192', bus: '177' } }, { name: 'None', profile: 'Deye Inverter' }, other]));
  db.setConfig('dongle_config', JSON.stringify([{ name: 'S', profile: 'deye-hybrid', mappings: { soc: '0x0100', load: '0x0070', pv: '0x006D', gone: '0xFFFF', empty: '' } }, { name: 'L', profile: 'srne-hybrid', mappings: { soc: '0x0100' } }]));
  moveSavedMappings();
  const read = k => JSON.parse(db.getConfig(k));
  const [d, none, o] = read('modbus_devices'), [st, l] = read('dongle_config');
  assert.deepEqual(d.mappings, { my_load: '178', volts: '183', hz: '79', bus: '177' });
  assert.equal(none.mappings, undefined, 'a device that reads everything still does'); assert.deepEqual(o, other);
  assert.deepEqual(st.mappings, { soc: '0x00B8', load: '0x00B2', pv: '0x006D', gone: '0xFFFF', empty: '' });
  assert.deepEqual(l.mappings, { soc: '0x0100' }, 'other profiles are left alone');
  const once = db.getConfig('modbus_devices') + db.getConfig('dongle_config');
  moveSavedMappings();
  assert.equal(db.getConfig('modbus_devices') + db.getConfig('dongle_config'), once, 'a second start changes nothing');
  db.setConfig('modbus_devices', 'not json'); moveSavedMappings();

  console.log('ok - Deye hybrid registers and saved mappings');
  checks.done();
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exit(1); });
