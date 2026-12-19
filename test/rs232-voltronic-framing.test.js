'use strict';
const checks = require('./_checks');
/**
 * Voltronic / Axpert over RS-232 (profiles/rs232/voltronic-qpigs.json, modules/rs232-decoders/voltronic-ascii.js), a
 * whole poll over a fake serial port that answers like an inverter (and like a noisy USB-serial adapter):
 * - each command goes out as text + CRC + CR (no LF), as Voltronic's protocol documents say;
 * - a reply counts only when its CRC checks out, also after stray bytes in front of it;
 * - a reply with a bad CRC, or cut off, is asked for once more, and never read as data;
 * - the port is cleared before each command;
 * - QMOD becomes a mode name, the status bits and QPIWS warnings separate readings, QPIRI settings with labels;
 * - QPIGS2 answered NAK (a single-MPPT unit) is not asked again for a while, and doesn't fail the poll.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { EventEmitter } = require('events');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-voltronic-'));
process.chdir(tmp);
process.env.ENC_KEY_FILE = path.join(tmp, 'key');
process.env.LOG_TO_FILE = 'false';
const database = require('../modules/database');
database.initializeDatabase();
const voltronic = require('../modules/rs232-decoders/voltronic-ascii');

// An SMS GS / Axpert-style unit: 21 QPIGS fields (newer firmware), single MPPT.
const QPIGS = '230.1 50.0 230.1 50.0 1200 0950 025 410 51.20 010 085 0035 0008 200.0 51.25 00000 00010111 00 72 00850 110';
const QPIWS = '100001000000100000000000000000000000';   // a0 PV loss, a5 line fail, a12 battery low
const QPIRI = '230.0 27.0 230.0 50.0 27.0 6200 6200 48.0 46.0 42.0 56.4 54.0 2 30 120 0 2 1 9 01 0 0 52.0 0 1';
const REPLIES = { QPIGS, QPIGS2: 'NAK', QMOD: 'B', QPIWS, QPIRI, QPI: 'PI30', QVFW: 'VERFW:00072.70' };

const sent = [], flushes = [];
let script = {};   // command → [ 'good' | 'garbage' | 'badcrc' | 'partial' ], used in turn; 'good' once used up
let commandOf = buf => Object.keys(REPLIES).sort((a, b) => b.length - a.length).find(c => buf.toString('latin1').startsWith(c));
class FakePort extends EventEmitter {
  constructor(options) { super(); this.path = options.path; this.isOpen = false; }
  open(cb) { this.isOpen = true; cb(null); }
  close(cb) { this.isOpen = false; if (cb) cb(); }
  flush(cb) { flushes.push(sent.length); if (cb) cb(null); }
  write(buf, cb) {
    sent.push(Buffer.from(buf));
    if (cb) cb(null);
    const cmd = commandOf(buf);
    const how = (script[cmd] || []).shift() || 'good';
    const reply = voltronic.frameReply(cmd ? REPLIES[cmd] : 'NAK');
    setImmediate(() => {
      if (how === 'garbage') this.emit('data', Buffer.concat([Buffer.from([0x00, 0xff, 0x28]), reply]));   // stray bytes, even a stray "("
      else if (how === 'badcrc') { const bad = Buffer.from(reply); bad[10] ^= 0x01; this.emit('data', bad); }
      else if (how === 'partial') this.emit('data', reply.subarray(0, 40));
      else { this.emit('data', reply.subarray(0, 30)); setImmediate(() => this.emit('data', reply.subarray(30))); }   // in two pieces
    });
  }
}
const serial = require('serialport');
require.cache[require.resolve('serialport')].exports = { ...serial, SerialPort: FakePort };
const rs232 = require('../modules/rs232');
require.cache[require.resolve('serialport')].exports = serial;

const latest = () => Object.fromEntries(database.getDb().prepare('SELECT metric, value, value_text FROM latest_metrics').all().map(x => [x.metric, x.value_text != null ? x.value_text : x.value]));
const commands = () => sent.map(b => commandOf(b));

(async () => {
  rs232.loadRs232Profiles();
  database.setConfig('rs232_devices', JSON.stringify([{ name: 'sms', enabled: true, profile: 'voltronic-qpigs', serial_path: '/dev/fake', baud: 2400 }]));

  // The requests themselves.
  const qpigs = voltronic.encodeQuery({ query: 'QPIGS' });
  assert.strictEqual(qpigs.toString('hex'), '5150494753b7a90d', 'QPIGS + CRC B7 A9 + CR, as in the protocol documents');
  assert.strictEqual(voltronic.encodeQuery({ query: 'QMOD\r\n' }).toString('hex'), '514d4f4449c10d', 'a trailing CR LF in a query is dropped');

  // A whole poll.
  let r = await rs232.pollRs232();
  assert.deepStrictEqual(r.errors.map(e => e.message), [], 'the poll succeeds, although QPIGS2 is answered NAK');
  assert.deepStrictEqual(commands(), ['QPIGS', 'QMOD', 'QPIWS', 'QPIGS2', 'QPIRI', 'QPI', 'QVFW'], 'every command, in order (CALC sends nothing)');
  for (const b of sent) {
    assert.strictEqual(b[b.length - 1], 0x0d, 'ends with CR');
    assert.ok(!b.includes(0x0a), 'no LF');
  }
  assert.ok(flushes.length >= sent.length, 'the port is cleared before each command');
  database.flushMetrics();
  let m = latest();
  for (const [k, v] of Object.entries({ grid_voltage: 230.1, output_power: 950, battery_voltage: 51.2, battery_soc: 85, pv_voltage: 200, pv_power: 850,
    battery_charge_current: 10, battery_discharge_current: 0 })) assert.strictEqual(m[k], v, k);
  assert.strictEqual(m.inverter_mode, 'Battery', 'QMOD is a mode name, not lost');
  assert.deepStrictEqual([m.ac_load_on, m.battery_charging, m.solar_charging, m.ac_charging], [1, 1, 1, 1], 'status bits b4, b2, b1, b0 of 00010111');
  assert.deepStrictEqual([m.float_charging, m.unit_powered_on], [1, 1], 'b10 and b9 of 110');
  assert.strictEqual(Number(m.eeprom_version), 72, 'a number-like text reading is stored as a number');
  assert.deepStrictEqual([m.warning_pv_loss, m.warning_line_fail, m.warning_battery_low, m.fault_inverter], [1, 1, 1, 0], 'QPIWS counted from the left');
  assert.strictEqual(m.setting_output_priority_label, 'Solar, battery, utility (SBU)');
  assert.strictEqual(m.setting_charger_priority_label, 'Solar first');
  assert.strictEqual(m.setting_battery_type_label, 'User defined');
  assert.strictEqual(m.setting_battery_float_voltage, 54);
  assert.strictEqual(m.protocol_id, 'PI30');
  assert.strictEqual(m.firmware_version, 'VERFW:00072.70', 'kept as the inverter sends it: stripped, it would be stored as the number 72.7');
  assert.strictEqual(m.battery_net_power, 512, '51.2 V x 10 A');
  assert.strictEqual(m.estimated_grid_power, 950 + 512 - 850);
  assert.ok(!('pv2_power' in m), 'nothing stored from a NAK');
  console.log('ok - a whole poll: CRC on every request, every reply decoded, NAK on QPIGS2 only backs it off');

  // QPIGS2 is not asked again for a while; QPIRI only every 20 polls.
  sent.length = 0;
  await rs232.pollRs232();
  assert.deepStrictEqual(commands(), ['QPIGS', 'QMOD', 'QPIWS'], 'the next poll: no QPIGS2 (backed off), QPIRI, QPI and QVFW not due');

  // Stray bytes in front of a reply, a stray "(" among them.
  sent.length = 0; script = { QPIGS: ['garbage'] };
  r = await rs232.pollRs232();
  assert.deepStrictEqual(r.errors, []);
  assert.deepStrictEqual(commands().filter(c => c === 'QPIGS'), ['QPIGS'], 'read at the first go');

  // A bad CRC: asked again, and the damaged reply is never stored.
  database.getDb().prepare('DELETE FROM latest_metrics').run();
  sent.length = 0; script = { QPIGS: ['badcrc'] };
  r = await rs232.pollRs232();
  assert.deepStrictEqual(r.errors, []);
  assert.deepStrictEqual(commands().filter(c => c === 'QPIGS'), ['QPIGS', 'QPIGS'], 'asked once more');
  database.flushMetrics();
  assert.strictEqual(latest().grid_voltage, 230.1, 'the good second reply is stored');

  // Bad twice: the poll fails, and nothing from that reply is stored.
  database.getDb().prepare('DELETE FROM latest_metrics').run();
  sent.length = 0; script = { QPIGS: ['badcrc', 'badcrc'] };
  r = await rs232.pollRs232();
  assert.strictEqual(r.errors.length, 1);
  assert.match(r.errors[0].message, /incomplete|CRC/i);
  database.flushMetrics();
  assert.ok(!('grid_voltage' in latest()), 'a damaged reply is never read as data');
  console.log('ok - stray bytes are skipped; a bad CRC is asked again and never stored');

  // Cut off: the wait runs out, the half reply is not used, the second answer is.
  database.getDb().prepare('DELETE FROM latest_metrics').run();
  sent.length = 0; script = { QPIGS: ['partial'] };
  r = await rs232.pollRs232();
  assert.deepStrictEqual(r.errors, []);
  database.flushMetrics();
  m = latest();
  assert.strictEqual(m.grid_voltage, 230.1);
  assert.strictEqual(m.output_power, 950, 'no value from the cut-off reply');
  console.log('ok - a cut-off reply is not used');

  // Settings' Test button and baud-rate detection send the same request a poll does.
  sent.length = 0; script = {};
  const tested = await rs232.testRs232Connection({ name: 'sms', profile: 'voltronic-qpigs', serial_path: '/dev/fake', baud: 2400 });
  assert.strictEqual(tested.success, true);
  assert.strictEqual(tested.metrics.grid_voltage, 230.1);
  assert.strictEqual(sent[0].toString('hex'), '5150494753b7a90d');
  sent.length = 0;
  const profile = rs232.availableProfiles.find(p => p.id === 'voltronic-qpigs');
  assert.strictEqual(await rs232.detectBaudRate('/dev/fake', profile), 2400);
  assert.strictEqual(sent[0].toString('hex'), '5150494753b7a90d', 'baud detection sends QPIGS with its CRC too');
  console.log('ok - the Test button and baud detection send QPIGS with its CRC');

  // The framing on its own.
  const reply = voltronic.frameReply('L');
  assert.strictEqual(voltronic.unwrap(Buffer.concat([Buffer.from([0x11, 0x28]), reply])), 'L');
  assert.throws(() => voltronic.unwrap(reply.subarray(0, reply.length - 1)), e => e.code === 'VOLTRONIC_BAD_FRAME');
  assert.throws(() => voltronic.unwrap(voltronic.frameReply('NAK')), e => e.code === 'VOLTRONIC_NAK');
  assert.strictEqual(voltronic.frameStart(Buffer.from('(230.0 50.0\r')), -1, 'a reply without a CRC is not accepted');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
