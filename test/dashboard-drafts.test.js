'use strict';
const checks = require('./_checks');
/**
 * Dashboard drafts (modules/dashboardDrafts.js, API v1, public/js/dashboard.js):
 * - a control token makes a draft; every card is checked (errors name the card), cards without a place are laid out
 *   in order at their default sizes, scaled to a finer grid; the live dashboards are not touched;
 * - a read token can't make one; no token can publish one or put back an earlier dashboard, nor save the whole set
 *   of dashboards; Settings can't write the drafts or the kept versions;
 * - a signed-in person publishes: a new dashboard, hidden from visitors, or in place of the one it replaces, which is
 *   kept and can be put back;
 * - the dashboard page shows a draft on its own, saves nothing while it does, and sets the draft's words as text.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-drafts-'));
const repo = path.join(__dirname, '..');
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
process.env.API_TOKENS_FILE = path.join(tmp, 'data', 'api-tokens.json');
const database = require('../modules/database');
database.initializeDatabase();
const express = require('express');
const session = require('express-session');
const apiTokens = require('../modules/apiTokens');
const { csrfProtection, csrfToken } = require('../modules/csrfProtection');
const { isAuthenticated } = require('../modules/sessionAuth');
const drafts = require('../modules/dashboardDrafts');
const { getDashboardConfig } = require('../modules/dashboard-config');

(async () => {
  // ── Laying out ──
  const sizes = { 'gauge-card': { w: 3, h: 5 }, 'chart-power': { w: 12, h: 6 } };
  let cards = drafts.layOut([{ type: 'gauge-card' }, { type: 'gauge-card' }, { type: 'gauge-card' }, { type: 'gauge-card' }, { type: 'gauge-card' }, { type: 'chart-power' }], { columns: 12, rowHeight: 50 }, sizes);
  assert.deepStrictEqual(cards.map(c => [c.gridX, c.gridY, c.gridW, c.gridH]), [[0, 0, 3, 5], [3, 0, 3, 5], [6, 0, 3, 5], [9, 0, 3, 5], [0, 5, 3, 5], [0, 10, 12, 6]]);
  cards = drafts.layOut([{ type: 'gauge-card' }], { columns: 60, rowHeight: 10 }, sizes);
  assert.deepStrictEqual([cards[0].gridW, cards[0].gridH], [15, 25], 'scaled to a 60-column grid');
  cards = drafts.layOut([{ type: 'gauge-card', gridX: 0, gridY: 0, gridW: 12, gridH: 4 }, { type: 'gauge-card' }], { columns: 12, rowHeight: 50 }, sizes);
  assert.deepStrictEqual([cards[1].gridX, cards[1].gridY], [0, 4], 'after the cards that have a place');
  assert.strictEqual(drafts.layOut([{ type: 'chart-power', gridW: 40 }], { columns: 12 }, sizes)[0].gridW, 12, 'never wider than the grid');
  console.log('ok - cards without a place are laid out in order at their default sizes, scaled to the grid');

  // ── A box ──
  const nowS = Math.floor(Date.now() / 1000);
  for (const m of ['battery_soc', 'pv_power']) database.getDb().prepare('INSERT INTO latest_metrics (metric, value, timestamp) VALUES (?, ?, ?)').run(m, 50, nowS);
  const before = JSON.stringify(getDashboardConfig().dashboards);
  const liveIds = getDashboardConfig().dashboards.map(d => d.id);
  const control = apiTokens.create({ name: 'Hermes', scope: 'control' }).token;
  const admin = apiTokens.create({ name: 'Root', scope: 'admin' }).token;
  const read = apiTokens.create({ name: 'Viewer', scope: 'read' }).token;

  const app = express();
  app.use(require('express-rate-limit').rateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: 'draft-6', legacyHeaders: false }));
  app.use(apiTokens.middleware);
  app.use(apiTokens.unlessToken(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } })));
  app.use(apiTokens.unlessToken(csrfProtection));
  app.use(express.json());
  app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
  app.get('/api/csrf-token', csrfToken);
  app.post('/api/dashboard-config', isAuthenticated, (q, s) => s.json({ saved: true }));
  app.use('/api/v1', require('../routes/v1'));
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
      res.on('end', () => { if (browser && res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0]; let j = null; try { j = JSON.parse(t); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: j }); });
    });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
  const draftBody = { name: 'Battery', note: 'For the battery room', cards: [
    { type: 'gauge-card', config: { metric: 'battery_soc', min: 0, max: 100, title: 'SOC' } },
    { type: 'chart-power', config: { datasets: [{ label: 'Solar', metric: 'pv_power' }] } },
  ] };
  try {
    // ── Making drafts ──
    let r = await call('POST', '/api/v1/dashboard-drafts', { token: read, body: draftBody });
    assert.strictEqual(r.status, 403, 'a read token makes no drafts');
    r = await call('POST', '/api/v1/dashboard-drafts', { token: control, body: { ...draftBody, cards: [draftBody.cards[0], { type: 'gauge-card', config: { metric: 'nope' } }, { type: 'switch-block', config: { entity: 'x' } }, { type: 'iframe-card', config: { url: 'https://example.com' } }] } });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'invalid']);
    assert.deepStrictEqual(r.body.errors.map(e => e.card), [1, 2, 3], 'each wrong card is named by its place');
    assert.match(r.body.errors[2].problem, /agent may not add/);
    for (const bad of [{ ...draftBody, name: '' }, { ...draftBody, cards: [] }, { ...draftBody, replaces: 'nope' }, { ...draftBody, grid: { columns: 13 } }]) {
      assert.strictEqual((await call('POST', '/api/v1/dashboard-drafts', { token: control, body: bad })).status, 400);
    }
    r = await call('POST', '/api/v1/dashboard-drafts', { token: control, body: draftBody });
    assert.strictEqual(r.status, 201);
    const made = r.body.draft;
    assert.strictEqual(r.body.previewUrl, `/?draft=${made.id}`);
    assert.deepStrictEqual(made.cards.map(c => [c.type, c.gridX, c.gridY, c.gridW, c.gridH]), [['gauge-card', 0, 0, 3, 5], ['chart-power', 0, 5, 12, 6]]);
    assert.ok(made.cards.every(c => /^b_/.test(c.id)), 'every card has an id');
    assert.strictEqual(made.createdBy, 'token:Hermes');
    assert.strictEqual(JSON.stringify(getDashboardConfig().dashboards), before, 'the live dashboards are untouched');
    r = await call('GET', '/api/v1/dashboard-drafts', { token: read });
    assert.deepStrictEqual(r.body.drafts.map(d => [d.name, d.cards]), [['Battery', 2]], 'a read token can see the drafts');
    r = await call('PUT', `/api/v1/dashboard-drafts/${made.id}`, { token: control, body: { ...draftBody, name: 'Battery room' } });
    assert.strictEqual(r.body.draft.name, 'Battery room');
    console.log('ok - a control token makes a draft; cards are checked and laid out; the live dashboards are untouched');

    // ── What no token may do ──
    for (const t of [control, admin]) {
      r = await call('POST', `/api/v1/dashboard-drafts/${made.id}/publish`, { token: t, body: {} });
      assert.deepStrictEqual([r.status, r.body.code], [403, 'forbidden'], 'no token publishes');
      assert.strictEqual((await call('POST', '/api/v1/dashboard-history/x/restore', { token: t, body: {} })).status, 403, 'no token puts back a dashboard');
      assert.strictEqual((await call('POST', '/api/dashboard-config', { token: t, body: { dashboards: [] } })).status, 403, 'no token saves the whole set of dashboards');
    }
    assert.ok(require('../modules/protectedConfig').isProtectedKey('dashboard_drafts') && require('../modules/protectedConfig').isProtectedKey('dashboard_history'), 'Settings can\'t write them');
    console.log('ok - no token can publish, put back, or save the whole set of dashboards');

    // ── A person publishes ──
    await call('GET', '/signin', { browser: true });
    csrf = (await call('GET', '/api/csrf-token', { browser: true })).body.token;
    r = await call('POST', `/api/v1/dashboard-drafts/${made.id}/publish`, { browser: true, body: {} });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.replaced, false);
    const published = r.body.dashboardId;
    let dashes = getDashboardConfig().dashboards;
    assert.deepStrictEqual(dashes.map(d => d.id), liveIds.concat([published]), 'added after the others');
    assert.strictEqual(dashes.find(d => d.id === published).layout.length, 2);
    r = await call('GET', '/api/v1/dashboards', { token: read });
    assert.strictEqual(r.body.dashboards.find(d => d.id === published).visibleToVisitors, false, 'hidden from visitors');
    assert.deepStrictEqual((await call('GET', '/api/v1/dashboard-drafts', { token: read })).body.drafts, [], 'the draft is gone');

    // A draft that replaces it: the old one is kept, and can be put back.
    r = await call('GET', `/api/v1/dashboards/${published}`, { token: read });
    assert.strictEqual(r.body.dashboard.cards.length, 2);
    r = await call('POST', '/api/v1/dashboard-drafts', { token: control, body: { name: 'Battery v2', replaces: published, cards: [draftBody.cards[0]] } });
    const second = r.body.draft;
    r = await call('POST', `/api/v1/dashboard-drafts/${second.id}/publish`, { browser: true, body: {} });
    assert.deepStrictEqual([r.body.dashboardId, r.body.replaced], [published, true]);
    dashes = getDashboardConfig().dashboards;
    assert.strictEqual(dashes.length, liveIds.length + 1, 'replaced, not added');
    assert.strictEqual(dashes.find(d => d.id === published).name, 'Battery v2');
    r = await call('GET', '/api/v1/dashboard-history', { token: read });
    assert.strictEqual(r.body.versions.length, 1);
    assert.deepStrictEqual([r.body.versions[0].name, r.body.versions[0].cards], ['Battery room', 2]);
    r = await call('POST', `/api/v1/dashboard-history/${r.body.versions[0].id}/restore`, { browser: true, body: {} });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(getDashboardConfig().dashboards.find(d => d.id === published).name, 'Battery room', 'put back');
    r = await call('GET', '/api/v1/dashboard-history', { token: read });
    assert.deepStrictEqual(r.body.versions.map(v => v.name), ['Battery v2'], 'and what it replaced is kept in turn');
    r = await call('POST', '/api/v1/dashboard-drafts', { token: control, body: draftBody });
    assert.deepStrictEqual((await call('DELETE', `/api/v1/dashboard-drafts/${r.body.draft.id}`, { token: control })).body, { deleted: true, id: r.body.draft.id });
    assert.strictEqual((await call('POST', '/api/v1/dashboard-drafts/nope/publish', { browser: true, body: {} })).status, 404);
    console.log('ok - a person publishes: a new hidden dashboard, or in place of one, which is kept and can be put back');
  } finally {
    server.close();
  }

  // ── The dashboard page ──
  const page = fs.readFileSync(path.join(repo, 'public/js/dashboard.js'), 'utf8');
  assert.match(page, /if \(migrated && !previewing\)/, 'no migration save while a draft is shown');
  assert.match(page, /if \(signedIn && !previewing\) await saveDashboardConfig/, 'no save on switching while a draft is shown');
  assert.match(page, /dashboards: \[\{ id: '__draft__'/, 'the draft is shown on its own, not added to the dashboards');
  const draftCode = page.slice(page.indexOf('// ── Dashboard drafts'));
  assert.ok(draftCode.length > 500);
  assert.doesNotMatch(draftCode, /innerHTML/, 'a draft\'s words are only ever set as text');
  console.log('ok - the dashboard page shows a draft on its own, saves nothing meanwhile, and uses text only');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
