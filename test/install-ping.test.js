'use strict';
const checks = require('./_checks');
/**
 * The anonymous install count (modules/installPing.js, and the counter in telemetry/worker.js):
 * - only official builds start it, and nothing is sent until the counter's address is set;
 * - the ping is exactly { id, version, channel, kind }: a random id kept across restarts, nothing else;
 * - a failed ping never throws;
 * - the counter refuses anything that isn't a well-formed ping, keeps only the id with its three values and the day,
 *   expiring after 30 days, and shows totals only with the token;
 * - the README says what is sent.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-install-ping-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
process.env.LOG_TO_FILE = 'false';
const database = require('../modules/database');
database.initializeDatabase();
const ping = require('../modules/installPing');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

(async () => {
  // Who sends it.
  assert.strictEqual(ping.isOfficialBuild({ EPILYKOS_BUILD_ID: '123' }), true, 'a CI-built image');
  assert.strictEqual(ping.isOfficialBuild({}), false, 'a source or development run');
  assert.strictEqual(ping.isOfficialBuild({ EPILYKOS_INSTALLER: 'windows' }), process.platform === 'win32', 'the Windows installer, on Windows');
  assert.strictEqual(ping.start({}), false, 'not started outside official builds');
  assert.strictEqual(ping.start({ EPILYKOS_BUILD_ID: '123' }), ping.PING_URL !== '', 'started on official builds once the address is set');
  ping.stop();
  assert.strictEqual(ping.installKind({ EPILYKOS_BUILD_ID: '1' }), 'docker');
  assert.strictEqual(ping.installKind({}), 'other');

  // What it sends.
  const id = ping.installId();
  assert.match(id, UUID, 'a random v4 id');
  assert.strictEqual(ping.installId(), id, 'kept across calls (and restarts: it is in the database)');
  const p = ping.payload({ EPILYKOS_CHANNEL: 'latest', EPILYKOS_BUILD_ID: '1' });
  assert.deepStrictEqual(Object.keys(p).sort(), ['channel', 'id', 'kind', 'version'], 'nothing else');
  assert.deepStrictEqual([p.id, p.channel, p.kind], [id, 'stable', 'docker'], 'main builds (latest) count as stable');
  assert.strictEqual(ping.payload({ EPILYKOS_CHANNEL: 'dev' }).channel, 'dev');

  // How it sends it.
  const calls = [];
  ping.setFetchForTests(async (url, opts) => { calls.push([url, opts]); return { ok: true }; });
  assert.strictEqual(await ping.ping(''), false, 'no address: nothing is sent');
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(await ping.ping('https://counter.example/ping'), true);
  assert.strictEqual(calls[0][0], 'https://counter.example/ping');
  assert.strictEqual(calls[0][1].method, 'POST');
  assert.deepStrictEqual(Object.keys(JSON.parse(calls[0][1].body)).sort(), ['channel', 'id', 'kind', 'version']);
  ping.setFetchForTests(async () => { throw new Error('offline'); });
  assert.strictEqual(await ping.ping('https://counter.example/ping'), false, 'a failure never throws');
  console.log('ok - official builds send { id, version, channel, kind } once a day, nothing else');

  // The counter.
  const worker = await import(path.join(root, 'telemetry', 'worker.js'));
  const kv = new Map(), puts = [];
  const env = {
    STATS_TOKEN: 'a-long-made-up-token',
    INSTALLS: {
      async put(key, value, opts) { puts.push([key, value, opts]); kv.set(key, { name: key, metadata: opts.metadata }); },
      async list({ prefix = '' } = {}) { return { keys: [...kv.values()].filter(k => k.name.startsWith(prefix)), list_complete: true }; },
    },
  };
  const post = body => worker.default.fetch(new Request('https://counter.example/ping', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'X-Forwarded-For': '203.0.113.9' } }), env);
  const good = { id, version: '3.4.1', channel: 'stable', kind: 'appliance' };
  assert.strictEqual((await post(good)).status, 200);
  assert.strictEqual(puts.length, 1);
  assert.strictEqual(puts[0][0], id);
  assert.strictEqual(puts[0][1], '');
  assert.deepStrictEqual(Object.keys(puts[0][2].metadata).sort(), ['channel', 'kind', 'seen', 'version'], 'only the three values and the day are kept');
  assert.strictEqual(puts[0][2].expirationTtl, 30 * 24 * 3600, 'deleted 30 days after the last ping');
  assert.ok(!JSON.stringify(puts).includes('203.0.113.9'), 'the address is not stored');
  for (const bad of [{ ...good, id: 'not-an-id' }, { ...good, channel: 'nightly' }, { ...good, kind: 'phone' }, { ...good, version: '<script>' }, 'not json', {}]) {
    assert.strictEqual((await post(bad)).status, 400, JSON.stringify(bad));
  }
  assert.strictEqual(puts.length, 1, 'nothing stored from a bad ping');
  assert.strictEqual((await worker.default.fetch(new Request('https://counter.example/ping'), env)).status, 404, 'GET /ping is not a ping');

  const stats = auth => worker.default.fetch(new Request('https://counter.example/stats', { headers: auth ? { Authorization: auth } : {} }), env);
  assert.strictEqual((await stats()).status, 401);
  assert.strictEqual((await stats('Bearer wrong')).status, 401);
  const s = await (await stats('Bearer a-long-made-up-token')).json();
  assert.deepStrictEqual([s.active_1d, s.active_7d, s.active_30d, s.by_kind], [1, 1, 1, { appliance: 1 }]);
  const today = new Date().toISOString().slice(0, 10);
  assert.deepStrictEqual(s.history, [{ date: today, active_1d: 1, active_7d: 1, active_30d: 1 }], 'looking saves today\'s point');
  const hist = puts.find(x => x[0] === `history:${today}`);
  assert.strictEqual(hist[2].expirationTtl, 400 * 24 * 3600, 'daily totals are kept for 400 days');
  const again = await (await stats('Bearer a-long-made-up-token')).json();
  assert.strictEqual(again.active_30d, 1, 'the saved totals are not counted as installs');
  assert.strictEqual(again.history.length, 1, 'one point a day');

  // The daily trigger saves the day's totals.
  const waits = [];
  kv.delete(`history:${today}`);
  await worker.default.scheduled({}, env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  assert.ok(kv.has(`history:${today}`), 'the daily trigger saved today');

  // The dashboard: a page that asks for the token once, locked down.
  const page = await worker.default.fetch(new Request('https://counter.example/'), env);
  assert.strictEqual(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*connect-src 'self'.*frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /Enter your stats token/);
  assert.match(html, /localStorage/, 'the browser remembers the token');
  assert.doesNotMatch(html, /innerHTML/, 'figures are written as text, never as HTML');
  assert.doesNotMatch(html, /a-long-made-up-token/, 'the page never carries the token');
  assert.strictEqual((await worker.default.fetch(new Request('https://counter.example/stats'), { INSTALLS: env.INSTALLS })).status, 401, 'no token set: no totals');

  // Totals over time.
  const now = Date.UTC(2026, 11, 12, 12);
  const at = daysAgo => new Date(now - daysAgo * 86400000).toISOString().slice(0, 10);
  const t = worker.tally([
    { metadata: { version: '3.4.1', channel: 'stable', kind: 'docker', seen: at(0) } },
    { metadata: { version: '3.4.1', channel: 'stable', kind: 'appliance', seen: at(3) } },
    { metadata: { version: '3.4.0', channel: 'dev', kind: 'docker', seen: at(20) } },
    { metadata: null },
    { name: 'history:2026-12-01', metadata: { a1: 9, a7: 9, a30: 9 } },
  ], now);
  assert.deepStrictEqual([t.active_1d, t.active_7d, t.active_30d], [1, 2, 3]);
  assert.deepStrictEqual(t.by_version, { '3.4.1': 2 }, 'breakdowns are of the last 7 days');
  console.log('ok - the counter keeps only the id, three values and the day, and totals need the token');

  // Started with the server, and written down.
  assert.match(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), /require\('\.\/modules\/installPing'\)\.start\(\)/);
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /## Anonymous install count/);
  assert.match(readme, /does not store IP addresses/);
  console.log('ok - started with the server, and described in the README');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
