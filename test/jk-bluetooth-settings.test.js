'use strict';
/**
 * JK-BMS settings over Bluetooth (modules/jkBluetooth.js) and the board's own readings, against a stand-in for the
 * Bluetooth helper. The helper's side (frames, acknowledgements, passwords kept in) is in ble_helper.py --self-test.
 * - a new and an old board get their own lists and command numbers; one that stores settings differently gets none;
 * - what was read is found at the right place, and only the setting's own bits are sent;
 * - nothing is sent out of range, across another limit, without its warning, to a board that doesn't take the command,
 *   or to one whose settings make no sense;
 * - not sent, refused, lost and not taken over are each reported for what they are;
 * - "Read all" uses one connection, a change always reads afresh.
 */
const checks = require('./_checks');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-jkble-')));

const ble = require('../modules/ble');
const MAC = 'AA:BB:CC:00:00:01';
const board = { calls: [], writes: [], settings: Buffer.alloc(293), info: null, error: null, keepOld: false, bits: 0 };
const u32 = (a, v) => board.settings.writeUInt32LE(v >>> 0, a - 0x1000);
const at = a => board.settings.readUInt32LE(a - 0x1000);

function reset(software = '19.05', commands = '') {
  board.settings.fill(0);
  Object.assign(board, { calls: [], writes: [], error: null, keepOld: false, bits: 0,
    info: { model: 'JK_PB2A16S20P', hardware_version: '19A', software_version: software, power_on_count: 12, commands, times: '0a3c' } });
  for (const [a, v] of [[0x1004, 2800], [0x1008, 3000], [0x100C, 3600], [0x1010, 3450], [0x1014, 5], [0x1018, 3450], [0x101C, 2900], [0x1020, 3450],
    [0x1028, 2500], [0x105C, -100], [0x1060, 0], [0x106C, 16], [0x1070, 1], [0x1074, 1], [0x1078, 1], [0x1080, 1500], [0x1084, 3300], [0x110C, 5]]) u32(a, v);
  board.settings.writeUInt16LE(0x0248, 0x114);   // smart sleep, float charging, RS485
  board.settings[0x118] = 24; board.settings[0x119] = 0xAA;
}

// What the real helper does with a write, by command number.
const PLACE = { 0x04: 0x100C, 0x09: 0x1020, 0x18: 0x105C, 0x1F: 0x1078, 0x21: 0x1080, 0x25: 0x110C };
ble.BleHelper.prototype.request = async function (cmd, args) {
  board.calls.push(cmd);
  if (cmd === 'read_bms') return { voltage: 52.9, chrg_mosfet: 1, dischrg_mosfet: 1, problem_code: 0, __kind: 'jikong_bms', __jk: { ...board.info, alarm_bits: board.bits } };
  assert.equal(cmd, 'jk_settings');
  if (args.write) {
    const { command, length, value, model, software } = args.write;
    assert.deepEqual([model, software], [board.info.model, board.info.software_version]);
    if (board.error) throw Object.assign(new Error('the reason'), { code: board.error });
    board.writes.push([command, length, value]);
    if (!board.keepOld) {
      if (command === 0x39) board.settings[0x118] = value;
      else if (command === 0xB4) board.info.times = board.info.times.slice(0, 2) + value.toString(16).padStart(2, '0');
      else if (command === 0x2D) board.settings.writeUInt16LE(value ? 0x0248 : 0x0208, 0x114);
      else u32(board.info.software_version.startsWith('10') && command === 0x25 ? 0x1080 : PLACE[command], value);
    }
  }
  return { ...board.info, settings: board.settings.toString('hex') };
};

const { initializeDatabase, setConfig, getDb, flushMetrics } = require('../modules/database');
initializeDatabase();
const bms = require('../modules/bms');
const controls = require('../modules/deviceControls');
const jk = require('../modules/jkBluetooth');
const profile = require('../profiles/rs232/jk-bms-modbus.json');

const req = { session: {}, ip: '127.0.0.1', headers: {} };
const battery = { name: 'Pack', enabled: true, address: MAC, bms_type: 'jikong_bms', mappings: {} };
const change = (setting, value, expected, more = {}, opts) => controls.changeSetting({ device: 'Pack', setting, value, expected, ...more }, req, opts);
const device = () => controls.listDevices().find(d => d.name === 'Pack');
const latest = name => getDb().prepare('SELECT * FROM latest_metrics WHERE metric = ?').get(name);
const sure = { confirmed: true };

(async () => {
  setConfig('bms_devices', JSON.stringify([battery]));
  for (const name of Object.keys(jk.COMMANDS)) assert.ok(profile.writable_registers.some(w => w.name === name), `${name} is an RS485 setting too`);
  for (const column of [0, 1]) {
    const used = Object.values(jk.COMMANDS).map(c => c[column]).filter(Boolean);
    assert.equal(new Set(used).size, used.length, 'no command is used twice on one kind of board');
  }

  // ── Before the first reading: only the two switches ───────────────────────
  reset();
  assert.deepEqual(device().settings.map(s => s.name), ['charging', 'discharging']);
  assert.match(device().note, /once it has been read/);

  // ── Readings ──────────────────────────────────────────────────────────────
  board.bits = 1 << 4 | 1 << 16;
  const data = await bms.readDevice(MAC, 'jikong_bms');
  assert.deepEqual([data.alarms, data.problem, data.problem_code], ['Cell over-voltage, Charge MOSFET fault', 1, 65552]);
  assert.deepEqual([data.model, data.software_version, data.power_on_count, data.commands, data.__jk], ['JK_PB2A16S20P', '19.05', 12, undefined, undefined]);
  bms.storeSample(battery, data, Math.floor(Date.now() / 1000)); flushMetrics();
  assert.equal(latest('bms_Pack_software_version').value_text, '19.05');
  assert.equal(latest('bms_Pack_alarms').value_text, 'Cell over-voltage, Charge MOSFET fault');
  bms.storeSample(battery, data, Math.floor(Date.now() / 1000) + 30); flushMetrics();
  const rows = name => getDb().prepare('SELECT COUNT(*) n FROM metrics WHERE metric = ?').get(name).n;
  assert.deepEqual([rows('bms_Pack_model'), rows('bms_Pack_voltage')], [1, 2], 'what the board is, is stored once');

  // ── A new board ───────────────────────────────────────────────────────────
  const listed = device().settings;
  assert.equal(listed.length, 2 + Object.keys(jk.COMMANDS).length);
  assert.ok(!listed.some(s => /^(dry_contact|buzzer|clock|gps_heartbeat|charger_recognition)/.test(s.name)));
  for (const s of listed) {
    const same = profile.writable_registers.find(w => w.name === s.name);
    if (s.register_setting) assert.equal(!!s.caution, !!same.caution, `${s.name} keeps its warning`);
  }
  board.calls = [];
  const values = {};
  for (const s of listed.slice(2)) {
    const r = await controls.readSetting('Pack', s.name);
    assert.equal(r.error, undefined, s.name);
    values[s.name] = r.value;
  }
  assert.deepEqual(board.calls, ['jk_settings'], 'one connection for all of them');
  assert.deepEqual([values.cell_overvoltage, values.charge_undertemperature, values.smart_sleep_time, values.smart_sleep, values.shared_port, values.precharge_time, values.short_circuit_delay],
    [3.6, -10, 24, true, 8, 5, 1500]);

  controls.setSwitches({ enabled: false });
  assert.equal((await change('recommended_charge_voltage', 3.5, 3.45)).success, false);
  controls.setSwitches({ enabled: true });
  board.calls = [];
  assert.equal((await change('recommended_charge_voltage', 3.5, 3.45)).value, 3.5);
  assert.deepEqual(board.calls, ['jk_settings', 'jk_settings'], 'read afresh, then changed');
  assert.match((await change('cell_overvoltage', 3.65, 3.6)).error, /confirming the warning/);
  assert.match((await change('cell_overvoltage', 3.65, 3.6, sure, { source: 'api-v1' })).error, /only be changed on the Controls page/);
  assert.match((await change('cell_overvoltage', 3.4, 3.6, sure)).error, /above Cell over-voltage recovery/);
  assert.match((await change('cell_overvoltage', 5, 3.6, sure)).error, /between 1.2 and 4.35 V/);
  assert.match((await change('recommended_charge_voltage', 3.4, 3.45)).error, /changed since you looked/);
  assert.equal(board.writes.length, 1);
  assert.equal((await change('cell_overvoltage', 3.65, 3.6, sure)).value, 3.65);
  assert.equal((await change('charge_undertemperature', -12.5, -10, sure)).value, -12.5);
  assert.equal((await change('smart_sleep_time', 30, 24)).value, 30);
  assert.equal((await change('float_voltage_time', 2.5, 6)).value, 2.5);
  assert.equal((await controls.readSetting('Pack', 'charge_voltage_time')).value, 1);
  assert.equal((await change('smart_sleep', false, true)).value, false);
  assert.equal((await change('balancing', 'off', 'on', {}, { source: 'automation:x' })).value, false, 'as cards and automations ask');
  assert.equal((await change('short_circuit_delay', 1400, 1500, sure)).value, 1400);
  assert.deepEqual(board.writes, [[0x09, 4, 3500], [0x04, 4, 3650], [0x18, 4, 0xFFFFFF83], [0x39, 1, 30], [0xB4, 1, 25], [0x2D, 4, 0], [0x1F, 4, 0], [0x21, 4, 1400]]);
  assert.equal(at(0x110C), 5, 'the pre-charge time was left alone');

  // ── What can go wrong ─────────────────────────────────────────────────────
  board.keepOld = true;
  assert.equal((await change('balancing', true, false)).status, 'mismatch');
  board.keepOld = false;
  for (const [code, want] of [['not_sent', /^Nothing was changed: the reason/], ['refused', /^Nothing was changed/], ['timeout', /may have been sent/]]) {
    board.error = code;
    const r = await change('balancing', true, false);
    assert.match(r.error, want);
    assert.equal(!!r.written, code === 'timeout');
  }
  reset('19.05', Buffer.from([0xFE, 0xFF, 0xFF, 0x7F]).toString('hex'));   // does not list 0x1F, the balancing switch
  assert.match((await change('balancing', false, true)).error, /does not have this setting/);
  u32(0x106C, 0x41500000);   // a number stored in another form
  const odd = await change('balance_trigger', 0.01, 0.005);
  assert.match(odd.error, /don't read as expected/);
  assert.equal(board.writes.length, 0);

  // ── An older board ────────────────────────────────────────────────────────
  reset('10.07');
  await bms.readDevice(MAC, 'jikong_bms');
  const old = device().settings.map(s => s.name);
  assert.ok(old.includes('cell_overvoltage') && old.includes('short_circuit_delay') && old.includes('balancing'));
  assert.ok(!old.includes('precharge_time') && !old.includes('smart_sleep') && !old.includes('soc_100_voltage'));
  assert.equal((await change('short_circuit_delay', 1400, 1500, sure)).value, 1400);
  assert.deepEqual(board.writes, [[0x25, 4, 1400]]);
  assert.equal((await change('cell_overvoltage', 3.65, 3.6, sure)).value, 3.65, 'compared only with the limits this board has');

  // A list from one kind of board is not used on another.
  board.info.software_version = '19.05';
  assert.match((await change('short_circuit_delay', 1300, 1400, sure)).error, /software has changed/);
  assert.equal(board.writes.length, 2);

  reset('3.3.0');
  await bms.readDevice(MAC, 'jikong_bms');
  assert.deepEqual(device().settings.map(s => s.name), ['charging', 'discharging']);

  console.log('# jk-bluetooth-settings: all passed');
  checks.done();
  process.exit(0);
})().catch(e => { console.error('not ok -', e); process.exit(1); });
