'use strict';
const checks = require('./_checks');
/**
 * API v1 (routes/v1.js, modules/apiV1Spec.js):
 * - the OpenAPI description lists exactly the routes there are;
 * - signed out or with a bad token: 401 in the v1 error shape; each token scope may do its part only;
 * - readings, history, devices, settings, automations, notices and health reply in the documented shapes;
 * - changes go through the same checks: validation, the unlock (a browser session must unlock first),
 *   "Allow device changes", the expected value; and they are logged with the token's name;
 * - an automation read from GET can be sent back to PUT unchanged.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-api-v1-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
process.env.API_TOKENS_FILE = path.join(tmp, 'data', 'api-tokens.json');
const database = require('../modules/database');
database.initializeDatabase();
const express = require('express');
const session = require('express-session');
const apiTokens = require('../modules/apiTokens');
const { csrfProtection, csrfToken } = require('../modules/csrfProtection');
const controls = require('../modules/deviceControls');
const v1 = require('../routes/v1');
const { spec } = require('../modules/apiV1Spec');

(async () => {
  // ── The description matches the routes ──
  const routes = new Set();
  for (const layer of v1.stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) routes.add(`${m.toUpperCase()} ${layer.route.path.replace(/:(\w+)/g, '{$1}')}`);
  }
  const described = new Set();
  for (const [p, item] of Object.entries(spec().paths)) for (const m of Object.keys(item)) described.add(`${m.toUpperCase()} ${p}`);
  assert.deepStrictEqual([...routes].filter(r => !described.has(r)), [], 'every route is described');
  assert.deepStrictEqual([...described].filter(r => !routes.has(r)), [], 'everything described exists');
  assert.strictEqual(spec().openapi, '3.1.0');
  console.log(`ok - the OpenAPI description lists exactly the ${routes.size} routes`);

  // ── A box with something on it ──
  database.setConfig('tuya_devices', JSON.stringify([{ name: 'Geyser', enabled: true, dps: { relay: 1 } }]));
  const nowS = Math.floor(Date.now() / 1000);
  const db = database.getDb();
  const put = db.prepare('INSERT INTO latest_metrics (metric, value, timestamp, unit) VALUES (?, ?, ?, ?)');
  put.run('battery_soc', 87, nowS - 30, '%');
  put.run('grid_power', -1200, nowS - 30, 'W');
  const hist = db.prepare('INSERT INTO metrics (metric, value, timestamp) VALUES (?, ?, ?)');
  for (let i = 0; i < 12; i++) hist.run('battery_soc', 80 + i / 2, nowS - 3600 + i * 300);

  // A fake inverter with one setting, behind the real change checks' outcomes.
  let inverterValue = 40;
  const sent = [];
  controls.listDevices = () => [{ name: 'Inverter 1', kind: 'dongle', profile: 'geta', profileName: 'GETA 3K6', register: 1,
    settings: [{ type: 'number', name: 'charge_current', label: 'Charge current', unit: 'A', min: 0, max: 100, step: 1, register: 101, scale: 1 }] }];
  controls.readSetting = async () => ({ value: inverterValue, inRange: true });
  controls.changeSetting = async (p, req) => {
    sent.push({ ...p, by: req.apiToken ? req.apiToken.name : 'session' });
    if (p.expected !== inverterValue) return { success: false, error: `It changed since you looked: it is now ${inverterValue}.`, current: inverterValue };
    if (p.value > 100) return { success: false, error: 'Out of range' };
    inverterValue = p.value;
    return { success: true, value: inverterValue };
  };

  const tokens = {};
  for (const scope of apiTokens.SCOPES) tokens[scope] = apiTokens.create({ name: `t-${scope}`, scope }).token;

  const app = express();
  // As server.js: a rate limit on every request, and a cookie that is Secure whenever the request is HTTPS.
  app.use(require('express-rate-limit').rateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: 'draft-6', legacyHeaders: false }));
  app.use(apiTokens.middleware);
  app.use(apiTokens.unlessToken(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } })));
  app.use(apiTokens.unlessToken(csrfProtection));
  app.use(express.json());
  app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
  app.get('/unlock', (q, s) => { controls.unlock(q); s.send('ok'); });
  app.get('/api/csrf-token', csrfToken);
  app.use('/api/v1', v1);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(res => server.once('listening', res));
  let cookie = '', csrf;
  const call = (method, p, { body, token, browser } = {}) => new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (browser) Object.assign(headers, { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) });
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, res => {
      let t = ''; res.on('data', c => { t += c; });
      res.on('end', () => {
        if (browser && res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0];
        let j = null; try { j = JSON.parse(t); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body: j });
      });
    });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
  const R = tokens.read, C = tokens.control, A = tokens.admin;
  try {
    // ── Who may ──
    let r = await call('GET', '/api/v1/readings');
    assert.deepStrictEqual([r.status, r.body.code], [401, 'unauthenticated']);
    r = await call('GET', '/api/v1', { token: R });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.apiVersion, 1);
    assert.deepStrictEqual(r.body.caller, { via: 'token', name: 't-read', scope: 'read' });
    r = await call('GET', '/api/v1/openapi.json', { token: R });
    assert.strictEqual(r.body.info.version, '1');
    r = await call('GET', '/api/v1/nothing-here', { token: R });
    assert.deepStrictEqual([r.status, r.body.code], [404, 'not_found']);
    console.log('ok - signed out is a 401 in the v1 shape; about, the description and unknown paths answer');

    // ── Readings ──
    r = await call('GET', '/api/v1/readings', { token: R });
    const soc = r.body.readings.find(x => x.name === 'battery_soc');
    assert.strictEqual(soc.value, 87);
    assert.strictEqual(soc.unit, '%');
    assert.match(soc.time, /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.ok(soc.ageSeconds >= 29 && soc.ageSeconds < 120);
    r = await call('GET', '/api/v1/readings?names=grid_power,nope', { token: R });
    assert.deepStrictEqual(r.body.readings.map(x => x.name), ['grid_power']);
    r = await call('GET', '/api/v1/readings/grid_power', { token: R });
    assert.strictEqual(r.body.reading.value, -1200);
    assert.strictEqual((await call('GET', '/api/v1/readings/nope', { token: R })).status, 404);
    r = await call('GET', '/api/v1/readings/battery_soc/history?hours=2', { token: R });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.unit, '%');
    assert.strictEqual(r.body.points.length, 12);
    assert.match(r.body.points[0].time, /Z$/);
    for (const q of ['hours=0', 'hours=9000', 'hours=abc', 'maxPoints=5']) {
      assert.deepStrictEqual([(r = await call('GET', `/api/v1/readings/battery_soc/history?${q}`, { token: R })).status, r.body.code], [400, 'invalid'], q);
    }
    assert.strictEqual((await call('GET', '/api/v1/readings/nope/history', { token: R })).status, 404);
    console.log('ok - readings and history come with units, ISO times and their age; bad ranges are explained');

    // ── Devices and settings ──
    r = await call('GET', '/api/v1/devices', { token: R });
    assert.strictEqual(r.body.devicesWritable, false);
    const setting = r.body.devices[0].settings[0];
    assert.deepStrictEqual(setting, { name: 'charge_current', label: 'Charge current', type: 'number', unit: 'A', min: 0, max: 100, step: 1, writable: true });
    assert.ok(!('register' in r.body.devices[0]), 'no register internals');
    const S = '/api/v1/devices/Inverter%201/settings/charge_current';
    r = await call('GET', S, { token: R });
    assert.strictEqual(r.body.value, 40);
    assert.strictEqual((await call('GET', '/api/v1/devices/Nope/settings/charge_current', { token: R })).status, 404);
    assert.strictEqual((await call('GET', '/api/v1/devices/Inverter%201/settings/nope', { token: R })).status, 404);
    r = await call('PUT', S, { token: R, body: { value: 50, expected: 40 } });
    assert.strictEqual(r.status, 403, 'a read token changes nothing');
    r = await call('PUT', S, { token: C, body: { value: 50, expected: 40 } });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'device_changes_off'], '"Allow device changes" is off');
    controls.setSwitches({ enabled: true });
    r = await call('PUT', S, { token: C, body: { expected: 40 } });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'invalid']);
    r = await call('PUT', S, { token: C, body: { value: 50, expected: 39 } });
    assert.deepStrictEqual([r.status, r.body.code, r.body.current], [409, 'changed_since_read', 40]);
    r = await call('PUT', S, { token: C, body: { value: 500, expected: 40 } });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'refused']);
    r = await call('PUT', S, { token: C, body: { value: 50, expected: 40 } });
    assert.deepStrictEqual([r.status, r.body.success, r.body.value], [200, true, 50]);
    assert.strictEqual(sent[sent.length - 1].by, 't-control');
    console.log('ok - device settings: read, then change with the expected value, within the same checks as the page');

    // ── Automations ──
    r = await call('GET', '/api/v1/automations/targets', { token: R });
    const target = r.body.targets.find(t => t.device === 'Geyser' || (t.target && t.target.device === 'Geyser'));
    assert.ok(target, 'the Tuya switch is a target');
    const def = { name: 'Geyser on sun', enabled: true, when: [{ type: 'metric', metric: 'battery_soc', operator: 'gt', value: 90 }],
      then: [{ target: { source: 'tuya', device: 'Geyser', entity: 'relay' }, op: 'on' }] };
    r = await call('POST', '/api/v1/automations/validate', { token: R, body: { name: 'x', when: [], then: [] } });
    assert.strictEqual(r.body.ok, false);
    assert.ok(r.body.errors.length);
    r = await call('POST', '/api/v1/automations/dry-run', { token: R, body: def });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.dryRun.met, false, 'battery is at 87, not over 90');
    assert.strictEqual((await call('POST', '/api/v1/automations', { token: R, body: def })).status, 403, 'a read token checks and tests, but saves nothing');
    r = await call('POST', '/api/v1/automations', { token: C, body: { ...def, then: [] } });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'invalid']);
    r = await call('POST', '/api/v1/automations', { token: C, body: def });
    assert.strictEqual(r.status, 201);
    const made = r.body.automation;
    assert.strictEqual(made.name, 'Geyser on sun');
    assert.strictEqual(made.enabled, true);
    assert.strictEqual(made.suspended, false);
    assert.strictEqual(made.updatedBy, 'token:t-control');
    assert.match(made.createdAt, /Z$/);
    assert.ok(!('id' in made.definition) && !('paused_until' in made.definition), 'the definition has no bookkeeping');
    // GET, then PUT the same definition back: nothing changes but the time.
    r = await call('GET', `/api/v1/automations/${made.id}`, { token: R });
    const roundTrip = r.body.automation.definition;
    r = await call('PUT', `/api/v1/automations/${made.id}`, { token: C, body: roundTrip });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.automation.definition, roundTrip);
    r = await call('POST', `/api/v1/automations/${made.id}/suspend`, { token: C, body: { hours: 2 } });
    assert.strictEqual(r.body.automation.suspended, true);
    assert.ok(Date.parse(r.body.automation.suspendedUntil) > Date.now() + 3600 * 1000);
    r = await call('POST', `/api/v1/automations/${made.id}/suspend`, { token: C, body: { hours: 100 } });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'invalid']);
    r = await call('POST', `/api/v1/automations/${made.id}/suspend`, { token: C, body: { untilResumed: true } });
    assert.strictEqual(r.body.automation.suspendedUntilResumed, true);
    r = await call('POST', `/api/v1/automations/${made.id}/resume`, { token: C, body: {} });
    assert.strictEqual(r.body.automation.suspended, false);
    r = await call('POST', `/api/v1/automations/${made.id}/disable`, { token: C, body: {} });
    assert.strictEqual(r.body.automation.enabled, false);
    r = await call('POST', `/api/v1/automations/${made.id}/enable`, { token: C, body: {} });
    assert.strictEqual(r.body.automation.enabled, true);
    r = await call('POST', '/api/v1/automations/pause', { token: C, body: {} });
    assert.strictEqual(r.body.paused, true);
    r = await call('GET', '/api/v1/automations', { token: R });
    assert.strictEqual(r.body.paused, true);
    assert.strictEqual(r.body.automations.length, 1);
    r = await call('POST', '/api/v1/automations/unpause', { token: C, body: {} });
    assert.strictEqual(r.body.paused, false);
    assert.strictEqual((await call('GET', '/api/v1/automations/999', { token: R })).status, 404);
    assert.strictEqual((await call('GET', '/api/v1/automations/abc', { token: R })).status, 404);
    r = await call('GET', `/api/v1/automations/runs?id=${made.id}`, { token: R });
    assert.ok(Array.isArray(r.body.runs));
    assert.strictEqual((await call('GET', '/api/v1/automations/runs?limit=0', { token: R })).status, 400);
    r = await call('GET', '/api/v1/devices/changes?limit=50', { token: R });
    const labels = r.body.changes.map(c => c.label);
    for (const l of ['Automation created', 'Automation changed', 'Automation suspended', 'Automation resumed', 'Automations paused']) assert.ok(labels.includes(l), l);
    assert.match(r.body.changes[0].time, /Z$/);
    r = await call('DELETE', `/api/v1/automations/${made.id}`, { token: C });
    assert.deepStrictEqual(r.body, { deleted: true, id: made.id });
    console.log('ok - automations: validate, dry run, make, read back and send back unchanged, suspend, resume, pause, delete');

    // ── Notices and health ──
    r = await call('GET', '/api/v1/notices', { token: R });
    assert.ok(Array.isArray(r.body.notices));
    r = await call('GET', '/api/v1/health', { token: R });
    assert.strictEqual(typeof r.body.attention, 'number');
    assert.ok(r.body.checks.length && r.body.checks.every(c => ['ok', 'warn', 'fail'].includes(c.level) && c.title));
    assert.ok(r.body.newestReadingAgeSeconds >= 29);
    assert.strictEqual(r.body.devicesWritable, true);
    console.log('ok - notices and health');

    // ── A browser session goes through the same unlock as the pages ──
    await call('GET', '/signin', { browser: true });
    csrf = (await call('GET', '/api/csrf-token', { browser: true })).body.token;
    r = await call('GET', '/api/v1', { browser: true });
    assert.deepStrictEqual(r.body.caller, { via: 'session' });
    r = await call('POST', '/api/v1/automations', { browser: true, body: def });
    assert.deepStrictEqual([r.status, r.body.code], [423, 'locked']);
    r = await call('PUT', S, { browser: true, body: { value: 60, expected: 50 } });
    assert.deepStrictEqual([r.status, r.body.code], [423, 'locked']);
    await call('GET', '/unlock', { browser: true });
    r = await call('PUT', S, { browser: true, body: { value: 60, expected: 50 } });
    assert.strictEqual(r.status, 200);
    console.log('ok - a browser session needs the Controls unlock, as on the pages');

    // ── Scopes on v1 ──
    r = await call('POST', '/api/v1/automations/pause', { token: R, body: {} });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'forbidden']);
    r = await call('GET', '/api/v1', { token: 'ekt_' + 'x'.repeat(43) });
    assert.deepStrictEqual([r.status, r.body.code], [401, 'invalid_token']);
    assert.strictEqual((await call('POST', '/api/v1/automations/pause', { token: A, body: {} })).status, 200);
    assert.strictEqual(apiTokens.refusal('control', 'PUT', '/v1/devices/Inverter%201/settings/charge_current'), null);
    assert.strictEqual(apiTokens.refusal('control', 'PUT', '/v1/devices/A%2FB/settings/x'), null, 'a slash in a device name still counts');
    assert.ok(apiTokens.refusal('control', 'PUT', '/v1/devices/x'));
    console.log('ok - read tokens only read v1 (and check or dry-run automations); control and admin tokens change automations and settings');
  } finally {
    server.close();
  }
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
