'use strict';
/**
 * JK-BMS over RS485 Modbus and over CAN (modules/bms-decoders/jkModbus.js and jkCan.js), against a fake board on a fake
 * serial port. The write frames and the CAN frames are the examples printed in Jikong's own documents.
 * - addresses count bytes: each block lands on the right readings, and sensors that are not fitted are left out;
 * - a board that refuses the newer registers still gives the rest;
 * - settings of 32 bits, signed ones, single bytes and single bits are changed without touching their neighbours;
 * - nothing is written to a device that is not a JK board, out of range, across another limit, or without its warning;
 * - a poll and a setting change never use the port at the same time;
 * - CAN: one pack is found by itself; with several, the one asked for.
 */
const checks = require('./_checks');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs'), os = require('os'), path = require('path');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-jk-')));

const { modbusCrc16 } = require('../modules/modbus-frame');
const withCrc = b => { const c = Buffer.alloc(2); c.writeUInt16LE(modbusCrc16(b)); return Buffer.concat([b, c]); };
const hex = s => Buffer.from(s.replace(/\s+/g, ''), 'hex');

// ── The fake board: its memory is bytes, as its addresses are ────────────────
const mem = Buffer.alloc(0x1700);
const board = { unit: 1, writes: [], keepOld: false, refuseFrom: Infinity, noise: null, open: 0, overlapped: false, can: null };
const u16 = (a, v) => mem.writeUInt16BE(v & 0xFFFF, a);
const u32 = (a, v) => mem.writeUInt32BE(v >>> 0, a);

function reset() {
  mem.fill(0);
  Object.assign(board, { unit: 1, writes: [], keepOld: false, refuseFrom: Infinity, noise: null, can: null });
  for (let i = 0; i < 16; i++) { u16(0x1200 + i * 2, 3300 + i); u16(0x124A + i * 2, 50 + i); }
  u16(0x1200 + 20 * 2, 9999);              // a place with no cell in it
  u32(0x1240, 0xFFFF);
  u16(0x128A, 312); u32(0x1290, 52920); u32(0x1294, 264600); u32(0x1298, -5000);
  u16(0x129C, 215); u16(0x129E, -35); u32(0x12A0, 1 << 4 | 1 << 9);
  u16(0x12A4, -850); mem[0x12A6] = 2; mem[0x12A7] = 76; u32(0x12A8, 212800); u32(0x12AC, 280000); u32(0x12B0, 41); u32(0x12B4, 11500000);
  mem[0x12B8] = 99; u32(0x12BC, 86400); mem[0x12C0] = 1; mem[0x12C1] = 1; mem[0x12D0] = 0b00001111; mem[0x12D1] = 1; u16(0x12E6, 1200); mem[0x12EF] = 1;
  u16(0x12F8, 190); u16(0x12FA, -2000);
  mem.write('JK_PB2A16S20P', 0x1400); mem.write('19A', 0x1410); mem.write('19.05', 0x1418); u32(0x1424, 12);
  u32(0x1004, 2800); u32(0x1008, 3000); u32(0x100C, 3600); u32(0x1010, 3450); u32(0x1018, 3450); u32(0x101C, 2900); u32(0x1020, 3450); u32(0x1028, 2500);
  u32(0x1048, 2000); u32(0x105C, -100); u32(0x1060, 0); u32(0x106C, 16); u32(0x1070, 1); u32(0x1074, 1); u32(0x107C, 280000);
  u16(0x1114, 0x0248); u16(0x1118, 0x18AA); u16(0x1504, 0x0A3C); u16(0x14E4, 0x0201);
}

function answer(req) {
  assert.deepEqual(req, withCrc(req.subarray(0, -2)), 'the request has a right checksum');
  if (req[0] !== board.unit) return null;
  const fn = req[1], a = req.readUInt16BE(2), n = req.readUInt16BE(4);
  if (a >= board.refuseFrom && a < 0x1400) return withCrc(Buffer.from([req[0], fn | 0x80, 2]));
  if (fn === 3) return withCrc(Buffer.concat([Buffer.from([req[0], 3, n * 2]), mem.subarray(a, a + n * 2)]));
  assert.equal(fn, 16);
  board.writes.push(req.toString('hex'));
  if (!board.keepOld) {
    req.copy(mem, a, 7, 7 + n * 2);
    if (a === 0x1612) mem.copy(mem, 0x1300, 0x1612, 0x1616);
  }
  return withCrc(req.subarray(0, 6));
}

class FakePort extends EventEmitter {
  constructor(o) { super(); this.path = o.path; this.isOpen = false; }
  open(cb) { if (board.open++) board.overlapped = true; this.isOpen = true; setImmediate(cb); }
  close(cb) { board.open--; this.isOpen = false; setImmediate(cb); }
  write(buf, cb) {
    if (cb) cb();
    if (board.can) { if (buf.toString() === 'O\r') setImmediate(() => this.emit('data', Buffer.from(board.can))); return; }
    const a = answer(buf);
    if (!a) return;
    const out = board.noise ? Buffer.concat([board.noise, a]) : a;
    setImmediate(() => { this.emit('data', out.subarray(0, 4)); setImmediate(() => this.emit('data', out.subarray(4))); });
  }
}
const serialport = require('serialport');
require.cache[require.resolve('serialport')].exports = { ...serialport, SerialPort: FakePort };

const { initializeDatabase, setConfig, getDb, flushMetrics } = require('../modules/database');
initializeDatabase();
const wired = require('../modules/bmsWired');
const controls = require('../modules/deviceControls');
const jkCan = require('../modules/bms-decoders/jkCan');
const jkModbus = require('../modules/bms-decoders/jkModbus');
const profile = require('../profiles/rs232/jk-bms-modbus.json');
const canProfile = require('../profiles/rs232/jk-bms-can.json');

const battery = { name: 'Pack', enabled: true, transport: 'wired', serial_path: '/dev/ttyFAKE', profile: 'jk-bms-modbus', modbus_unit_id: 1, baud: 115200, mappings: { battery_level: 'battery_soc' } };
const req = { session: {}, ip: '127.0.0.1', headers: {} };
const change = (setting, value, expected, more = {}) => controls.changeSetting({ device: 'Pack', setting, value, expected, ...more }, req);
const latest = name => getDb().prepare('SELECT * FROM latest_metrics WHERE metric = ?').get(name);

(async () => {
  setConfig('bms_devices', JSON.stringify([battery]));
  reset();

  // ── Readings ──────────────────────────────────────────────────────────────
  let r = await wired.testBmsWiredConnection(battery);
  assert.deepEqual([r.voltage, r.current, r.power, r.battery_level, r.battery_health], [52.92, -5, -264.6, 76, 99]);
  assert.deepEqual([r.cycle_charge, r.actual_capacity, r.design_capacity, r.cycles, r.total_charge, r.cell_count], [212.8, 280, 280, 41, 11500, 16]);
  assert.deepEqual([r.cell_voltage_1, r.cell_voltage_16, r.cell_voltage_17, r.cell_voltage_21], [3.3, 3.315, undefined, undefined]);
  assert.deepEqual([r.max_cell_voltage, r.max_voltage_cell, r.min_voltage_cell, r.delta_voltage], [3.315, 16, 1, 0.015]);
  assert.deepEqual([r.max_wire_resistance, r.max_wire_resistance_cell], [65, 16]);
  assert.deepEqual([r.temp_mosfet, r.temp_1, r.temp_2, r.temp_3], [31.2, 21.5, -3.5, 19]);
  assert.equal(r.temp_4, undefined, 'a sensor that is not fitted is left out');
  assert.equal(r.alarms, 'Cell over-voltage, Charging too cold');
  assert.deepEqual([r.problem, r.balance_state, r.balance_current, r.chrg_mosfet, r.dischrg_mosfet, r.heater, r.heater_current, r.charger_plugged], [1, 'Discharging cells', -0.85, 1, 1, 1, 1.2, 1]);
  assert.deepEqual([r.model, r.hardware_version, r.software_version, r.power_on_count], ['JK_PB2A16S20P', '19A', '19.05', 12]);
  const listed = new Set(profile.metrics.map(m => m.field));
  for (const key of Object.keys(r)) assert.ok(listed.has(key), `${key} is in the profile's list`);

  board.noise = hex('00 FF 02 03 04');
  assert.equal((await wired.testBmsWiredConnection(battery)).voltage, 52.92);   // bytes before the reply are skipped
  board.noise = null;
  board.refuseFrom = 0x12C9;   // an older firmware
  r = await wired.testBmsWiredConnection(battery);
  assert.deepEqual([r.voltage, r.temp_1, r.temp_3, r.heater, r.model], [52.92, 21.5, undefined, undefined, 'JK_PB2A16S20P']);
  board.refuseFrom = Infinity;
  assert.equal(jkModbus.alarmText(0), 'OK');

  await wired.pollBmsWired(); flushMetrics();
  assert.deepEqual([latest('bms_Pack_voltage').value, latest('bms_Pack_voltage').unit], [52.92, 'V']);
  assert.equal(latest('bms_Pack_cell_voltage_3').unit, 'V');
  assert.equal(latest('bms_Pack_temp_1').unit, '°C');
  assert.equal(latest('bms_Pack_alarms').value_text, 'Cell over-voltage, Charging too cold');
  assert.equal(latest('bms_Pack_software_version').value_text, '19.05', 'a version stays text');
  assert.equal(latest('battery_soc').value, 76);

  // ── The document's own write examples, byte for byte ──────────────────────
  const sent = [];
  const client = jkModbus.createClient(async b => { sent.push(b.toString('hex')); return withCrc(b.subarray(0, 6)); }, 1);
  await client.write(0x1070, [0, 1]); await client.write(0x105C, [0xFFFF, 0xFF06]); await client.write(0x107C, [0, 50000]);
  assert.deepEqual(sent, ['01 10 10 70 00 02 04 00 00 00 01 F8 8B', '01 10 10 5C 00 02 04 FF FF FF 06 FA D0', '01 10 10 7C 00 02 04 00 00 C3 50 69 D2'].map(s => hex(s).toString('hex')));

  // ── Settings ──────────────────────────────────────────────────────────────
  const dev = controls.listDevices().find(d => d.name === 'Pack');
  assert.equal(dev.kind, 'bms-wired');
  assert.equal(dev.settings.length, profile.writable_registers.length);
  controls.setSwitches({ enabled: false });
  assert.equal((await change('charging', false, true)).success, false);
  controls.setSwitches({ enabled: true });
  assert.equal(board.writes.length, 0);

  for (const s of profile.writable_registers) assert.equal((await controls.readSetting('Pack', s.name)).error, undefined, s.name);
  assert.equal((await change('charging', false, true)).value, false);
  assert.equal(mem.readUInt32BE(0x1070), 0);
  assert.equal(mem.readUInt32BE(0x1074), 1);
  assert.equal((await change('recommended_charge_voltage', 3.5, 3.45)).value, 3.5);
  assert.equal(mem.readUInt32BE(0x1020), 3500);

  const sure = { confirmed: true };
  assert.match((await change('cell_overvoltage', 3.65, 3.6)).error, /confirming the warning/);
  assert.equal((await change('cell_overvoltage', 3.65, 3.6, sure)).value, 3.65);
  assert.match((await change('cell_overvoltage', 3.4, 3.65, sure)).error, /above Cell over-voltage recovery/);
  assert.match((await change('power_off_voltage', 2.9, 2.5, sure)).error, /below Cell under-voltage/);
  assert.match((await change('recommended_charge_voltage', 4.5, 3.5)).error, /between 1.2 and 4.35 V/);
  assert.match((await change('recommended_charge_voltage', 3.4, 3.45)).error, /changed since you looked/);
  // Signed: -10 °C to -12.5 °C.
  assert.equal((await controls.readSetting('Pack', 'charge_undertemperature')).value, -10);
  assert.equal((await change('charge_undertemperature', -12.5, -10, sure)).value, -12.5);
  assert.equal(mem.readInt32BE(0x105C), -125);
  // One byte, one bit, and a choice in the high byte: their neighbours stay.
  assert.equal((await change('smart_sleep_time', 30, 24)).value, 30);
  assert.equal(mem.readUInt16BE(0x1118), 0x1EAA);
  assert.equal((await controls.readSetting('Pack', 'charge_voltage_time')).value, 1);
  assert.equal((await change('float_voltage_time', 2.5, 6)).value, 2.5);
  assert.equal(mem.readUInt16BE(0x1504), 0x0A19);
  assert.equal((await change('smart_sleep', false, true)).value, false);
  assert.equal(mem.readUInt16BE(0x1114), 0x0208);
  assert.equal((await change('buzzer_trigger', 4 << 8, 2 << 8, sure)).value, 4 << 8);
  assert.equal(mem.readUInt16BE(0x14E4), 0x0401);
  assert.equal((await change('dry_contact_1_on_value', -10, 0, sure)).value, -10);
  // The clock: seconds since 2020, local time.
  const clock = await change('clock', 'now', undefined);
  assert.equal(clock.success, true, clock.error);
  const d = new Date();
  assert.ok(clock.value.startsWith(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`), clock.value);

  board.keepOld = true;
  assert.equal((await change('balancing', true, false)).status, 'mismatch');
  board.keepOld = false;
  const before = board.writes.length;
  mem.write('XX', 0x1400);
  assert.match((await change('balancing', true, false)).error, /not a JK BMS/);
  mem.write('JK', 0x1400);
  assert.equal(board.writes.length, before);

  // A card or an automation is offered only what carries no warning.
  const offered = require('../modules/automations/catalog').buildCatalog().filter(c => c.device === 'Pack').map(c => c.entity);
  assert.ok(offered.includes('charging') && !offered.includes('cell_overvoltage'));

  // ── One user of the port at a time ────────────────────────────────────────
  board.overlapped = false;
  await Promise.all([wired.pollBmsWired(), controls.readSetting('Pack', 'charging'), wired.testBmsWiredConnection(battery), change('balancing', true, false)]);
  assert.equal(board.overlapped, false);
  assert.equal(board.open, 0);

  // ── CAN: the document's examples ──────────────────────────────────────────
  const lines = address => {
    const std = (id, data) => `t${(id + address).toString(16).padStart(3, '0')}8${hex(data).toString('hex').padEnd(16, '0')}\r`;
    const ext = (id, data) => `T${(id + address).toString(16).toUpperCase()}8${hex(data).toString('hex').padEnd(16, '0')}\r`;
    return [std(0x2F4, '13 01 D7 11 33'), std(0x4F4, '8c 0a 05 92 09 08'), std(0x5F4, '48 06 2F 01 3F'), std(0x7F4, '03 00 20 00'),
      ext(0x18F128F4, '2C 01 90 01 E8 03 64 00'), ext(0x18F228F4, '07 48 47 50 FF FF'), ext(0x18F328F4, '02 30 01'), ext(0x18F428F4, 'C8 00 00 00 28 0A 64'),
      ext(0x18F528F4, '3D'), ext(0x18E228F4, 'AD 0E AB 0E A3 0E A6 0E'), ext(0x18E628F4, 'AC 0E'), ext(0x1806E5F4, '03 48 00 C8 00 00')].join('');
  };
  board.can = `\r\x07garbage\r${lines(0)}t2F48130`;   // ends in the middle of a frame
  const can = { ...battery, profile: 'jk-bms-can' };
  r = await wired.testBmsWiredConnection(can);
  assert.deepEqual([r.voltage, r.current, r.battery_level, r.temperature], [27.5, 56.7, 51, 13]);
  assert.deepEqual([r.cycle_charge, r.actual_capacity, r.total_charge, r.cycles], [30, 40, 100, 100]);
  assert.deepEqual([r.temp_1, r.temp_2, r.temp_mosfet, r.temp_4], [22, 21, 30, undefined]);
  // By the document's bit table. The words beside its example are one bit off for the last two bytes; the table agrees with the Modbus document.
  assert.equal(r.alarms, 'MOSFET too hot, Pack under-voltage, Discharge over-current, Charge MOSFET fault');
  assert.equal(r.warnings, 'Cell voltage high (general), Charge low (important)');
  assert.deepEqual([r.runtime, r.heater_current, r.battery_health], [200, 2.6, 100]);
  assert.deepEqual([r.chrg_mosfet, r.dischrg_mosfet, r.balancer, r.heater, r.charger_plugged], [1, 0, 1, 1, 1]);
  assert.deepEqual([r.cell_voltage_9, r.cell_voltage_12, r.cell_voltage_25, r.cell_count], [3.757, 3.75, 3.756, 5]);
  assert.deepEqual([r.requested_charge_voltage, r.requested_charge_current], [84, 20]);
  const canListed = new Set(canProfile.metrics.map(m => m.field).concat('cell_voltage_25'));
  for (const key of Object.keys(r)) assert.ok(canListed.has(key), `${key} is in the CAN profile's list`);

  const packs = text => jkCan.byAddress(text.split('\r').map(jkCan.parseLine).filter(Boolean));
  assert.equal(packs(lines(3)).size, 1);
  assert.equal(jkCan.decode(jkCan.pickPack(packs(lines(3)), 1)).voltage, 27.5);
  assert.deepEqual([...packs(lines(1) + lines(2)).keys()], [1, 2]);
  assert.ok(jkCan.pickPack(packs(lines(1) + lines(2)), 2));
  assert.throws(() => jkCan.pickPack(packs(lines(0) + lines(2)), 1), /addresses 0, 2/);
  board.can = '\r';
  await assert.rejects(wired.testBmsWiredConnection(can), /Nothing heard from a JK BMS/);
  assert.equal(jkCan.parseLine('t2F48130'), null);

  console.log('# jk-bms-modbus-can: all passed');
  checks.done();
  process.exit(0);
})().catch(e => { console.error('not ok -', e); process.exit(1); });
