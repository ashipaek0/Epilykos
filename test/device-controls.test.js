'use strict';
const checks = require('./_checks');
/**
 * Device controls (modules/deviceControls.js, routes/controls.js) against a
 * fake LuxPower dongle with polling running, as on a real install:
 * - nothing is written while "Allow device changes" is off, on any path;
 * - a listed setting is read first, range/step/relations are checked, a
 *   reading outside the range blocks the change, a stale page is caught,
 *   and the value is read back (a device that limits it is reported);
 * - writes use polling's own connection, never a second one (issue #107);
 * - raw register writes need the expert switch, which can't be on alone;
 * - the HTTP routes need the password unlock, and every attempt is logged;
 * - addresses and values are whole numbers 0..65535, never "0 on a typo".
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-controls-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
const database = require('../modules/database');
database.initializeDatabase();
const { startFakeDongle } = require('./fixtures/fake-luxpower-dongle');
const dongle = require('../modules/dongle');
const controls = require('../modules/deviceControls');

let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`ok - ${name}`); }
const wait = ms => new Promise(r => setTimeout(r, ms));
const lastLog = () => controls.recentLog(1)[0];

(async () => {
  const fake = await startFakeDongle({ holding: { 0x69: 20, 0x7D: 15, 0x4B: 90, 0xA0: 30, 0xA1: 90, 0xC4: 25, 0xC5: 85, 0xE3: 100 }, limit: { 0xE3: 95 } });
  database.setConfig('dongle_config', JSON.stringify([
    { name: 'Lux', enabled: true, profile: 'luxpower-geta', transport: 'luxpower-tcp', host: '127.0.0.1', port: fake.port,
      dongle_serial: fake.dongleSerial, inverter_serial: fake.inverterSerial, poll_interval: 3600 },
    { name: 'Plain', enabled: true, profile: 'deye-hybrid', transport: 'modbus-tcp', host: '127.0.0.1', port: 1, poll_interval: 3600 }
  ]));
  database.setConfig('modbus_devices', JSON.stringify([{ name: 'Meter', enabled: true, host: '127.0.0.1', port: 1 }]));
  dongle.startDonglePolling();
  for (let i = 0; i < 50 && fake.connections.opened === 0; i++) await wait(20);
  await wait(200);
  const req = { ip: '127.0.0.1', session: {} };

  try {
    await check('register words: whole numbers 0..65535 only, never 0 for a typo', () => {
      const w = dongle.registerWord;
      assert.strictEqual(w('12'), 12); assert.strictEqual(w(12), 12); assert.strictEqual(w('0x69'), 105); assert.strictEqual(w(' 7 '), 7);
      for (const bad of ['', ' ', 'abc', '12abc', '-1', '65536', 1.5, '1.5', null, undefined, '1e3', '0x', '0x10000', NaN]) assert.strictEqual(w(bad), null, String(bad));
      assert.strictEqual(w('0x10', { decimalOnly: true }), null);
      assert.strictEqual(w('65535', { decimalOnly: true }), 65535);
    });

    await check('switched off (the default): every write path refuses, nothing reaches the device', async () => {
      assert.strictEqual(controls.writesEnabled(), false);
      const r = await controls.changeSetting({ device: 'Lux', setting: 'eod_soc', value: 25 }, req);
      assert.strictEqual(r.success, false); assert.match(r.error, /turned off/);
      assert.match((await dongle.executeDongleAction('Lux', 'holding:0x0069', 25)).error, /turned off/);
      assert.match((await dongle.executeDongleAction('Plain', '100', 5)).error, /turned off/);
      assert.match((await dongle.writeDongleSetting('Lux', '0x0069', 'holding', 25)).error, /turned off/);
      assert.match((await dongle.writeLuxpowerRaw('Lux', '0x0040', 5)).error, /turned off/);
      assert.match((await require('../modules/modbus').executeModbusAction('Meter', '10', '5')).error, /turned off/);
      assert.match((await require('../modules/rs232').executeRs232Action('nope', '01')).error, /not found/);
      assert.strictEqual(fake.writes.length, 0);
      assert.strictEqual(lastLog().outcome, 'refused');
    });

    await check('reading a setting works while switched off, through the polling connection', async () => {
      const r = await controls.readSetting('Lux', 'eod_soc');
      assert.deepStrictEqual(r, { value: 20, raw: 20, inRange: true });
      assert.strictEqual(fake.connections.opened, 1, 'one connection: polling\'s');
    });

    await check('the settings list: existing battery levels plus separately gated named controls', () => {
      const lux = controls.listDevices().find(d => d.name === 'Lux');
      assert.strictEqual(lux.settings.length, 71);
      assert.strictEqual(lux.settings.filter(s => s.geta_control).length, 63);
      assert.strictEqual(lux.settings.filter(s => s.family === 'luxpower').length, 51);
      assert.ok(lux.settings.filter(s => !s.geta_control).every(s => s.unit === '%' && s.min >= 0 && s.max <= 100));
      assert.ok(!lux.settings.some(s => /eps_(voltage|frequency)/.test(s.name)));
      assert.ok(controls.listDevices().some(d => d.kind === 'modbus' && d.name === 'Meter' && d.rawWrites));
    });

    await check('GETA read/verification works with changes off; named changes enforce identity and expected', async () => {
      fake.holding.set(19, 26); fake.holding.set(64, 50); fake.holding.set(21, 0x8101);
      const read = await controls.readSetting('Lux', 'charge_power_percent');
      assert.strictEqual(read.value, 50); assert.strictEqual(read.writable, true);
      const snapshot = await dongle.luxpowerVerification('Lux');
      assert.strictEqual(snapshot.identity.model.geta, true); assert.strictEqual(snapshot.complete, true); assert.strictEqual(fake.writes.length, 0);
      assert.strictEqual((await controls.changeSetting({ device: 'Lux', setting: 'charge_power_percent', expected: 50, value: 60 }, req)).success, false);
    });

    controls.setSwitches({ enabled: true });

    await check('a listed setting: read, write on the same connection, read back', async () => {
      const r = await controls.changeSetting({ device: 'Lux', setting: 'eod_soc', value: 25, expected: 20 }, req);
      assert.deepStrictEqual(r, { success: true, value: 25 });
      assert.strictEqual(fake.holding.get(0x69), 25);
      assert.deepStrictEqual(fake.writes, [{ register: 0x69, value: 25 }]);
      assert.strictEqual(fake.connections.opened, 1, 'no second connection for the write (issue #107)');
      assert.strictEqual(fake.connections.refused, 0);
      const log = lastLog();
      assert.strictEqual(log.outcome, 'done'); assert.strictEqual(log.old_value, '20'); assert.strictEqual(log.new_value, '25'); assert.strictEqual(log.device, 'Lux');
    });

    await check('out of range, off-step, not a number, empty: refused before anything is sent', async () => {
      for (const [value, re] of [[95, /between 10 and 90/], [5, /between 10 and 90/], [25.5, /steps of 1/], ['abc', /number/], ['', /number/], [null, /number/]]) {
        const r = await controls.changeSetting({ device: 'Lux', setting: 'eod_soc', value }, req);
        assert.strictEqual(r.success, false, String(value)); assert.match(r.error, re, String(value));
      }
      assert.strictEqual(fake.writes.length, 1);
    });

    await check('a page showing an old value is caught; the same value writes nothing', async () => {
      const stale = await controls.changeSetting({ device: 'Lux', setting: 'eod_soc', value: 30, expected: 20 }, req);
      assert.strictEqual(stale.success, false); assert.match(stale.error, /changed since you looked/); assert.strictEqual(stale.current, 25);
      const same = await controls.changeSetting({ device: 'Lux', setting: 'eod_soc', value: 25, expected: 25 }, req);
      assert.deepStrictEqual(same, { success: true, value: 25, unchanged: true });
      assert.strictEqual(fake.writes.length, 1);
    });

    await check('start must stay below stop (and stop above start)', async () => {
      const a = await controls.changeSetting({ device: 'Lux', setting: 'ac_charge_start_soc', value: 90 }, req);
      assert.strictEqual(a.success, false); assert.match(a.error, /below Grid charging stops at \(90 %\)/);
      const b = await controls.changeSetting({ device: 'Lux', setting: 'ac_charge_end_soc', value: 20 }, req);
      assert.strictEqual(b.success, false); assert.match(b.error, /above Grid charging starts below \(30 %\)/);
      const ok = await controls.changeSetting({ device: 'Lux', setting: 'ac_charge_start_soc', value: 40 }, req);
      assert.strictEqual(ok.success, true);
      assert.strictEqual(fake.holding.get(0xA0), 40);
    });

    await check('a reading outside the setting\'s range blocks the change (the register may mean something else here)', async () => {
      fake.holding.set(0x7D, 500);
      const n = fake.writes.length;
      const r = await controls.changeSetting({ device: 'Lux', setting: 'soc_low_limit_eps_discharge', value: 20 }, req);
      assert.strictEqual(r.success, false); assert.match(r.error, /reports 500 %.*outside 5–90/);
      assert.strictEqual(fake.writes.length, n);
      assert.strictEqual((await controls.readSetting('Lux', 'soc_low_limit_eps_discharge')).inRange, false);
      fake.holding.set(0x7D, 15);
    });

    await check('a device that limits the value: read back differs, reported as a failure', async () => {
      const r = await controls.changeSetting({ device: 'Lux', setting: 'battery_stop_charge_soc', value: 98 }, req);
      assert.strictEqual(r.success, false); assert.strictEqual(r.written, true); assert.strictEqual(r.value, 95);
      assert.match(r.error, /now reports 95 %/);
      assert.strictEqual(lastLog().outcome, 'failed');
    });

    await check('unknown device or setting, and unlisted registers, are refused', async () => {
      assert.match((await controls.changeSetting({ device: 'Nope', setting: 'eod_soc', value: 20 }, req)).error, /not found/);
      assert.match((await controls.changeSetting({ device: 'Lux', setting: 'eps_voltage_set', value: 230 }, req)).error, /not in this device's list/);
      assert.match((await dongle.writeDongleSetting('Lux', '0x005A', 'holding', 230)).error, /not in this device's list/);
      assert.match((await dongle.executeDongleAction('Lux', 'holding:0x005A', 230)).error, /not writable/);
    });

    await check('raw register writes need the expert switch; expert can\'t stay on without writes', async () => {
      assert.match((await controls.rawWrite({ kind: 'dongle', device: 'Lux', register: '0x0040', value: '50' }, req)).error, /expert/);
      assert.match((await dongle.executeDongleAction('Plain', '100', 5)).error, /expert/);
      assert.match((await require('../modules/modbus').executeModbusAction('Meter', '10', '5')).error, /expert/);
      controls.setSwitches({ expert: true });
      assert.strictEqual(controls.expertEnabled(), true);
      const r = await controls.rawWrite({ kind: 'dongle', device: 'Lux', register: '0x0040', value: '50' }, req);
      assert.deepStrictEqual(r, { success: true, before: 50, after: 50 });
      assert.strictEqual(fake.holding.get(0x40), 50);
      assert.match((await controls.rawWrite({ kind: 'dongle', device: 'Lux', register: '0x0040', value: '5x' }, req)).error, /whole number/);
      assert.match((await dongle.executeDongleAction('Plain', '100', 'abc')).error, /whole number/);
      assert.match((await require('../modules/modbus').executeModbusAction('Meter', 'x', '5')).error, /Invalid register/);
      controls.setSwitches({ enabled: false });
      assert.strictEqual(controls.expertEnabled(), false);
      assert.strictEqual(database.getConfig('device_writes_expert'), 'false');
      controls.setSwitches({ enabled: true });
      assert.strictEqual(controls.expertEnabled(), false, 'turning writes back on does not bring expert back');
    });

    await check('HTTP: reads need sign-in only; changes and switches need the password unlock', async () => {
      const express = require('express'), session = require('express-session'), http = require('http');
      const app = express();
      app.use(express.json());
      app.use(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } }));
      app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
      app.get('/expire', (q, s) => { q.session.controlsUnlockedUntil = Date.now() - 1; s.send('ok'); });
      const { isAuthenticated } = require('../modules/sessionAuth');
      const { csrfProtection, csrfToken } = require('../modules/csrfProtection');
      app.get('/api/csrf-token', csrfToken);
      app.use('/api/controls', isAuthenticated, csrfProtection, require('../routes/controls'));
      const server = app.listen(0, '127.0.0.1');
      await new Promise(r => server.once('listening', r));
      let cookie = '', token;
      const call = (method, p, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p,
          headers: { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', ...(token ? { 'X-CSRF-Token': token } : {}), 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
          let t = ''; res.on('data', c => { t += c; });
          res.on('end', () => { if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0]; let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, body: j }); });
        });
        r.on('error', reject); if (data) r.write(data); r.end();
      });
      try {
        assert.strictEqual((await call('GET', '/api/controls/status')).status, 401, 'signed out');
        assert.strictEqual((await call('POST', '/api/controls/luxpower-verification', { device: 'Lux' })).status, 401);
        assert.strictEqual((await call('POST', '/api/controls/unlock', { password: 'made-up-test-password' })).status, 401, 'signed out cannot unlock');
        await call('GET', '/signin');
        token = (await call('GET', '/api/csrf-token')).body.token;
        const st = await call('GET', '/api/controls/status');
        assert.strictEqual(st.status, 200); assert.strictEqual(st.body.unlockedUntil, null); assert.strictEqual(st.body.writesEnabled, true);
        const read = await call('POST', '/api/controls/read', { device: 'Lux', setting: 'eod_soc' });
        assert.strictEqual(read.status, 200); assert.strictEqual(read.body.value, 25);
        const verification = await call('POST', '/api/controls/luxpower-verification', { device: 'Lux' });
        assert.strictEqual(verification.status, 200); assert.strictEqual(verification.body.complete, true); assert.strictEqual(verification.body.identity.model.geta, true);
        assert.strictEqual((await call('POST', '/api/controls/change', { device: 'Lux', setting: 'charge_power_percent', expected: 50, value: 49 })).status, 423);
        const locked = await call('POST', '/api/controls/change', { device: 'Lux', setting: 'eod_soc', value: 30, expected: 25 });
        assert.strictEqual(locked.status, 423); assert.strictEqual(locked.body.locked, true);
        assert.strictEqual((await call('POST', '/api/controls/switches', { enabled: false })).status, 423);
        assert.strictEqual((await call('POST', '/api/controls/raw-write', { device: 'Lux', register: '0x40', value: 1 })).status, 423);
        const wrong = await call('POST', '/api/controls/unlock', { password: 'nope' });
        assert.strictEqual(wrong.status, 401);
        assert.strictEqual(lastLog().source, 'unlock'); assert.strictEqual(lastLog().outcome, 'refused');
        const un = await call('POST', '/api/controls/unlock', { password: 'made-up-test-password' });
        assert.strictEqual(un.status, 200); assert.ok(un.body.unlockedUntil > Date.now() + 59 * 60000 && un.body.unlockedUntil <= Date.now() + 60 * 60000 + 1000);
        const extra = await call('POST', '/api/controls/change', { device: 'Lux', setting: 'charge_power_percent', expected: 50, value: 49 });
        assert.strictEqual(extra.status, 200); assert.strictEqual(extra.body.status, 'verified'); assert.strictEqual(fake.holding.get(64), 49);
        const changed = await call('POST', '/api/controls/change', { device: 'Lux', setting: 'eod_soc', value: 30, expected: 25 });
        assert.strictEqual(changed.status, 200); assert.strictEqual(changed.body.value, 30);
        assert.strictEqual(fake.holding.get(0x69), 30);
        const refused = await call('POST', '/api/controls/change', { device: 'Lux', setting: 'eod_soc', value: 99 });
        assert.strictEqual(refused.status, 409);
        const exp = await call('POST', '/api/controls/switches', { expert: true });
        assert.strictEqual(exp.status, 200); assert.strictEqual(exp.body.expertEnabled, true);
        const rr = await call('POST', '/api/controls/raw-read', { device: 'Lux', register: '0x0069' });
        assert.strictEqual(rr.status, 200); assert.strictEqual(rr.body.value, 30);
        assert.strictEqual((await call('POST', '/api/controls/switches', {})).status, 400);
        await call('GET', '/expire');
        assert.strictEqual((await call('POST', '/api/controls/change', { device: 'Lux', setting: 'eod_soc', value: 31 })).status, 423, 'the unlock expires');
        await call('POST', '/api/controls/unlock', { password: 'made-up-test-password' });
        await call('POST', '/api/controls/lock', {});
        assert.strictEqual((await call('POST', '/api/controls/change', { device: 'Lux', setting: 'eod_soc', value: 31 })).status, 423, 'lock now');
        const log = await call('GET', '/api/controls/log?limit=500');
        assert.ok(log.body.entries.length >= 20);
        assert.ok(log.body.entries.every(e => ['done', 'refused', 'failed', 'unverified'].includes(e.outcome)));
        assert.ok(log.body.entries.some(e => e.source === 'switches'));
      } finally { server.close(); }
    });

    await check('new GETA controls cannot bypass named preflight through generic writes', async () => {
      assert.match((await dongle.executeDongleAction('Lux', 'holding:0x0040', 60)).error, /named GETA/);
      assert.match((await dongle.writeDongleSetting('Lux', '0x0040', 'holding', 60)).error, /named GETA/);
      assert.strictEqual((await controls.changeSetting({ device: 'Lux', setting: 'ac_charge_enabled', expected: false, value: true }, req)).success, true);
      assert.strictEqual(fake.holding.get(21), 0x8181);
    });

    await check('without polling: a read opens its own connection and closes it', async () => {
      dongle.stopDonglePolling();
      await wait(100);
      const opened = fake.connections.opened;
      const r = await controls.readSetting('Lux', 'eod_soc');
      assert.strictEqual(r.value, 30);
      assert.strictEqual(fake.connections.opened, opened + 1);
    });

    await check('Bluetooth packs: JBD and JK charging/discharging, read first, read back', async () => {
      // A fake Bluetooth helper with two packs; it records what it is asked to send.
      const packs = {
        'AA:BB:CC:00:00:01': { kind: 'jbd_bms', chrg_mosfet: 1, dischrg_mosfet: 1 },
        'AA:BB:CC:00:00:02': { kind: 'jikong_bms', chrg_mosfet: 1, dischrg_mosfet: 1 },
        'AA:BB:CC:00:00:03': { kind: 'daly_bms', chrg_mosfet: 1, dischrg_mosfet: 1 }
      };
      const sent = [];
      let protect = false, failNext = null, flipOther = false, applyThenFail = false, readFails = false;
      const ble = require('../modules/ble');
      ble._setHelperForTests({ request: async (cmd, args) => {
        const p = packs[args.address];
        if (cmd === 'read_bms' && readFails === true) throw new Error('Read timed out');
        if (cmd === 'read_bms') return { voltage: 53.1, battery_level: 80, chrg_mosfet: p.chrg_mosfet, dischrg_mosfet: p.dischrg_mosfet, __kind: p.kind };
        if (cmd === 'bms_switch') {
          sent.push(args);
          const field = args.switch === 'charge' ? 'chrg_mosfet' : 'dischrg_mosfet';
          if (failNext && applyThenFail) { p[field] = args.on ? 1 : 0; const e = new Error(failNext); failNext = null; if (readFails === 'after') readFails = true; throw e; }
          if (failNext) { const e = new Error(failNext); failNext = null; throw e; }
          if (!(protect && args.on)) p[field] = args.on ? 1 : 0;
          if (flipOther) { const o = field === 'chrg_mosfet' ? 'dischrg_mosfet' : 'chrg_mosfet'; p[o] = 1 - p[o]; }
          return { kind: p.kind === 'jbd_bms' ? 'jbd' : 'jk' };
        }
        throw new Error('unexpected ' + cmd);
      } });
      database.setConfig('bms_devices', JSON.stringify([
        { name: 'Pack A', address: 'AA:BB:CC:00:00:01', bms_type: 'jbd_bms', enabled: true },
        { name: 'Pack B', address: 'AA:BB:CC:00:00:02', bms_type: '', enabled: true },
        { name: 'Pack C', address: 'AA:BB:CC:00:00:03', bms_type: 'daly_bms', enabled: true }
      ]));
      const list = () => controls.listDevices().filter(d => d.kind === 'bms');
      assert.deepStrictEqual(list().map(d => [d.name, d.settings.length]), [['Pack A', 2], ['Pack B', 0], ['Pack C', 0]], 'auto-typed pack waits for a read');
      assert.match(list().find(d => d.name === 'Pack C').note, /JBD and JK/);
      await ble.readBms('AA:BB:CC:00:00:02');   // a poll identifies Pack B
      assert.strictEqual(list().find(d => d.name === 'Pack B').settings.length, 2);
      assert.strictEqual(list().find(d => d.name === 'Pack B').profileName, 'JK BMS');
      assert.ok(!('__kind' in await ble.readBms('AA:BB:CC:00:00:01')), 'the type marker never reaches metrics');

      assert.deepStrictEqual(await controls.readSetting('Pack A', 'charging'), { value: 'on', inRange: true });
      controls.setSwitches({ enabled: false });
      assert.match((await controls.changeSetting({ device: 'Pack A', setting: 'charging', value: 'off' }, req)).error, /turned off/);
      assert.strictEqual(sent.length, 0);
      controls.setSwitches({ enabled: true });

      const r = await controls.changeSetting({ device: 'Pack A', setting: 'charging', value: 'off', expected: 'on' }, req);
      assert.deepStrictEqual(r, { success: true, value: 'off' });
      assert.deepStrictEqual(sent[0], { address: 'AA:BB:CC:00:00:01', bms_type: 'jbd_bms', switch: 'charge', on: false, charge_on: true, discharge_on: true, timeout: 25 },
        'JBD gets both current states (one command sets both)');
      assert.strictEqual(packs['AA:BB:CC:00:00:01'].dischrg_mosfet, 1, 'discharging untouched');
      assert.strictEqual(lastLog().outcome, 'done'); assert.strictEqual(lastLog().old_value, 'on'); assert.strictEqual(lastLog().new_value, 'off');

      assert.deepStrictEqual(await controls.changeSetting({ device: 'Pack A', setting: 'charging', value: 'off' }, req), { success: true, value: 'off', unchanged: true });
      assert.strictEqual(sent.length, 1, 'already off: nothing sent');
      for (const bad of ['maybe', '', 1, true, null]) assert.match((await controls.changeSetting({ device: 'Pack A', setting: 'charging', value: bad }, req)).error, /on or off/);
      const stale = await controls.changeSetting({ device: 'Pack A', setting: 'charging', value: 'on', expected: 'on' }, req);
      assert.match(stale.error, /changed since you looked/); assert.strictEqual(stale.current, 'off');

      protect = true;
      const prot = await controls.changeSetting({ device: 'Pack A', setting: 'charging', value: 'on' }, req);
      assert.strictEqual(prot.success, false); assert.strictEqual(prot.written, true); assert.match(prot.error, /still reports charging off.*protecting/);
      protect = false;
      flipOther = true;
      const both = await controls.changeSetting({ device: 'Pack B', setting: 'discharging', value: 'off' }, req);
      assert.strictEqual(both.success, false); assert.match(both.error, /Charging changed too/);
      flipOther = false;
      failNext = 'Device AA:BB:CC:00:00:02 not found — is it powered and in range?';
      const gone = await controls.changeSetting({ device: 'Pack B', setting: 'charging', value: 'on' }, req);
      assert.strictEqual(gone.success, false); assert.match(gone.error, /not found/); assert.strictEqual(lastLog().outcome, 'failed');
      // The frame went out but the reply was lost: the read-back decides.
      applyThenFail = true; failNext = 'Timed out waiting for the reply';
      const lost = await controls.changeSetting({ device: 'Pack B', setting: 'charging', value: 'on' }, req);
      assert.deepStrictEqual(lost, { success: true, value: 'on' }, 'switched although the reply was lost');
      assert.strictEqual(lastLog().outcome, 'done');
      failNext = 'Timed out waiting for the reply'; readFails = 'after';
      const unsure = await controls.changeSetting({ device: 'Pack B', setting: 'charging', value: 'off' }, req);
      assert.strictEqual(unsure.success, false); assert.strictEqual(unsure.written, true, 'may have happened: never reported as nothing written');
      assert.match(unsure.error, /may or may not/); assert.strictEqual(lastLog().outcome, 'unverified');
      applyThenFail = false; readFails = false;
      assert.match((await controls.changeSetting({ device: 'Pack C', setting: 'charging', value: 'off' }, req)).error, /not in this device's list/);
      assert.strictEqual(sent.filter(a => a.address === 'AA:BB:CC:00:00:03').length, 0, 'never sent to an unsupported pack');
      ble._setHelperForTests(null);
    });

    await check('server.js: /api/action needs the unlock and logs; Settings no longer writes directly', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
      assert.match(src, /app\.post\('\/api\/action', isAuthenticated, deviceControls\.requireUnlocked,/);
      assert.match(src, /app\.use\('\/api\/controls', isAuthenticated, require\('\.\/routes\/controls'\)\)/);
      const actions = fs.readFileSync(path.join(__dirname, '..', 'modules', 'deviceActions.js'), 'utf8');
      assert.ok((actions.match(/logged\('(done|failed)'/g) || []).length >= 3);
      const settings = fs.readFileSync(path.join(__dirname, '..', 'public', 'settings.js'), 'utf8');
      assert.ok(!/sendDongleRegisterWrite/.test(settings));
      assert.match(settings, /link\.href = '\/controls'/);
      for (const f of ['modules/dongle.js', 'modules/modbus.js']) assert.ok(!/parseInt\(value\) \|\| 0/.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')), `${f}: no "0 on a typo"`);
      // Every card source is behind "Allow device changes", checked before the device is looked up.
      const action = actions;
      assert.ok(action.indexOf('deviceControls.writeRefusal()') > 0 && action.indexOf('deviceControls.writeRefusal()') < action.indexOf('resolveActionDevice(source, spec.device'), 'switch checked for every source');
      assert.ok((action.match(/logged\('refused'/g) || []).length >= 3, 'refusals are logged');
      assert.match(action, /listedSettingFor\(device, entity\)[\s\S]*changeSetting\(/, 'listed dongle settings go through changeSetting');
    });

    await check('cards address listed settings by register; locked attempts are logged; LuxPower never clamps', async () => {
      assert.strictEqual(controls.listedSettingFor('Lux', 'holding:0x0069').name, 'eod_soc');
      assert.strictEqual(controls.listedSettingFor('Lux', '0x69').name, 'eod_soc');
      assert.strictEqual(controls.listedSettingFor('Lux', 105).name, 'eod_soc');
      assert.strictEqual(controls.listedSettingFor('Lux', 'input:0x0069'), null, 'input registers are not the setting');
      assert.strictEqual(controls.listedSettingFor('Lux', '0x0001'), null, 'unlisted register');
      assert.strictEqual(controls.listedSettingFor('Nope', '0x0069'), null);
      let status = 0;
      controls.requireUnlocked({ originalUrl: '/api/action', path: '/', body: { source: 'mqtt', entity: 'made/up/relay', action: 'turn_on' }, session: {}, ip: '127.0.0.9' },
        { status(c) { status = c; return this; }, json() { return this; } }, () => { throw new Error('should not pass'); });
      assert.strictEqual(status, 423);
      assert.strictEqual(lastLog().outcome, 'refused'); assert.strictEqual(lastLog().source, 'action:mqtt'); assert.strictEqual(lastLog().target, 'made/up/relay');
      const dsrc = fs.readFileSync(path.join(__dirname, '..', 'modules', 'dongle.js'), 'utf8');
      const lux = dsrc.slice(dsrc.indexOf('async function executeLuxpowerWrite'), dsrc.indexOf('async function executeLuxpowerWrite') + 3000);
      assert.ok(!/Math\.max\(raw, min\)|Math\.min\(raw, max\)/.test(lux), 'no clamping');
      assert.match(lux, /Must be between/);
    });
  } finally {
    dongle.stopDonglePolling();
    await fake.close();
  }
  console.log(`device controls: ${passed} passed`);
  checks.done(passed);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
