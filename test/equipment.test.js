'use strict';
const checks = require('./_checks');
/**
 * The Equipment card's data and routes (modules/equipment.js, routes/equipment.js at /api/equipment):
 * - what the devices report (firmware tidied, ratings from either profile's names, serials kept apart) and what the owner typed
 *   are merged, each value with its place, and a value nobody supplied is left out;
 * - the figures worked out from readings (best output against the panels, cycles) and the checks are right;
 * - a visitor gets nothing unless the card is shared, and even then never a serial number, a date, a note or the checks;
 * - the full serials come only from /serial and only for a signed-in user; nothing else carries them;
 * - typed details are checked and trimmed, and /api/settings cannot write them.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-equipment-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
const database = require('../modules/database');
database.initializeDatabase();
const db = database.getDb();
const equipment = require('../modules/equipment');
const express = require('express');
const session = require('express-session');

const SERIAL = 'AX5K2310004821';
const put = db.prepare('INSERT OR REPLACE INTO latest_metrics (metric, value, value_text, timestamp, unit) VALUES (?, ?, ?, ?, ?)');
const now = new Date();
const ts = Math.floor(now.getTime() / 1000);
const reading = (metric, value, valueText = null, unit = '') => put.run(metric, value, valueText, ts, unit);

(async () => {
  // ── Nothing known yet ──
  let v = equipment.view({ authed: true, now });
  assert.strictEqual(v.visible, true);
  assert.strictEqual(v.inverter.known, false, 'no readings and nothing typed: the inverter is not known');
  assert.strictEqual(v.inverter.firmware, null);
  assert.deepStrictEqual(v.checks, [], 'no checks without figures to judge');

  // ── What the inverter reports (Voltronic names) ──
  reading('firmware_version', null, 'VERFW:00072.70');
  reading('rating_output_power', 5000, null, 'W');
  reading('rating_output_voltage', 230, null, 'V');
  reading('rating_battery_voltage', 48, null, 'V');
  reading('setting_battery_type_label', null, 'Lithium');
  reading('inverter_mode', null, 'Line');
  reading('serial_number', null, SERIAL);
  equipment.invalidate();
  v = equipment.view({ authed: true, now });
  assert.strictEqual(v.inverter.firmware, '72.70', 'VERFW:00072.70 is shown as 72.70');
  assert.strictEqual(equipment.tidyFirmware('1049-1023-C007'), '1049-1023-C007', 'hex groups (Deye) are kept whole');
  assert.strictEqual(v.inverter.ratedPowerW, 5000);
  assert.strictEqual(v.inverter.ratedVoltage, 230);
  assert.strictEqual(v.inverter.batteryType, 'Lithium');
  assert.strictEqual(v.inverter.loadPercent, null, 'no load reading: no ring');
  reading('load_percent', 8.6, null, '%'); equipment.invalidate();
  v = equipment.view({ authed: true, now });
  assert.strictEqual(v.inverter.loadPercent, 9, 'the inverter load, rounded');
  assert.strictEqual(v.inverter.known, true);
  assert.deepStrictEqual(v.inverter.serials, [{ unit: null, masked: '••••4821' }], 'a signed-in view carries the serial masked');
  assert.ok(!JSON.stringify(v).includes(SERIAL), 'and never in full');
  // Phocos names, and one serial per unit.
  reading('rated_output_power', 3000, null, 'W');
  reading('unit1_serial_number', null, 'PH0000007712');
  reading('unit2_serial_number', null, 'PH0000007730');
  reading('unit3_serial_number', null, '0000000000');
  equipment.invalidate();
  v = equipment.view({ authed: true, now });
  assert.strictEqual(v.inverter.ratedPowerW, 3000, 'the Phocos name is read (rated_ before rating_)');
  assert.strictEqual(v.inverter.units, 2, 'an empty unit serial (all zeros) is not a unit');
  assert.deepStrictEqual(v.inverter.serials.map(s => s.masked), ['••••4821', '••••7712', '••••7730']);
  db.prepare("DELETE FROM latest_metrics WHERE metric IN ('rated_output_power','unit1_serial_number','unit2_serial_number','unit3_serial_number')").run();
  assert.strictEqual(v.panels.bestTodayW, null, 'no solar recorded: unknown, not 0 W');
  assert.strictEqual(v.panels.ofRatedPercent, null);
  console.log('ok - the inverter\'s firmware, ratings and serials are read from either profile\'s names, serials masked');

  // ── Typed details are checked ──
  const saved = equipment.saveSettings({
    public: 'yes', inverter: { make: ' Voltronic ', model: 'Axpert King 5 kW', installed: '2024-03-14', warrantyEnd: '2999-02-30', notes: 'x'.repeat(500) },
    panels: [{ brand: 'Jinko', wp: 550, count: 12 }, { wp: -5, count: 'many' }],
    battery: { chemistry: 'lithium', ah: 280, voltage: 51.2, usableKwh: 10, ratedCycles: 6000, installed: '2024-03-14', warrantyEnd: 'soon', make: 'JBD' },
    stray: 'dropped',
  });
  assert.strictEqual(saved.public, false, 'only true shares the card');
  assert.strictEqual(saved.inverter.make, 'Voltronic', 'trimmed');
  assert.strictEqual(saved.inverter.warrantyEnd, null, 'an impossible date is dropped');
  assert.strictEqual(saved.inverter.notes.length, 300);
  assert.deepStrictEqual(saved.panels[1], { brand: '', wp: null, count: null }, 'bad numbers are dropped');
  assert.strictEqual(saved.battery.warrantyEnd, null);
  assert.ok(!('stray' in saved));
  assert.strictEqual(equipment.cleanSettings({ battery: { chemistry: 'steam' } }).battery.chemistry, '', 'only known chemistries');
  console.log('ok - typed details are checked and trimmed');

  // ── Panels and battery from the settings and the readings ──
  database.setConfig('solar_arrays', JSON.stringify([{ name: 'Roof A', kwp: 6.6, tilt: 15, azimuth: 180 }, { name: 'Roof B', kwp: 2, tilt: 10, azimuth: 95 }]));
  database.setConfig('solar_latitude', '6.5');
  // Solar power today: peaked at 4.6 kW. Twenty days ago 4.95 kW.
  const insert = db.prepare('INSERT OR REPLACE INTO history (timestamp, solar) VALUES (?, ?)');
  insert.run(ts - 600, 4600); insert.run(ts - 20 * 86400, 4950);
  equipment.invalidate();
  v = equipment.view({ authed: true, now });
  assert.strictEqual(v.panels.totalKwp, 8.6);
  assert.strictEqual(v.panels.arrays[0].brand, 'Jinko');
  assert.strictEqual(v.panels.arrays[0].count, 12);
  assert.strictEqual(v.panels.arrays[1].count, undefined, 'a panel count needs both the count and the watts');
  assert.strictEqual(v.panels.arrays[1].facing, 'east');
  assert.strictEqual(v.panels.bestTodayW, 4600);
  assert.strictEqual(v.panels.best30W, 4950);
  assert.strictEqual(v.panels.ofRatedPercent, 58, '4.95 kW of 8.6 kWp');
  assert.strictEqual(v.battery.nominalKwh, 14.3, '280 Ah × 51.2 V');
  assert.strictEqual(v.battery.usableKwh, 10);
  assert.strictEqual(v.battery.cycles, null, 'no discharge counter mapped: no cycles, not zero');
  // Cycles from the mapped daily discharge counter.
  database.setConfig('role_metrics', JSON.stringify({ daily_battery_discharge: 'bat_out' }));
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3);
  const mi = db.prepare('INSERT INTO metrics (timestamp, metric, value) VALUES (?, ?, ?)');
  for (let d = 0; d < 3; d++) for (let h = 1; h <= 3; h++) mi.run(Math.floor(new Date(day.getFullYear(), day.getMonth(), day.getDate() + d, h * 6).getTime() / 1000), 'bat_out', h * 3.5);   // 10.5 kWh a day
  equipment.invalidate();
  v = equipment.view({ authed: true, now, db });
  assert.ok(v.battery.cycles >= 2 && v.battery.cycles <= 3, `about 3 days × 10.5 kWh ÷ 10 kWh usable is 3 cycles (${v.battery.cycles})`);
  console.log('ok - panels, best output against rated and cycles are worked out from the settings and readings');

  // ── Checks ──
  const titles = v.checks.map(c => `${c.level}:${c.title}`);
  assert.ok(titles.includes('warn:Panels to inverter'), `8.6 kWp on 5 kW is 1.72: ${titles}`);
  assert.ok(titles.includes('ok:Battery type'), 'Lithium inverter, lithium battery');
  assert.ok(titles.includes('warn:Roof B direction'), 'east-facing is more than 45° from south');
  assert.ok(!titles.some(t => /Roof A direction/.test(t)), 'south-facing is fine');
  assert.ok(!titles.some(t => /Battery voltage/.test(t)), '48 V against 51.2 V is close enough');
  let c = equipment.buildChecks({ id: { batteryType: 'AGM', batteryVoltage: 24 }, arrays: [], inverter: {}, battery: { chemistry: 'lithium', voltage: 51.2 }, totalKwp: 0, today: '2026-12-29' });
  assert.deepStrictEqual(c.map(x => `${x.level}:${x.title}`), ['warn:Battery type', 'warn:Battery voltage'], 'lead-acid set on the inverter, lithium entered; 24 V against 51.2 V');
  c = equipment.buildChecks({ id: {}, arrays: [], inverter: { warrantyEnd: '2027-01-20' }, battery: { warrantyEnd: '2026-12-01' }, totalKwp: 0, today: '2026-12-29' });
  assert.deepStrictEqual(c.map(x => x.title), ['Inverter warranty', 'Battery warranty']);
  assert.match(c[0].text, /in 22 days/); assert.match(c[1].text, /Ended on 2026-12-01/);
  assert.strictEqual(equipment.chemistryOf('Pylontech'), 'lithium');
  assert.strictEqual(equipment.chemistryOf('User defined'), null, 'a user-defined profile is not judged');
  console.log('ok - the checks say what the figures say, and nothing when they cannot judge');

  // ── A visitor ──
  equipment.invalidate();
  assert.deepStrictEqual(equipment.view({ authed: false, now }), { visible: false, reason: 'private' }, 'not shared: nothing');
  equipment.saveSettings({ ...equipment.loadSettings(), public: true });
  const visitor = equipment.view({ authed: false, now });
  assert.strictEqual(visitor.visible, true);
  assert.strictEqual(visitor.inverter.firmware, '72.70', 'shared: the equipment itself is visible');
  for (const gone of ['serials', 'installed', 'warrantyEnd', 'notes', 'age']) assert.ok(!(gone in visitor.inverter), `a visitor gets no inverter.${gone}`);
  for (const gone of ['installed', 'warrantyEnd', 'age']) assert.ok(!(gone in visitor.battery), `a visitor gets no battery.${gone}`);
  assert.ok(!('checks' in visitor) && !('settings' in visitor));
  const body = JSON.stringify(visitor);
  assert.ok(!body.includes(SERIAL) && !body.includes('4821') && !body.includes('7712'), 'no serial, not even the last digits');
  console.log('ok - a visitor gets nothing unless it is shared, and then no serials, dates, notes or checks');

  // ── The routes ──
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } }));
  app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
  app.get('/signout', (q, s) => { q.session.authenticated = false; s.send('ok'); });
  app.use('/api/equipment', require('../routes/equipment'));
  app.use('/api/settings', require('../routes/settings'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  let cookie = '';
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p,
      headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let t = ''; res.on('data', x => { t += x; });
      res.on('end', () => { if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0]; let j = null; try { j = JSON.parse(t); } catch { /* empty */ } resolve({ status: res.statusCode, body: j, text: t, headers: res.headers }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  try {
    // Signed out, shared: the public view, no serial endpoint, no settings.
    let r = await call('GET', '/api/equipment');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.visible, true);
    assert.ok(!r.text.includes(SERIAL) && !r.text.includes('4821'), 'the public response has no serial');
    assert.strictEqual(r.headers['cache-control'], 'no-store');
    for (const [m, p] of [['GET', '/api/equipment/serial'], ['GET', '/api/equipment/settings'], ['POST', '/api/equipment/settings']]) {
      assert.strictEqual((await call(m, p, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p} signed out`);
    }
    // Not shared: a visitor is told it is private.
    equipment.saveSettings({ ...equipment.loadSettings(), public: false });
    r = await call('GET', '/api/equipment');
    assert.deepStrictEqual(r.body, { visible: false, reason: 'private' });
    // Signed in.
    await call('GET', '/signin');
    r = await call('GET', '/api/equipment');
    assert.strictEqual(r.body.authed, true); assert.ok(r.body.checks.length > 0);
    assert.ok(!r.text.includes(SERIAL), 'even signed in, the normal response has the masked serial only');
    r = await call('GET', '/api/equipment/serial');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.headers['cache-control'], 'no-store');
    assert.ok(r.body.serials.some(s => s.serial === SERIAL), 'the full serial comes from /serial');
    r = await call('POST', '/api/equipment/settings', { public: true, inverter: { model: 'Axpert' }, battery: { ah: 100 } });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.public, true);
    assert.strictEqual((await call('GET', '/api/equipment/settings')).body.inverter.model, 'Axpert');
    // /api/settings cannot write them.
    r = await call('POST', '/api/settings', { equipment_settings: JSON.stringify({ public: false, inverter: { model: 'Forged' } }) });
    assert.strictEqual(equipment.loadSettings().inverter.model, 'Axpert', 'the general settings route refuses the key');
    // Signed out again: shared, so public; /serial stays closed.
    await call('GET', '/signout');
    assert.strictEqual((await call('GET', '/api/equipment/serial')).status, 401);
    assert.ok(!(await call('GET', '/api/equipment')).text.includes('4821'));
  } finally { server.close(); }
  console.log('ok - the routes: serials only from /serial for a signed-in user, settings signed in only, the general settings route cannot write them');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
