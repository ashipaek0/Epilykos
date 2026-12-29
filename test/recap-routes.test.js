'use strict';
const checks = require('./_checks');
/**
 * Annual recap routes (routes/recap.js at /api/recap): signed in, or visitors when the recap is shared, and then without
 * the lifetime baseline and, unless every reading is shared, without the battery and EV charging; a year still running
 * is not offered; a finished year is kept and worked out again when its history or the settings change.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-recap-routes-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
const database = require('../modules/database');
database.initializeDatabase();
const db = database.getDb();
const express = require('express');
const session = require('express-session');

// Ten days of 2024: 20 kWh of solar and 15 used a day, 8 discharged from the battery.
const YEAR = 2024;
const ins = db.prepare(`INSERT INTO history_5m (bucket_start, consumption_count, solar_count, battery_charge_count, battery_discharge_count,
  grid_import_count, grid_export_count, battery_soc_avg, battery_soc_count, daily_solar_last, daily_consumption_last, daily_battery_discharge_last)
  VALUES (?, 0, 0, 0, 0, 0, 0, 60, 1, ?, ?, ?)`);
const fill = (from, n) => db.transaction(() => {
  for (let i = 0; i < n; i++) {
    const start = Math.floor(new Date(YEAR, 5, from + i).getTime() / 1000), end = Math.floor(new Date(YEAR, 5, from + i + 1).getTime() / 1000);
    for (let t = start; t < end; t += 300) { const f = (t + 300 - start) / (end - start); ins.run(t, 20 * f, 15 * f, 8 * f); }
  }
})();
fill(1, 10);
database.setConfig('role_metrics', JSON.stringify({ daily_solar: 'pv_today', daily_consumption: 'load_today', daily_battery_discharge: 'bat_out', battery_soc: 'soc' }));
database.setConfig('battery_capacity_kwh', '10');

(async () => {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } }));
  app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
  app.get('/signout', (q, s) => { q.session.authenticated = false; s.send('ok'); });
  app.use('/api/recap', require('../routes/recap'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  let cookie = '';
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p,
      headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let t = ''; res.on('data', c => { t += c; });
      res.on('end', () => { if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0]; let j = null; try { j = JSON.parse(t); } catch { /* empty */ } resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  try {
    // Signed out, not shared: nothing.
    for (const [m, p] of [['GET', '/api/recap/years'], ['GET', `/api/recap/${YEAR}`], ['GET', '/api/recap/settings'], ['POST', '/api/recap/settings'], ['POST', `/api/recap/${YEAR}/recompute`], ['GET', '/api/recap/setup']]) {
      assert.strictEqual((await call(m, p, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p} signed out`);
    }
    await call('GET', '/signin');
    let r = await call('GET', '/api/recap/years');
    assert.ok(r.body.years.includes(YEAR) && !r.body.years.includes(new Date().getFullYear()), 'finished years only: ' + JSON.stringify(r.body));
    r = await call('GET', `/api/recap/${YEAR}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.energy.producedKwh, 200);
    assert.strictEqual(r.body.battery.cycles, 8);
    assert.strictEqual(typeof r.body.lifetime.baselineKwh, 'number');
    assert.strictEqual((await call('GET', `/api/recap/${new Date().getFullYear()}`)).status, 404, 'the year still running');
    assert.strictEqual((await call('GET', `/api/recap/${YEAR - 5}`)).status, 404, 'a year with no history');
    assert.strictEqual((await call('GET', '/api/recap/20x4')).status, 400);
    console.log('ok - a signed-in user gets the finished years and their recap');

    // Kept, and worked out again when the history changes.
    const kept = db.prepare('SELECT computed_at, inputs_hash FROM recap_cache WHERE year = ?').get(YEAR);
    assert.ok(kept, 'the finished year is kept');
    db.prepare('UPDATE recap_cache SET json = ? WHERE year = ?').run(JSON.stringify({ marker: true }), YEAR);
    assert.strictEqual((await call('GET', `/api/recap/${YEAR}`)).body.marker, true, 'served from what was kept');
    fill(11, 5);   // five more days arrive (an import)
    r = await call('GET', `/api/recap/${YEAR}`);
    assert.strictEqual(r.body.energy.producedKwh, 300, 'worked out again after the history changed');
    db.prepare('UPDATE recap_cache SET json = ? WHERE year = ?').run(JSON.stringify({ marker: true }), YEAR);
    r = await call('POST', '/api/recap/settings', { co2GPerKwh: 300 });
    assert.strictEqual(r.body.co2GPerKwh, 300);
    r = await call('GET', `/api/recap/${YEAR}`);
    assert.strictEqual(r.body.impact.co2AvoidedKg, 90, 'worked out again after a settings change');
    db.prepare('UPDATE recap_cache SET json = ? WHERE year = ?').run(JSON.stringify({ marker: true }), YEAR);
    r = await call('POST', `/api/recap/${YEAR}/recompute`);
    assert.strictEqual(r.body.energy.producedKwh, 300, 'recompute on request');
    console.log('ok - a finished year is kept, and worked out again when its history or the settings change');
    r = await call('GET', '/api/recap/setup');
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.metrics) && r.body.years.includes(YEAR));
    assert.strictEqual(r.body.fallbacks.batteryKwh, 10, 'the Prices and savings capacity, shown as the fallback');
    assert.strictEqual(r.body.pvgisReady, false, 'no location set');

    // Turned off: nothing is offered, to you or anyone; turned back on, everything returns.
    await call('POST', '/api/recap/settings', { enabled: false });
    r = await call('GET', '/api/recap/years');
    assert.deepStrictEqual(r.body.years, [], 'no years offered while off, even signed in');
    assert.strictEqual((await call('GET', `/api/recap/${YEAR}`)).status, 404, 'no recap page while off, even signed in');
    assert.strictEqual((await call('GET', '/api/recap/setup')).body.settings.enabled, false);
    await call('POST', '/api/recap/settings', { enabled: true });
    assert.ok((await call('GET', '/api/recap/years')).body.years.includes(YEAR), 'back on');
    assert.strictEqual((await call('GET', `/api/recap/${YEAR}`)).status, 200);
    console.log('ok - turned off, the recap is hidden from everyone, you included');

    // Shared with visitors.
    await call('POST', '/api/recap/settings', { public: true });
    database.setConfig('public_share_all_metrics', 'false');   // visitors see only some readings
    await call('GET', '/signout');
    r = await call('GET', `/api/recap/${YEAR}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.energy.producedKwh, 300);
    assert.ok(!('baselineKwh' in r.body.lifetime), 'no baseline for a visitor');
    assert.strictEqual(r.body.battery.available, false, 'no battery unless every reading is shared');
    assert.strictEqual((await call('GET', '/api/recap/settings')).status, 401, 'settings stay private');
    database.setConfig('public_share_all_metrics', 'true');
    require('../modules/publicMetrics').resetCache();
    r = await call('GET', `/api/recap/${YEAR}`);
    assert.strictEqual(r.body.battery.cycles, 12, 'every reading shared: the battery too (15 days × 8 kWh ÷ 10)');
    console.log('ok - visitors see it when it is shared, without the private parts');
  } finally {
    server.close();
  }
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
