'use strict';
const checks = require('./_checks');
/**
 * The Victron GX (Cerbo, CCGX, Venus OS) Modbus TCP profiles against Victron's register list:
 *   profiles/Victron.json                                              the system service (unit 100)
 *   profiles/Victron VE.Bus inverter-charger (via GX, Modbus TCP).json  com.victronenergy.vebus (MultiPlus, Quattro)
 *   profiles/Victron MPPT solar charger (via GX, Modbus TCP).json       com.victronenergy.solarcharger (one per MPPT)
 *
 * The tables are copied from Victron's dbus_modbustcp attributes.csv (the list the GX's Modbus TCP server is built
 * from): address, D-Bus path, type and scale factor. A register's value is the raw word divided by the scale factor, so a
 * profile's `scale` is its inverse. Every register in a profile must be one of its service's, with that type and scale,
 * so a register can't again be read as something it isn't (821-824 were labelled grid voltage, frequency and inverter
 * output; they are grid and generator power).
 */
const assert = require('assert');
const path = require('path');
const load = f => require(path.join(__dirname, '..', 'profiles', f));
const profile = load('Victron.json');
const vebusProfile = load('Victron VE.Bus inverter-charger (via GX, Modbus TCP).json');
const mpptProfile = load('Victron MPPT solar charger (via GX, Modbus TCP).json');
const { checkProfile } = require('../modules/profileCheck');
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
// com.victronenergy.vebus
const VEBUS = [
  [3, '/Ac/ActiveIn/L1/V', 'uint16', 10],
  [4, '/Ac/ActiveIn/L2/V', 'uint16', 10],
  [5, '/Ac/ActiveIn/L3/V', 'uint16', 10],
  [6, '/Ac/ActiveIn/L1/I', 'int16', 10],
  [7, '/Ac/ActiveIn/L2/I', 'int16', 10],
  [8, '/Ac/ActiveIn/L3/I', 'int16', 10],
  [9, '/Ac/ActiveIn/L1/F', 'int16', 100],
  [10, '/Ac/ActiveIn/L2/F', 'int16', 100],
  [11, '/Ac/ActiveIn/L3/F', 'int16', 100],
  [12, '/Ac/ActiveIn/L1/P', 'int16', 0.1],
  [13, '/Ac/ActiveIn/L2/P', 'int16', 0.1],
  [14, '/Ac/ActiveIn/L3/P', 'int16', 0.1],
  [15, '/Ac/Out/L1/V', 'uint16', 10],
  [16, '/Ac/Out/L2/V', 'uint16', 10],
  [17, '/Ac/Out/L3/V', 'uint16', 10],
  [18, '/Ac/Out/L1/I', 'int16', 10],
  [19, '/Ac/Out/L2/I', 'int16', 10],
  [20, '/Ac/Out/L3/I', 'int16', 10],
  [21, '/Ac/Out/L1/F', 'int16', 100],
  [22, '/Ac/ActiveIn/CurrentLimit', 'int16', 10],
  [23, '/Ac/Out/L1/P', 'int16', 0.1],
  [24, '/Ac/Out/L2/P', 'int16', 0.1],
  [25, '/Ac/Out/L3/P', 'int16', 0.1],
  [26, '/Dc/0/Voltage', 'uint16', 100],
  [27, '/Dc/0/Current', 'int16', 10],
  [28, '/Ac/NumberOfPhases', 'uint16', 1],
  [29, '/Ac/ActiveIn/ActiveInput', 'uint16', 1],
  [30, '/Soc', 'uint16', 10],
  [31, '/State', 'uint16', 1],
  [32, '/VebusError', 'uint16', 1],
  [33, '/Mode', 'uint16', 1],
  [34, '/Alarms/HighTemperature', 'uint16', 1],
  [35, '/Alarms/LowBattery', 'uint16', 1],
  [36, '/Alarms/Overload', 'uint16', 1],
  [61, '/Dc/0/Temperature', 'int16', 10],
  [64, '/Alarms/GridLost', 'uint16', 1],
  [74, '/Energy/AcIn1ToAcOut', 'uint32', 100],
  [76, '/Energy/AcIn1ToInverter', 'uint32', 100],
  [78, '/Energy/AcIn2ToAcOut', 'uint32', 100],
  [80, '/Energy/AcIn2ToInverter', 'uint32', 100],
  [82, '/Energy/AcOutToAcIn1', 'uint32', 100],
  [84, '/Energy/AcOutToAcIn2', 'uint32', 100],
  [86, '/Energy/InverterToAcIn1', 'uint32', 100],
  [88, '/Energy/InverterToAcIn2', 'uint32', 100],
  [90, '/Energy/InverterToAcOut', 'uint32', 100],
  [92, '/Energy/OutToInverter', 'uint32', 100],
  [95, '/VebusChargeState', 'uint16', 1],
];
// com.victronenergy.solarcharger
const SOLARCHARGER = [
  [771, '/Dc/0/Voltage', 'uint16', 100],
  [772, '/Dc/0/Current', 'int16', 10],
  [773, '/Dc/0/Temperature', 'int16', 10],
  [775, '/State', 'uint16', 1],
  [776, '/Pv/V', 'uint16', 100],
  [780, '/Relay/0/State', 'uint16', 1],
  [781, '/Alarms/Alarm', 'uint16', 1],
  [784, '/History/Daily/0/Yield', 'uint16', 10],
  [785, '/History/Daily/0/MaxPower', 'uint16', 1],
  [786, '/History/Daily/1/Yield', 'uint16', 10],
  [787, '/History/Daily/1/MaxPower', 'uint16', 1],
  [788, '/ErrorCode', 'uint16', 1],
  [789, '/Yield/Power', 'uint16', 10],
  [790, '/Yield/User', 'uint16', 10],
  [791, '/MppOperationMode', 'uint16', 1],
  [794, '/Load/I', 'int16', 10],
];
// Reserved in the system service: a read that covers them is refused by the GX.
const RESERVED = [[827, 829], [836, 839], [848, 849], [852, 854], [856, 859], [861, 864], [867, 867], [920, 929]];

/** Every register of `p` is in `table`, with its type and scale; names and registers are unique; the checker is happy. */
function matches(p, table, label) {
  assert.strictEqual(p.connection, 'tcp', label);
  assert.strictEqual(p.status, 'unverified', `${label}: not yet tried on hardware`);
  assert.match(p.source, /dbus_modbustcp attributes\.csv/, `${label}: says where the registers come from`);
  assert.deepStrictEqual(checkProfile(p), [], `${label}: the profile checker finds nothing`);
  const byAddress = new Map(table.map(v => [v[0], v]));
  for (const r of p.registers) {
    const v = byAddress.get(r.address);
    assert.ok(v, `${label}: ${r.metric} at ${r.address} is in Victron's list`);
    assert.strictEqual(r.type, v[2], `${label}: ${r.metric} type`);
    assert.ok(Math.abs(r.scale - 1 / v[3]) < 1e-9, `${label}: ${r.metric} scale ${r.scale} is 1 / ${v[3]}`);
  }
  const names = p.registers.map(r => r.metric);
  assert.strictEqual(new Set(names).size, names.length, `${label}: metric names are unique`);
  assert.strictEqual(new Set(p.registers.map(r => r.address)).size, names.length, `${label}: one entry per register`);
  for (const b of planBlocks(p.registers)) assert.ok(b.count <= 32, `${label}: reads of at most 32 words`);
  return names;
}
assert.strictEqual(profile.defaultUnitId, 100, 'the system service');
const metrics = matches(profile, VICTRON, 'system');
const vebusMetrics = matches(vebusProfile, VEBUS, 'VE.Bus');
const mpptMetrics = matches(mpptProfile, SOLARCHARGER, 'MPPT');
assert.strictEqual(vebusProfile.defaultUnitId, 227, 'a Cerbo\'s built-in VE.Bus port, usually');
assert.strictEqual(mpptProfile.defaultUnitId, 226, 'a Cerbo\'s first VE.Direct port, usually');
// The three are read side by side (separate sources on one GX), so their names never clash.
for (const [a, b] of [[metrics, vebusMetrics], [metrics, mpptMetrics], [vebusMetrics, mpptMetrics]]) {
  assert.deepStrictEqual(a.filter(n => b.includes(n)), [], 'no reading name is used by two of the Victron profiles');
}
// The profiles list none of Victron's setpoint and command registers (ESS setpoints, feed-in limits, resets, the MPPT's
// on/off). Modbus sources are only read, but a listed register can be offered for a raw write later.
for (const addr of [37, 38, 39, 40, 41, 56, 62, 65, 66, 67, 68, 96, 98, 100, 102, 103, 105]) assert.ok(!vebusProfile.registers.some(r => r.address === addr), `VE.Bus control register ${addr} is not listed`);
assert.ok(!mpptProfile.registers.some(r => r.address === 774), 'the MPPT on/off register is not listed');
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
const vreg = m => vebusProfile.registers.find(r => r.metric === m);
assert.strictEqual(decodeValue(vreg('ac_input_voltage'), [2304], 0), 230.4);
assert.strictEqual(decodeValue(vreg('ac_input_power'), [0xFFFE], 0), -20, 'AC power is in units of 10 W, signed');
assert.strictEqual(decodeValue(vreg('ac_output_frequency'), [5002], 0), 50.02);
assert.strictEqual(decodeValue(vreg('inverter_dc_voltage'), [5312], 0), 53.12);
assert.strictEqual(decodeValue(vreg('inverter_soc'), [875], 0), 87.5);
assert.strictEqual(decodeValue(vreg('energy_grid_to_loads'), [0x0001, 0x86A0], 0), 1000, 'a 32-bit kWh counter, high word first');
const mreg = m => mpptProfile.registers.find(r => r.metric === m);
assert.strictEqual(decodeValue(mreg('pv_voltage'), [9876], 0), 98.76);
assert.strictEqual(decodeValue(mreg('daily_solar_yield'), [123], 0), 12.3);
assert.strictEqual(decodeValue(mreg('pv_power'), [12345], 0), 1234.5);
console.log('ok - values decode as Victron documents them');
checks.done();
