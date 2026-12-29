'use strict';
const checks = require('./_checks');
/**
 * The Hardware and software card (modules/hardwareInfo.js, routes/hardware.js at /api/hardware):
 * - the readings are parsed from what the system gives (model, memory, OS name, temperature), and a missing or odd value
 *   is left out, never turned into 0;
 * - a visitor gets nothing unless the owner shares the card, and then no host name, address, backup time or database size;
 * - sharing is switched by a signed-in user only, and /api/settings cannot write it.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-hardware-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
const database = require('../modules/database');
database.initializeDatabase();
const hw = require('../modules/hardwareInfo');
const express = require('express');
const session = require('express-session');

(async () => {
  assert.strictEqual(hw.parseModel('Raspberry Pi 5 Model B Rev 1.0\0'), 'Raspberry Pi 5 Model B Rev 1.0', 'the NUL the kernel adds is dropped');
  assert.strictEqual(hw.parseModel('\0'), null); assert.strictEqual(hw.parseModel(null), null);
  assert.strictEqual(hw.memoryGb('MemTotal:        8131816 kB\n'), 8, 'a Pi sold as 8 GB reports about 7.75 GiB');
  assert.strictEqual(hw.memoryGb('MemTotal:        4046000 kB'), 4);
  assert.strictEqual(hw.memoryGb('MemTotal:        1000000 kB'), 1);
  assert.strictEqual(hw.memoryGb('MemTotal:         400000 kB'), 0.5);
  assert.strictEqual(hw.memoryGb('nothing'), null);
  assert.strictEqual(hw.parseOsRelease('NAME="Debian GNU/Linux"\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n'), 'Debian GNU/Linux 12 (bookworm)');
  assert.strictEqual(hw.parseOsRelease('PRETTY_NAME=Alpine'), 'Alpine'); assert.strictEqual(hw.parseOsRelease(''), null);
  assert.strictEqual(hw.parseTemperature('54300\n'), 54.3);
  for (const bad of [null, undefined, '', 'abc', '999999', '-90000']) assert.strictEqual(hw.parseTemperature(bad), null, `${bad} is not a temperature`);
  console.log('ok - the model, memory, system name and temperature are read from what the system gives, and bad values are left out');

  // A box that exposes nothing: the card still works from what Node knows.
  const none = () => null;
  assert.deepStrictEqual(hw.view({ authed: false, read: none }), { visible: false, reason: 'private' }, 'not shared: nothing');
  let v = hw.view({ authed: true, read: none });
  assert.strictEqual(v.machine.model, null); assert.strictEqual(v.machine.tempC, null, 'no temperature file: no temperature, not 0');
  assert.strictEqual(v.machine.memoryGb, null); assert.strictEqual(v.software.os, null);
  assert.ok(v.machine.cpuCores > 0 && v.software.node && v.software.kernel, 'what Node knows is still shown');
  // A Pi.
  const files = { '/proc/device-tree/model': 'Raspberry Pi 5 Model B Rev 1.0\0', '/proc/meminfo': 'MemTotal: 8131816 kB\n', '/etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n', '/sys/class/thermal/thermal_zone0/temp': '51234\n' };
  const piRead = p => (p in files ? files[p] : null);
  v = hw.view({ authed: true, read: piRead, now: new Date(Date.now() + 20000) });
  assert.strictEqual(v.machine.isPi, true); assert.strictEqual(v.machine.memoryGb, 8); assert.strictEqual(v.machine.tempC, 51.2);
  assert.strictEqual(v.software.os, 'Debian GNU/Linux 12 (bookworm)');
  assert.ok(v.machine.diskUsedPercent >= 0 && v.machine.diskUsedPercent <= 100, 'disk use is a percentage');
  assert.ok('network' in v && 'databaseMb' in v.software && 'lastBackupAt' in v.software, 'a signed-in view has the private parts');
  console.log('ok - a system that exposes little still shows what it can, and a Pi shows its model, memory, system and temperature');

  // A visitor, with the card shared.
  hw.setShared(true);
  const visitor = hw.view({ authed: false, read: piRead, now: new Date(Date.now() + 40000) });
  assert.strictEqual(visitor.visible, true); assert.strictEqual(visitor.machine.model, 'Raspberry Pi 5 Model B Rev 1.0');
  for (const gone of ['network', 'shared']) assert.ok(!(gone in visitor), `a visitor gets no ${gone}`);
  for (const gone of ['hostname']) assert.ok(!(gone in visitor.machine), `a visitor gets no machine.${gone}`);
  for (const gone of ['databaseMb', 'historyDays', 'lastBackupAt']) assert.ok(!(gone in visitor.software), `a visitor gets no software.${gone}`);
  console.log('ok - a visitor sees the card only when shared, and then without host name, address, backup time or database size');

  // Routes.
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } }));
  app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
  app.get('/signout', (q, s) => { q.session.authenticated = false; s.send('ok'); });
  app.use('/api/hardware', require('../routes/hardware'));
  app.use('/api/settings', require('../routes/settings'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  let cookie = '';
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let t = ''; res.on('data', x => { t += x; });
      res.on('end', () => { if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0]; let j = null; try { j = JSON.parse(t); } catch { /* empty */ } resolve({ status: res.statusCode, body: j, text: t, headers: res.headers }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  try {
    let r = await call('GET', '/api/hardware');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.visible, true, 'shared: a visitor sees it'); assert.strictEqual(r.headers['cache-control'], 'no-store');
    assert.ok(!('network' in r.body));
    assert.strictEqual((await call('POST', '/api/hardware/share', { public: false })).status, 401, 'a visitor cannot change sharing');
    await call('GET', '/signin');
    r = await call('POST', '/api/hardware/share', { public: false });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.public, false);
    r = await call('POST', '/api/hardware/share', { public: 'yes' });
    assert.strictEqual(r.body.public, false, 'only true shares it');
    assert.strictEqual((await call('GET', '/api/hardware')).body.authed, true);
    await call('POST', '/api/settings', { hardware_card_public: 'true' });
    assert.strictEqual(hw.isShared(), false, '/api/settings cannot switch sharing on');
    await call('POST', '/api/hardware/share', { public: true });
    await call('GET', '/signout');
    assert.strictEqual((await call('GET', '/api/hardware')).body.visible, true);
    assert.ok(!('network' in (await call('GET', '/api/hardware')).body));
  } finally { server.close(); }
  console.log('ok - routes: the card is public only when shared, sharing is switched by a signed-in user only, and /api/settings cannot write it');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
