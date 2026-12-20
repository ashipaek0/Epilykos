'use strict';
const checks = require('./_checks');
/**
 * Voltronic units that send replies without a CRC (clones, old firmware), over a fake serial port:
 * - the Settings test reads such a reply at once and says the unit sends no CRC;
 * - a poll reads them only after NO_CRC_AFTER (3) such replies in a row, then logs a warning once, and from then on
 *   reads that port at once (no waiting for the time-out);
 * - until then nothing from such a reply is stored;
 * - a unit that does send a CRC never switches over, even when damaged replies look like ones without a CRC:
 *   a good reply in between starts the count again; a line that isn't plain text never counts.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { EventEmitter } = require('events');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-voltronic-nocrc-'));
process.chdir(tmp);
process.env.ENC_KEY_FILE = path.join(tmp, 'key');
process.env.LOG_TO_FILE = 'false';
const database = require('../modules/database');
database.initializeDatabase();
const voltronic = require('../modules/rs232-decoders/voltronic-ascii');
const { logger } = require('../modules/logger');

const QPIGS = '230.1 50.0 230.1 50.0 1200 0950 025 410 51.20 010 085 0035 0008 200.0 51.25 00000 00010111 00 72 00850 110';
const REPLIES = { QPIGS, QPIGS2: 'NAK', QMOD: 'B', QPIWS: '000000000000000000000000000000000000', QPIRI: 'NAK', QPI: 'PI30', QVFW: 'VERFW:00072.70' };
const commandOf = buf => Object.keys(REPLIES).sort((a, b) => b.length - a.length).find(c => buf.toString('latin1').startsWith(c));

// How each port answers: 'plain' (no CRC), 'crc', or a list used in turn, then the port's default.
const behaviour = { '/dev/plain': 'plain', '/dev/crc': 'crc' };
const queue = {};
class FakePort extends EventEmitter {
  constructor(options) { super(); this.path = options.path; this.isOpen = false; }
  open(cb) { this.isOpen = true; cb(null); }
  close(cb) { this.isOpen = false; if (cb) cb(); }
  flush(cb) { if (cb) cb(null); }
  write(buf, cb) {
    if (cb) cb(null);
    const cmd = commandOf(buf);
    const how = (queue[this.path] || []).shift() || behaviour[this.path];
    const text = cmd ? REPLIES[cmd] : 'NAK';
    let reply;
    // 'lookalike': a reply with a CRC, damaged so that it happens to look like one without (it can't be told apart).
    if (how === 'plain' || how === 'lookalike') reply = voltronic.plainReply(text);
    else if (how === 'damaged') { reply = Buffer.from(voltronic.frameReply(text)); reply[8] ^= 0x04; }
    else reply = voltronic.frameReply(text);
    setImmediate(() => this.emit('data', reply));
  }
}
const serial = require('serialport');
require.cache[require.resolve('serialport')].exports = { ...serial, SerialPort: FakePort };
const rs232 = require('../modules/rs232');
require.cache[require.resolve('serialport')].exports = serial;

const warnings = [];
const warn = logger.warn.bind(logger);
logger.warn = (...a) => { warnings.push(a.join(' ')); return warn(...a); };
const latest = () => Object.fromEntries(database.getDb().prepare('SELECT metric, value FROM latest_metrics').all().map(x => [x.metric, x.value]));
const device = (name, port) => ({ name, enabled: true, profile: 'voltronic-qpigs', serial_path: port, baud: 2400 });

(async () => {
  rs232.loadRs232Profiles();

  // ── The framing ──
  const plain = voltronic.plainReply(QPIGS);
  assert.throws(() => voltronic.unwrap(plain), e => e.code === 'VOLTRONIC_NO_CRC', 'refused unless allowed');
  assert.strictEqual(voltronic.unwrap(plain, { allowPlain: true }), QPIGS);
  assert.strictEqual(voltronic.unwrap(Buffer.concat([Buffer.from([0xff, 0x00]), plain]), { allowPlain: true }), QPIGS, 'after stray bytes');
  assert.strictEqual(voltronic.unwrap(voltronic.frameReply(QPIGS), { allowPlain: true }), QPIGS, 'a reply with a CRC still reads');
  assert.throws(() => voltronic.unwrap(voltronic.plainReply('NAK'), { allowPlain: true }), e => e.code === 'VOLTRONIC_NAK');
  assert.strictEqual(voltronic.plainFrameStart(Buffer.from('(230.0 \u0000\u00ff 50.0\r', 'latin1')), -1, 'not plain text');
  assert.strictEqual(voltronic.plainFrameStart(Buffer.from('(230.0 50.0')), -1, 'no CR yet');
  assert.strictEqual(voltronic.plainFrameStart(Buffer.from('(230.0 (50.0\r')), 4 + 3, 'from the last "(" that starts plain text');
  console.log('ok - a reply without a CRC is recognised, and read only when allowed');

  // ── The Settings test reads it at once ──
  behaviour['/dev/plain-test'] = 'plain';
  let t = await rs232.testRs232Connection(device('test', '/dev/plain-test'));
  assert.strictEqual(t.success, true);
  assert.strictEqual(t.metrics.battery_voltage, 51.2);
  assert.match(t.note, /without a checksum/);
  assert.strictEqual(rs232.readsWithoutCrc('/dev/plain-test'), false, 'a test doesn\'t switch the port over');
  t = await rs232.testRs232Connection(device('test', '/dev/crc'));
  assert.strictEqual(t.note, undefined, 'no note for a unit with a CRC');
  console.log('ok - the Settings test reads a reply without a CRC at once, and says so');

  // ── Polling a unit without a CRC ──
  database.setConfig('rs232_devices', JSON.stringify([device('clone', '/dev/plain')]));
  let started = Date.now();
  let r = await rs232.pollRs232();
  assert.strictEqual(r.errors.length, 1, 'the first poll: QPIGS and its retry get no CRC, so nothing is read');
  assert.match(r.errors[0].message, /no CRC \(2 of 3/);
  database.flushMetrics();
  assert.strictEqual(latest().battery_voltage, undefined, 'nothing stored before the switch');
  assert.strictEqual(rs232.readsWithoutCrc('/dev/plain'), false);
  r = await rs232.pollRs232();
  assert.deepStrictEqual(r.errors.map(e => e.message), [], 'the second poll reads');
  assert.strictEqual(rs232.readsWithoutCrc('/dev/plain'), true);
  database.flushMetrics();
  assert.strictEqual(latest().battery_voltage, 51.2);
  assert.strictEqual(latest().pv_power, 850);
  assert.strictEqual(warnings.filter(w => /without a checksum/.test(w)).length, 1, 'one warning');
  started = Date.now();
  r = await rs232.pollRs232();
  assert.deepStrictEqual(r.errors.map(e => e.message), []);
  assert.ok(Date.now() - started < 2000, 'once switched, replies are read as they arrive, not at the time-out');
  assert.strictEqual(warnings.filter(w => /without a checksum/.test(w)).length, 1, 'still one warning');
  console.log('ok - a poll switches over after 3 replies without a CRC, warns once, then reads at once');

  // ── A unit with a CRC never switches: a good reply in between starts the count again ──
  // Two damaged replies that look like ones without a CRC, a good one, then another: never 3 in a row.
  database.setConfig('rs232_devices', JSON.stringify([device('real', '/dev/crc')]));
  queue['/dev/crc'] = ['lookalike', 'lookalike'];
  r = await rs232.pollRs232();
  assert.match(r.errors[0].message, /no CRC \(2 of 3/);
  queue['/dev/crc'] = ['crc', 'lookalike', 'crc'];
  r = await rs232.pollRs232();
  assert.deepStrictEqual(r.errors.map(e => e.message), [], 'a damaged reply is asked again, and the good retry is used');
  assert.strictEqual(rs232.readsWithoutCrc('/dev/crc'), false);
  // A plainly damaged reply (not text) is never counted.
  queue['/dev/crc'] = ['damaged', 'crc'];
  r = await rs232.pollRs232();
  assert.deepStrictEqual(r.errors.map(e => e.message), []);
  assert.strictEqual(rs232.readsWithoutCrc('/dev/crc'), false);
  console.log('ok - a unit with a CRC never switches over: a good reply in between starts the count again');

  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
