'use strict';
/**
 * The Deye off-grid profiles (SUN-OG01/OG03LP1), wired and through a Solarman stick, against a fake inverter that
 * answers as Deye documents it: function 03 to read, at most 16 registers at a time, and function 10H (never 06) to write.
 * - both profiles list the same registers and settings, and give the same readings;
 * - serial, firmware, rating, state, warnings and faults come out as text the Equipment card can use;
 * - a setting is read, changed and read back; the register's other bits stay as they were;
 * - nothing is written to a device that identifies as anything else, out of range, stale, or while switched off;
 * - a refusal, a lost answer and a device that keeps its old value are each reported for what they are.
 */
const checks = require('./_checks');
const assert = require('node:assert/strict');
const fs = require('fs'), net = require('net'), os = require('os'), path = require('path');

process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-deye-')));   // the database goes in the working folder
const { modbusCrc16, parseModbusWriteResponse } = require('../modules/modbus-frame');

// ── The fake inverter ─────────────────────────────────────────────────────────
const regs = new Map();
const set = (a, ...words) => words.forEach((w, i) => regs.set(a + i, w & 0xFFFF));
const device = { writes: [], requests: [], refuse: false, keepOld: false, loseWriteAnswer: false, busy: 0, overlapped: false };

function reset() {
  regs.clear();
  Object.assign(device, { writes: [], requests: [], refuse: false, keepOld: false, loseWriteAnswer: false });
  set(0, 259);
  set(3, ...[0, 2, 4, 6, 8].map(i => '2406150123'.charCodeAt(i) << 8 | '2406150123'.charCodeAt(i + 1)));
  set(11, 0xC007, 0x1023, 0x1049, 0x0217);
  set(16, 66000 & 0xFFFF, 66000 >> 16);
  set(59, 2);
  set(72, 0x0001, 0x0001);               // low word first: 65537 tenths
  set(91, 1382); set(182, 950);          // 38.2 and -5.0 °C
  set(183, 5312); set(184, 76);
  set(190, 1500); set(191, -2825);       // discharging 1500 W; charging 28.25 A
  set(169, -40); set(178, 820); set(200, 1);
  set(210, 100); set(211, 140); set(217, 20); set(218, 50); set(219, 35);
  set(230, 40); set(232, 1); set(248, 0x00FE); set(250, 730); set(268, 5); set(274, 0x14);
  set(78, 0x0002); set(79, 5001); set(80, 0x0001);      // grid import total, its words either side of the frequency
  set(92, 0x0003); set(95, 0x0001); set(195, 0x0101);
  set(202, 5600); set(166, -350);        // micro-inverters on the generator port feeding in
}

/** The answer to a Modbus request (unit, function, data) without its CRC, or null for silence. */
function answer(pdu) {
  const fn = pdu[1], addr = pdu.readUInt16BE(2), n = pdu.readUInt16BE(4);
  device.requests.push({ fn, addr, n });
  const refusal = code => Buffer.from([pdu[0], fn | 0x80, code]);
  if (fn === 3) {
    if (n > 16) return refusal(3);
    const out = Buffer.alloc(3 + n * 2); out[0] = pdu[0]; out[1] = 3; out[2] = n * 2;
    for (let i = 0; i < n; i++) out.writeUInt16BE(regs.get(addr + i) || 0, 3 + i * 2);
    return out;
  }
  if (fn !== 16) return refusal(1);
  if (device.refuse) return refusal(3);
  const value = pdu.readUInt16BE(7);
  device.writes.push([addr, value]);
  device.lastWrite = { addr, n };
  if (!device.keepOld) for (let i = 0; i < n; i++) set(addr + i, pdu.readUInt16BE(7 + i * 2));
  return device.loseWriteAnswer ? null : pdu.subarray(0, 6);
}

const tcp = net.createServer(socket => socket.on('error', () => {}).on('data', d => {
  const a = answer(d.subarray(6));
  if (!a) return socket.destroy();
  const head = Buffer.alloc(6); d.copy(head, 0, 0, 2); head.writeUInt16BE(a.length, 4);
  socket.write(Buffer.concat([head, a]));
}));

const stick = net.createServer(socket => {
  socket.on('error', () => {}).on('data', d => {
    if (device.busy++) device.overlapped = true;
    const a = answer(d.subarray(26, d.length - 4));
    if (!a) { device.busy--; return socket.destroy(); }
    const crc = Buffer.alloc(2); crc.writeUInt16LE(modbusCrc16(a));
    const payload = Buffer.concat([Buffer.alloc(14), a, crc, Buffer.alloc(2)]);   // Deye sticks add two zero bytes
    const f = Buffer.alloc(13 + payload.length);
    f[0] = 0xA5; f.writeUInt16LE(payload.length, 1); f.writeUInt16LE(0x1510, 3); d.copy(f, 7, 7, 11); payload.copy(f, 11);
    f[f.length - 2] = f.subarray(1, f.length - 2).reduce((s, b) => (s + b) & 0xFF, 0); f[f.length - 1] = 0x15;
    socket.write(f.subarray(0, 20)); setTimeout(() => { device.busy--; socket.write(f.subarray(20)); }, 5);   // in two pieces
  });
});
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

(async () => {
  const wired = JSON.parse(fs.readFileSync(path.join(__dirname, '../profiles/Deye SUN off-grid 48V (Modbus RTU).json'), 'utf8'));
  const wifi = JSON.parse(fs.readFileSync(path.join(__dirname, '../profiles/dongles/deye-off-grid.json'), 'utf8'));
  assert.deepEqual(wifi.writable_registers, wired.writable_registers);
  assert.deepEqual(wifi.metrics.map(m => [m.name, Number(m.register), m.type, m.scale, m.offset, m.labels, m.bits]),
    wired.registers.map(r => [r.metric, r.address, r.type, r.scale, r.offset, r.labels, r.bits]), 'both ways in read the same registers');
  for (const w of wired.writable_registers.filter(w => w.unit === 'A')) assert.equal(w.max, 140, `${w.name}: the 6.6K's rated maximum`);
  console.log('ok - the wired and the stick profile are the same map');

  const db = require('../modules/database');
  db.initializeDatabase();
  const modbus = require('../modules/modbus'), dongle = require('../modules/dongle'), controls = require('../modules/deviceControls');
  modbus.loadProfiles();
  const tcpPort = await listen(tcp), stickPort = await listen(stick);
  const wiredDevice = { name: 'Wired', enabled: true, transport: 'tcp', host: '127.0.0.1', port: tcpPort, unit: 1, prefix: 'w_', profile: 'Deye SUN off-grid 48V (Modbus RTU)' };
  const stickDevice = { name: 'Stick', enabled: true, transport: 'solarman-v5', host: '127.0.0.1', port: stickPort, serial_number: '2712345678', prefix: 's_', profile: 'deye-off-grid', poll_interval: 3600 };
  db.setConfig('modbus_devices', JSON.stringify([wiredDevice]));
  db.setConfig('dongle_config', JSON.stringify([stickDevice]));

  // ── Readings ────────────────────────────────────────────────────────────────
  reset();
  const polled = await modbus.pollModbus();
  assert.equal(polled.errors.length, 0);
  dongle.startDonglePolling();
  await controls.readSetting('Stick', 'grid_charging');   // waits its turn behind the poll's first reads
  for (let i = 0; i < 200 && !dongleSeen(); i++) await new Promise(r => setTimeout(r, 25));
  function dongleSeen() { db.flushMetrics(); return db.getDb().prepare("SELECT 1 FROM latest_metrics WHERE metric = 's_battery_soc'").get(); }
  dongle.stopDonglePolling();
  const latest = p => Object.fromEntries(db.getDb().prepare('SELECT metric, value, value_text FROM latest_metrics WHERE metric LIKE ?').all(`${p}%`)
    .map(r => [r.metric.slice(2), r.value === null ? r.value_text : r.value]));
  const w = latest('w_'), s = latest('s_');
  assert.deepEqual(s, w, 'the same readings either way');
  assert.equal(Object.keys(w).length, wired.registers.length);
  assert.equal(String(w.serial_number), '2406150123');
  assert.equal(w.firmware_version, '1049-1023-C007');
  assert.equal(w.rated_output_power, 6600);
  assert.equal(w.device_type, 'Off-grid inverter');
  assert.equal(w.inverter_mode, 'Normal');
  assert.equal(w.setting_battery_type_label, 'Lithium');
  assert.equal(w.warnings, 'OK'); assert.equal(w.faults, 'OK');
  assert.equal(w.total_battery_charge, 6553.7, 'low word first');
  assert.equal(w.inverter_temperature, 38.2); assert.equal(w.battery_temperature, -5, 'stored as 1000 + tenths');
  assert.equal(w.battery_voltage, 53.12); assert.equal(w.battery_soc, 76); assert.equal(w.grid_power, -40);
  assert.equal(w.battery_power, -1500, 'discharging is negative here, as the dashboards expect');
  assert.equal(w.total_grid_import, 6553.8); assert.equal(w.grid_frequency, 50.01); assert.equal(w.total_generator_energy, 6553.9);
  assert.equal(w.generator_relay, 'Closed', 'only the relay\'s own bits');
  assert.equal(w.battery_current, 28.25); assert.equal(w.generator_power, -350);
  assert.ok(device.requests.every(r => r.fn === 3 && r.n <= 16), 'reads only, none longer than 16 registers');
  console.log('ok - readings, identity and state, wired and through the stick');

  await new Promise(r => setTimeout(r, 1100));   // history keeps one row a second
  set(101, 0x0002, 0x4000); set(103, 0x1000, 0x0002, 0, 0x8000);
  await modbus.pollModbus(); db.flushMetrics();
  assert.equal(latest('w_').warnings, 'W02 Fan failure, W31 Battery communication lost');
  assert.equal(latest('w_').faults, 'F13 Working mode change, F18 AC over-current, F64 Heat sink too hot');
  const rows = m => db.getDb().prepare('SELECT COUNT(*) n FROM metrics WHERE metric = ?').get(m).n;
  assert.equal(rows('w_serial_number'), 1, 'a serial number is not stored again on every poll');
  assert.equal(rows('w_faults'), 2, 'a change is');
  console.log('ok - warnings and faults are named, and unchanging text is not stored every poll');

  // ── Settings ────────────────────────────────────────────────────────────────
  const req = { ip: '127.0.0.1', session: {} };
  const change = (name, setting, value, expected) => controls.changeSetting({ device: name, setting, value, expected }, req);
  const last = () => controls.recentLog(1)[0];

  for (const name of ['Wired', 'Stick']) {
    reset(); controls.setSwitches({ enabled: false });
    const listed = controls.listDevices().find(d => d.name === name);
    assert.equal(listed.settings.length, 98);
    assert.ok(listed.settings.every(x => x.group), 'every setting is under a heading');
    assert.ok(listed.settings.every(x => x.writable === false && x.blockedReason), 'nothing can be changed before it is read');
    assert.match((await change(name, 'grid_charge_current', 60)).error, /turned off/);
    assert.deepEqual(await controls.readSetting(name, 'grid_charge_current'), { value: 40, raw: 40, inRange: true, writable: true, blockedReason: null });

    controls.setSwitches({ enabled: true });
    assert.deepEqual(await change(name, 'grid_charge_current', 60, 40), { success: true, value: 60, status: 'verified' });
    assert.deepEqual(device.writes, [[230, 60]]);
    assert.deepEqual([last().outcome, last().old_value, last().new_value], ['done', '40', '60']);
    assert.equal((await change(name, 'grid_charge_current', 60)).unchanged, true);
    assert.equal(device.writes.length, 1, 'already set: nothing is written');

    // Only the setting's own bits.
    assert.equal((await change(name, 'time_of_use', true, false)).success, true);
    assert.equal(regs.get(248), 0x00FF, 'the days stay as they were');
    assert.equal((await change(name, 'slot1_charge', 1, 0)).success, true);
    assert.equal(regs.get(274), 0x15, 'the slot\'s other options stay as they were');
    assert.equal((await change(name, 'slot1_start', '08:05', '07:30')).success, true);
    assert.equal(regs.get(250), 805);
    assert.equal((await change(name, 'absorption_voltage', 56.4, 56)).success, true);
    assert.equal(regs.get(202), 5640);

    // A time set on the panel may sit between two steps: it can still be changed.
    set(251, 1003);
    assert.equal((await controls.readSetting(name, 'slot2_start')).inRange, true);
    assert.equal((await change(name, 'slot2_start', '10:05', '10:03')).success, true);
    set(252, 2460);
    assert.equal((await controls.readSetting(name, 'slot3_start')).inRange, false, 'not a time of day');

    // Bits packed into one register, and a number that can be below zero.
    set(280, 0x1001); set(206, -20);
    assert.equal((await change(name, 'grid_peak_shaving', true, false)).success, true);
    assert.equal(regs.get(280), 0x1101);
    assert.equal((await change(name, 'time_of_use_sunday', false, true)).success, true);
    assert.equal(regs.get(248), 0x007F);
    assert.equal((await controls.readSetting(name, 'zero_export_power')).value, -20);

    // What can cut the power needs the warning confirmed, and the Controls page.
    set(43, 1);
    const p = { device: name, setting: 'inverter_enabled', value: 0, expected: 1 };
    const sent = device.writes.length;
    assert.match((await controls.changeSetting(p, req)).error, /after confirming the warning/);
    assert.match((await controls.changeSetting({ ...p, confirmed: true }, req, { source: 'api-v1' })).error, /only be changed on the Controls page/);
    assert.match((await controls.changeSetting({ ...p, confirmed: true }, req, { source: 'automation:x', bypassSwitch: true })).error, /only be changed on the Controls page/);
    assert.equal(device.writes.length, sent);
    assert.equal((await controls.changeSetting({ ...p, confirmed: true }, req)).success, true);
    assert.equal(regs.get(43), 0);
    assert.equal((await controls.changeSetting({ device: name, setting: 'zero_export_power', value: -30, expected: -20, confirmed: true }, req)).value, -30);
    assert.equal(regs.get(206), 0xFFFF - 29);

    // The clock: read as a date, set only to the time here, in one write.
    set(22, 0, 0, 0);
    assert.deepEqual(await controls.readSetting(name, 'inverter_clock'), { value: null, raw: null, inRange: true, writable: true, blockedReason: null });
    assert.match((await change(name, 'inverter_clock', '2020-01-01')).error, /time now/);
    const clock = await change(name, 'inverter_clock', 'now');
    assert.equal(clock.success, true, clock.error);
    assert.ok(Math.abs(new Date(clock.value.replace(' ', 'T')) - Date.now()) < 5000, clock.value);
    assert.deepEqual(device.lastWrite, { addr: 22, n: 3 });

    // Refused before anything is sent.
    const before = device.writes.length;
    assert.match((await change(name, 'grid_charge_current', 141)).error, /between 0 and 140/);
    assert.match((await change(name, 'grid_charge_current', 10.5)).error, /steps of 1/);
    assert.match((await change(name, 'grid_charge_current', '')).error, /number/);
    assert.match((await change(name, 'absorption_voltage', 64)).error, /between 40 and 60/);
    assert.match((await change(name, 'slot1_start', '24:00')).error, /HH:MM/);
    assert.match((await change(name, 'slot1_start', '08:03')).error, /steps of 5 minutes/);
    assert.match((await change(name, 'energy_priority', 7)).error, /Battery, Load/);
    assert.match((await change(name, 'battery_shutdown_soc', 35)).error, /below Low-battery warning \(35 %\)/);
    assert.match((await change(name, 'battery_low_soc', 20)).error, /above Battery shut-down charge/);
    const stale = await change(name, 'grid_charge_current', 80, 40);
    assert.equal(stale.current, 60); assert.match(stale.error, /changed since/);
    set(210, 900);
    assert.match((await change(name, 'battery_max_charge_current', 50)).error, /may not mean the same/, 'a reading the setting can\'t have');
    set(0, 1280);
    assert.match((await change(name, 'grid_charge_current', 50)).error, /reports type 1280, not a Deye off-grid inverter/);
    assert.equal((await controls.readSetting(name, 'grid_charge_current')).writable, false);
    set(0, 259);
    assert.equal(device.writes.length, before, 'none of them reached the device');
    assert.equal(last().outcome, 'refused');

    // What the device does with a write.
    device.refuse = true;
    const refused = await change(name, 'grid_charge_current', 50);
    assert.match(refused.error, /refused the change/); assert.equal(refused.written, undefined);
    device.refuse = false; device.keepOld = true;
    const kept = await change(name, 'grid_charge_current', 50);
    assert.equal(kept.status, 'mismatch'); assert.equal(kept.value, 60); assert.equal(last().outcome, 'failed');
    device.keepOld = false; device.loseWriteAnswer = true;
    const sentBefore = device.writes.length;
    const lost = await change(name, 'grid_charge_current', 50);
    assert.equal(lost.written, true); assert.match(lost.error, /may have been sent/); assert.equal(last().outcome, 'unverified');
    assert.equal(device.writes.length, sentBefore + 1, 'a lost answer is never sent again');
    device.loseWriteAnswer = false;
    assert.ok(device.requests.every(r => r.fn === 3 || r.fn === 16), 'function 06 is never used');
    console.log(`ok - settings: ${name}`);
  }

  // ── A switch card names the register and sends 1 or 0 ───────────────────────
  reset();
  const { performAction } = require('../modules/deviceActions');
  const card = await performAction({ source: 'dongle', device: 'Stick', entity: '0x00E8', action: 'write', params: { value: 0 } }, { logSource: 'test' });
  assert.equal(card.status, 200, JSON.stringify(card)); assert.equal(regs.get(232), 0);

  // ── Expert writes use the device's own write function ───────────────────────
  controls.setSwitches({ expert: true });
  for (const kind of ['dongle', 'modbus']) {
    device.writes = [];
    assert.equal((await controls.rawWrite({ kind, device: kind === 'dongle' ? 'Stick' : 'Wired', register: '0x00E6', value: '30' }, req)).success, true);
    assert.deepEqual(device.writes, [[230, 30]]);
  }

  // ── Together ────────────────────────────────────────────────────────────────
  const both = await Promise.all([modbus.pollModbus(), change('Wired', 'grid_charge_current', 70), change('Stick', 'slot2_soc', 40), controls.readSetting('Stick', 'slot1_soc')]);
  assert.equal(both[0].errors.length, 0); assert.ok(both[1].success && both[2].success); assert.equal(both[3].value, 5);
  assert.equal(device.overlapped, false, 'the stick is asked one thing at a time');
  // Two settings in one register, changed at once: neither undoes the other.
  const twice = await Promise.all([change('Stick', 'slot1_charge', 3), change('Stick', 'slot1_charge', 1), change('Stick', 'time_of_use', true)]);
  assert.ok(twice.every(x => x.success)); assert.equal(regs.get(274), 0x15);
  console.log('ok - cards, expert writes, and changes during a poll');

  // A refusal is five bytes long; it used to be reported as "response too short".
  const short = Buffer.from([1, 0x90, 3, 0, 0]);
  assert.throws(() => parseModbusWriteResponse(short), /Modbus exception 3/);

  assert.equal(require('../modules/entityCatalog').dongleProfileEntities(wifi).length, wifi.metrics.length, 'settings are not offered as readings');

  tcp.close(); stick.close();
  checks.done();
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exit(1); });
