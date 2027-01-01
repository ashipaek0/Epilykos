'use strict';
const checks = require('./_checks');
/**
 * The Sun tracker and Sky map cards (modules/sunCards.js, routes/sun.js, public/js/components/sunMath.js and sunScene.js):
 * - sunrise, noon, sunset and the sun's position agree with published times, through clock changes and near the poles;
 * - what the panels catch follows their tilt and direction;
 * - each array is drawn once, where its direction stays true, and text from settings never reaches the drawing;
 * - a visitor gets nothing unless the owner shares the cards, and then a rounded place; only a signed-in user shares them.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-sun-')));
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
const database = require('../modules/database');
database.initializeDatabase();
const sunCards = require('../modules/sunCards');
const express = require('express');
const session = require('express-session');
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, expected ${b} ± ${by}`);
const hm = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

(async () => {
  const M = await import('../public/js/components/sunMath.js'), S = await import('../public/js/components/sunScene.js');

  // ── Times and positions ──
  const london = { lat: 51.5, lon: -0.13, timeZone: 'Europe/London' };
  let d = M.sunDay(london, 2027, M.dayNumber(2027, 6, 21));
  near(d.rise, hm('4:43'), 2, 'London sunrise, 21 June (summer time)'); near(d.set, hm('21:21'), 2, 'London sunset, 21 June'); near(d.top.alt, 61.9, 0.3, 'its height at noon');
  d = M.sunDay(london, 2027, M.dayNumber(2027, 12, 21));
  near(d.rise, hm('8:04'), 2, 'London sunrise, 21 December'); near(d.set, hm('15:53'), 2, 'London sunset, 21 December');
  assert.strictEqual(d.length, d.set - d.rise); near(d.top.az, 180, 1, 'due south at its highest');
  d = M.sunDay({ lat: -33.87, lon: 151.21, timeZone: 'Australia/Sydney' }, 2027, M.dayNumber(2027, 12, 21));
  near(d.rise, hm('5:41'), 2, 'Sydney sunrise, 21 December (summer time)'); near(d.set, hm('20:05'), 2, 'Sydney sunset'); assert.ok(d.top.az < 5 || d.top.az > 355, 'north at its highest');
  const north = { lat: 69.65, lon: 18.96, timeZone: 'Europe/Oslo' };
  d = M.sunDay(north, 2027, 172); assert.deepStrictEqual([d.rise, d.set, d.length], [null, null, 1440], 'up all day');
  d = M.sunDay(north, 2027, 355); assert.deepStrictEqual([d.rise, d.set, d.length], [null, null, 0], 'down all day');
  // A time zone that is not the place's own: the day still has its full length although the sun sets after midnight.
  d = M.sunDay({ lat: 0, lon: -120, timeZone: 'UTC' }, 2027, 80); assert.ok(d.set < d.rise); near(d.length, 727, 4, 'the day at the equator');
  assert.strictEqual(M.zoneOffset('Europe/London', 2027, 10), 0); assert.strictEqual(M.zoneOffset('Europe/London', 2027, 180), 60); assert.strictEqual(M.zoneOffset('Pacific/Kiritimati', 2027, 1), 840);
  assert.strictEqual(M.zoneOffset('Not/AZone', 2027, 180), 0, 'an unknown zone is UTC, not a broken card');
  assert.deepStrictEqual(M.localNow('Africa/Lagos', new Date('2027-12-31T23:30:00Z')), { year: 2028, day: 1, minute: 30 }, 'the site is already in the new year');
  assert.strictEqual(M.daysIn(2028), 366); assert.strictEqual(M.dayNumber(2028, 12, 31), 366);
  assert.strictEqual(M.compass(359), 'N'); assert.strictEqual(M.compass(135), 'SE');
  console.log('ok - sunrise, sunset and position agree with published times, through clock changes and near the poles');

  // ── What the panels catch ──
  const south = { kwp: 5, tilt: 30, azimuth: 180 }, sun = (alt, az) => { const r = Math.PI / 180, c = Math.cos(alt * r); return { alt, az, E: c * Math.sin(az * r), N: c * Math.cos(az * r), U: Math.sin(alt * r) }; };
  near(M.directShare(sun(60, 180), south), 1, 1e-9, 'straight on'); near(M.directShare(sun(30, 180), south), Math.cos(Math.PI / 6), 1e-9, '30° off');
  assert.strictEqual(M.directShare(sun(10, 0), south), 0, 'behind the panels'); assert.strictEqual(M.directShare(sun(-5, 180), south), 0, 'night');
  assert.strictEqual(M.clearSkyKw(sun(-1, 180), [south]), 0); assert.strictEqual(M.clearSkyKw(sun(40, 180), []), 0);
  const full = M.clearSkyKw(sun(60, 180), [south], 0.9); assert.ok(full > 4 && full <= 5, `near its rating, never above: ${full}`);
  assert.ok(M.clearSkyKw(sun(90, 0), [{ kwp: 5, tilt: 0, azimuth: 0 }], 1) <= 5); near(M.clearSkyKw(sun(60, 180), [south, south], 0.9), 2 * full, 1e-9, 'arrays add up');
  console.log('ok - what the panels catch follows their tilt and direction, and never passes their rating');

  // ── The drawing ──
  const A = (azimuth, tilt, kwp = 5, name = 'x') => ({ azimuth, tilt, kwp, name });
  let p = S.planHouse([A(90, 20, 2), A(270, 20, 4)]); assert.strictEqual(p.azimuth, 270, 'the biggest array sets the roof'); assert.strictEqual(p.back.azimuth, 90); assert.strictEqual(p.stands.length, 0);
  p = S.planHouse([A(180, 15), A(185, 15, 1), A(255, 30, 1), A(180, 90, 1)]); assert.deepStrictEqual(p.stands.map(s => s.array.azimuth), [255, 180], 'same roof: not drawn twice; others stand on their own'); assert.ok(Math.abs(p.stands[1].at - 180) >= 44, 'not on top of the house front');
  assert.strictEqual(S.planHouse([], -34).azimuth, 0); assert.strictEqual(S.planHouse([], 9).azimuth, 180); assert.strictEqual(S.planHouse([A(180, 80)]).front, null, 'too steep for a roof');
  const many = Array.from({ length: 20 }, (_, i) => A(i * 18, (i * 7) % 91, 1 + i / 10, '<img src=x onerror=alert(1)>'));
  p = S.planHouse(many); assert.ok(p.stands.length <= 6); p.stands.forEach((s, i) => p.stands.slice(i + 1).forEach(o => assert.ok(Math.abs(((s.at - o.at) % 360 + 540) % 360 - 180) >= 44, 'stands do not overlap')));
  for (const arrays of [[], [A(0, 0)], [A(180, 15)], [A(180, 45), A(0, 5)], [A(90, 90)], many]) for (const lat of [-90, -34, 0, 52, 90]) for (const minute of [0, 420, 720]) for (const view of [0, 77, 180]) {
    const site = { lat, lon: 0, timeZone: 'UTC' }, day = M.sunDay(site, 2027, 100), at = day.at(minute), o = { arrays, plan: S.planHouse(arrays, lat), view, sun: at, day, june: M.sunDay(site, 2027, 172), december: null, id: 'sun1' };
    for (const m of [S.sceneMarkup(o), S.skyMarkup(o)]) if (/NaN|Infinity|undefined|onerror|<img/.test(m)) assert.fail(`bad markup at ${lat}° ${minute} min, ${arrays.length} arrays`);
  }
  assert.ok(true); console.log('ok - each array is drawn once with its direction kept, for any place and panels, and no text from settings is in the drawing');

  // ── Who sees what ──
  assert.deepStrictEqual(sunCards.view({ authed: false }), { visible: false, reason: 'private' }, 'not shared: nothing');
  assert.strictEqual(sunCards.view({ authed: true }).place, null, 'no location saved: none, not 0° 0°');
  database.setConfig('solar_latitude', '0'); database.setConfig('solar_longitude', '-0.4');
  assert.deepStrictEqual(sunCards.view({ authed: true }).place, { lat: 0, lon: -0.4, rounded: false }, 'the equator is a place');
  database.setConfig('solar_latitude', '12.3456'); database.setConfig('solar_longitude', '-34.5678'); database.setConfig('solar_loss_factor', '0.8');
  database.setConfig('solar_arrays', JSON.stringify([{ name: 'Roof', kwp: 5, tilt: 15, azimuth: -90 }]));
  const v = sunCards.view({ authed: true });
  assert.deepStrictEqual(v.arrays, [{ name: 'Roof', kwp: 5, tilt: 15, azimuth: 270 }]); assert.strictEqual(v.lossFactor, 0.8); assert.strictEqual(v.shared, false);

  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } }));
  app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
  app.get('/signout', (q, s) => { q.session.authenticated = false; s.send('ok'); });
  app.use('/api/sun', require('../routes/sun'));
  app.use('/api/settings', require('../routes/settings'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  let cookie = '';
  const call = (method, url, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let t = ''; res.on('data', x => { t += x; });
      res.on('end', () => { if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0]; let j = null; try { j = JSON.parse(t); } catch { /* empty */ } resolve({ status: res.statusCode, body: j, text: t, headers: res.headers }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  try {
    assert.deepStrictEqual((await call('GET', '/api/sun')).body, { visible: false, reason: 'private' });
    assert.strictEqual((await call('POST', '/api/sun/share', { public: true })).status, 401, 'a visitor cannot share the cards');
    await call('GET', '/signin');
    assert.strictEqual((await call('POST', '/api/sun/share', { public: 'yes' })).body.public, false, 'only true shares them');
    await call('POST', '/api/settings', { sun_cards_public: 'true' }); assert.strictEqual(sunCards.isShared(), false, '/api/settings cannot switch sharing on');
    assert.strictEqual((await call('POST', '/api/sun/share', { public: true })).body.public, true);
    assert.strictEqual((await call('GET', '/api/sun')).body.place.lat, 12.3456, 'the owner still gets the exact place');
    await call('GET', '/signout');
    const r = await call('GET', '/api/sun');
    assert.deepStrictEqual(r.body.place, { lat: 12, lon: -35, rounded: true }); assert.ok(!/12\.3|34\.5/.test(r.text), 'the exact place is nowhere in the answer'); assert.ok(!('shared' in r.body)); assert.strictEqual(r.headers['cache-control'], 'no-store');
  } finally { server.close(); }
  console.log('ok - visitors get nothing unless the cards are shared, then a rounded place, and only a signed-in user shares them');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
