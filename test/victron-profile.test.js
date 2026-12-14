'use strict';
const checks = require('./_checks');
/**
 * The Victron GX (Cerbo, CCGX, Venus OS) Modbus TCP profile, profiles/Victron.json, against Victron's register list.
 *
 * VICTRON is copied from Victron's dbus_modbustcp attributes.csv (the list the GX's Modbus TCP server is built from):
 * address, D-Bus path of com.victronenergy.system (unit 100), type and scale factor. A register's value is the raw word
 * divided by the scale factor, so the profile's `scale` is its inverse. Every register in the profile must be one of
 * these, with that type and scale, so a register can't again be read as something it isn't (821-824 were labelled grid
 * voltage, frequency and inverter output; they are grid and generator power).
 */
const assert = require('assert');
const path = require('path');
const profile = require(path.join(__dirname, '..', 'profiles', 'Victron.json'));
const { planBlocks, decodeValue } = require('../modules/modbusDecode');

const VICTRON = [
  [808, '/Ac/PvOnOutput/L1/Power', 'uint16', 1],
  [809, '/Ac/PvOnOutput/L2/Power', 'uint16', 1],
  [810, '/Ac/PvOnOutput/L3/Power', 'uint16', 1],
  [811, '/Ac/PvOnGrid/L1/Power', 'uint16', 1],
  [812, '/Ac/PvOnGrid/L2/Power', 'uint16', 1],
  [813, '/Ac/PvOnGrid/L3/Power', 'uint16', 1],
  [817, '/Ac/Consumption/L1/Power', 'uint16', 1],
  [818, '/Ac/Consumption/L2/Power', 'uint16', 1],
  [819, '/Ac/Consumption/L3/Power', 'uint16', 1],
  [820, '/Ac/Grid/L1/Power', 'int16', 1],
  [821, '/Ac/Grid/L2/Power', 'int16', 1],
  [822, '/Ac/Grid/L3/Power', 'int16', 1],
  [823, '/Ac/Genset/L1/Power', 'int16', 1],
  [824, '/Ac/Genset/L2/Power', 'int16', 1],
  [825, '/Ac/Genset/L3/Power', 'int16', 1],
  [826, '/Ac/ActiveIn/Source', 'int16', 1],
  [840, '/Dc/Battery/Voltage', 'uint16', 10],
  [841, '/Dc/Battery/Current', 'int16', 10],
  [842, '/Dc/Battery/Power', 'int16', 1],
  [843, '/Dc/Battery/Soc', 'uint16', 1],
  [844, '/Dc/Battery/State', 'uint16', 1],
  [845, '/Dc/Battery/ConsumedAmphours', 'uint16', -10],
  [846, '/Dc/Battery/TimeToGo', 'uint16', 0.01],
  [850, '/Dc/Pv/Power', 'uint16', 1],
  [851, '/Dc/Pv/Current', 'int16', 10],
  [855, '/Dc/Charger/Power', 'uint16', 1],
  [860, '/Dc/System/Power', 'int16', 1],
  [866, '/Dc/Vebus/Power', 'int16', 1],
  [930, '/SystemState/State', 'uint16', 1],
];
// Reserved in the system service: a read that covers them is refused by the GX.
const RESERVED = [[827, 829], [836, 839], [848, 849], [852, 854], [856, 859], [861, 864], [867, 867], [920, 929]];

assert.strictEqual(profile.connection, 'tcp');
assert.strictEqual(profile.defaultUnitId, 100, 'the system service');
const byAddress = new Map(VICTRON.map(v => [v[0], v]));
for (const r of profile.registers) {
  const v = byAddress.get(r.address);
  assert.ok(v, `${r.metric} at ${r.address} is in Victron's list`);
  assert.strictEqual(r.type, v[2], `${r.metric}: type`);
  assert.ok(Math.abs(r.scale - 1 / v[3]) < 1e-9, `${r.metric}: scale ${r.scale} is 1 / ${v[3]}`);
}
const metrics = profile.registers.map(r => r.metric);
assert.strictEqual(new Set(metrics).size, metrics.length, 'metric names are unique');
assert.strictEqual(new Set(profile.registers.map(r => r.address)).size, metrics.length, 'one entry per register');
for (const gone of ['grid_voltage', 'grid_frequency', 'ac_output_voltage', 'ac_output_current', 'battery_temp', 'solar_voltage', 'daily_solar_yield', 'charge_state']) {
  assert.ok(!metrics.includes(gone), `${gone} is not in the system service`);
}
for (const kept of ['load_power', 'grid_power', 'battery_voltage', 'battery_current', 'battery_power', 'battery_soc', 'solar_power']) {
  assert.ok(metrics.includes(kept), `${kept} keeps its name`);
}
console.log('ok - every register is the one Victron lists, with its type and scale');

// Reads never cover a reserved register, and stay within 32 words.
for (const b of planBlocks(profile.registers)) {
  assert.ok(b.count <= 32);
  for (const [lo, hi] of RESERVED) assert.ok(b.start + b.count - 1 < lo || b.start > hi, `block ${b.start}+${b.count} avoids ${lo}-${hi}`);
}
console.log('ok - reads stay clear of the reserved registers');

// Decoding, as the GX sends them.
const reg = m => profile.registers.find(r => r.metric === m);
const value = (m, word) => decodeValue(reg(m), [word], 0);
assert.strictEqual(value('battery_voltage', 531), 53.1);
assert.strictEqual(value('battery_current', 0xFFF6), -1, 'discharging is negative');
assert.strictEqual(value('grid_power', 0xFF38), -200, 'export is negative');
assert.strictEqual(value('battery_consumed_ah', 123), -12.3, 'consumed amp-hours are reported as a negative number');
assert.strictEqual(value('battery_time_to_go', 36), 3600, 'time to go in seconds');
assert.strictEqual(value('solar_current', 125), 12.5);
assert.strictEqual(value('system_state', 5), 5);
assert.match(reg('system_state').label, /5 float/);
console.log('ok - values decode as Victron documents them');
checks.done();
