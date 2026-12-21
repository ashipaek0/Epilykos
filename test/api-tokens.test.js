'use strict';
const checks = require('./_checks');
/**
 * API tokens (modules/apiTokens.js, routes/apiTokens.js):
 * - what each scope may do, and what no token may do, however the path is spelled;
 * - only a hash is kept, in its own file; revoking stops a token at once; a broken file lets nothing in;
 * - over HTTP: a token stands in for a session on /api only, skips CSRF, gets no cookie, counts as the
 *   Controls unlock for control tokens; a bad token is a 401, never "signed out"; Basic sign-in from a
 *   proxy in front is left alone; making a token needs the password.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-api-tokens-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
process.env.API_TOKENS_FILE = path.join(tmp, 'data', 'api-tokens.json');
const database = require('../modules/database');
database.initializeDatabase();
const express = require('express');
const session = require('express-session');
const apiTokens = require('../modules/apiTokens');
const { isAuthenticated } = require('../modules/sessionAuth');
const { csrfProtection, csrfToken } = require('../modules/csrfProtection');
const controls = require('../modules/deviceControls');

(async () => {
  // ── Scopes ──
  const r = apiTokens.refusal;
  assert.strictEqual(r('read', 'GET', '/automations'), null);
  assert.strictEqual(r('read', 'HEAD', '/settings'), null);
  assert.match(r('read', 'POST', '/automations'), /read-only/);
  assert.strictEqual(r('control', 'POST', '/automations'), null);
  assert.strictEqual(r('control', 'DELETE', '/automations/3'), null);
  assert.strictEqual(r('control', 'POST', '/controls/change'), null);
  assert.strictEqual(r('control', 'POST', '/action'), null);
  assert.strictEqual(r('control', 'POST', '/notices/backup/dismiss'), null);
  assert.match(r('control', 'POST', '/settings'), /automations, device settings and notices only/);
  assert.match(r('control', 'POST', '/system/restart'), /only/);
  assert.strictEqual(r('admin', 'POST', '/settings'), null);
  assert.strictEqual(r('admin', 'POST', '/system/restart'), null);
  for (const scope of apiTokens.SCOPES) {
    for (const [m, p] of [['GET', '/tokens'], ['POST', '/tokens'], ['POST', '/tokens/x/revoke'], ['POST', '/login'], ['POST', '/logout'],
      ['POST', '/wizard/password'], ['POST', '/wizard/reset'], ['GET', '/two-step/status'], ['POST', '/two-step/disable'],
      ['GET', '/backup'], ['POST', '/backup/protect'], ['POST', '/restore'], ['POST', '/snapshots/restore/a.db'], ['POST', '/restore-jobs'],
      ['POST', '/controls/unlock'], ['POST', '/controls/switches'], ['POST', '/controls/raw-write'], ['POST', '/controls/lock'],
      ['POST', '/system/ssh/enable'], ['POST', '/system/ssh/keys'], ['POST', '/system/factory-reset'], ['POST', '/system/shutdown'],
      ['POST', '/system/port'], ['POST', '/system/wifi-setup'], ['POST', '/remote/tailscale'], ['POST', '/cloud-backup/settings'],
      ['POST', '/cloud-backup/copies/x/restore'], ['POST', '/updates/install']]) {
      assert.ok(r(scope, m, p), `${scope} ${m} ${p} is refused`);
    }
    // Express matches routes case-insensitively, with one trailing slash, and decodes nothing; the checks see all of those.
    for (const p of ['/TOKENS', '/tokens/', '/Controls/Raw-Write', '/controls/raw-write/', '//tokens', '/%74okens', '/backup?x=1']) {
      assert.ok(r(scope, 'POST', p), `${scope} POST ${p} is refused`);
    }
  }
  assert.strictEqual(r('admin', 'GET', '/remote'), null, 'reading remote access status is fine');
  assert.strictEqual(r('read', 'GET', '/updates'), null);
  assert.strictEqual(r('read', 'POST', '/v1/automations/dry-run'), null, 'checking and testing change nothing');
  assert.strictEqual(r('read', 'POST', '/v1/automations/validate'), null);
  assert.ok(r('read', 'POST', '/automations/dry-run'), 'only in v1');
  assert.ok(r('read', 'POST', '/v1/automations'));
  console.log('ok - each scope may do its part, and no token may touch passwords, tokens, backups, SSH or remote access');

  // ── Storage ──
  assert.throws(() => apiTokens.create({ name: '', scope: 'read' }), /name/);
  assert.throws(() => apiTokens.create({ name: 'x'.repeat(41), scope: 'read' }), /40/);
  assert.throws(() => apiTokens.create({ name: 'Hermes', scope: 'root' }), /read, control or admin/);
  const reader = apiTokens.create({ name: 'Hermes reads', scope: 'read' });
  const controller = apiTokens.create({ name: 'Hermes', scope: 'control' });
  const admin = apiTokens.create({ name: 'Fixer', scope: 'admin' });
  assert.throws(() => apiTokens.create({ name: 'hermes', scope: 'read' }), /already exists/);
  assert.match(reader.token, /^ekt_[A-Za-z0-9_-]{43}$/);
  assert.strictEqual(reader.record.hint, reader.token.slice(-4));
  const file = fs.readFileSync(process.env.API_TOKENS_FILE, 'utf8');
  for (const t of [reader, controller, admin]) assert.ok(!file.includes(t.token), 'the token itself is never saved');
  assert.strictEqual(fs.statSync(process.env.API_TOKENS_FILE).mode & 0o077, 0, 'the file is private');
  assert.ok(!JSON.stringify(apiTokens.list()).includes('hash'), 'the list has no hashes');
  assert.strictEqual(apiTokens.verify(reader.token).name, 'Hermes reads');
  assert.strictEqual(apiTokens.verify(reader.token.slice(0, -1) + (reader.token.endsWith('A') ? 'B' : 'A')), null);
  assert.strictEqual(apiTokens.verify('ekt_short'), null);
  assert.strictEqual(apiTokens.verify(undefined), null);
  assert.ok(database.getDb().prepare("SELECT name FROM sqlite_master WHERE name LIKE '%token%'").all().length === 0, 'nothing in the database, so a restore cannot bring a token back');
  console.log('ok - tokens are checked by hash, kept in a private file of their own, and never saved themselves');

  // ── HTTP ──
  const app = express();
  // As server.js: a rate limit on every request, and a cookie that is Secure whenever the request is HTTPS.
  app.use(require('express-rate-limit').rateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: 'draft-6', legacyHeaders: false }));
  app.use(apiTokens.middleware);
  app.use(apiTokens.unlessToken(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } })));
  app.use(apiTokens.unlessToken(csrfProtection));
  app.use(express.json());
  app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
  app.get('/api/csrf-token', csrfToken);
  app.use('/api/tokens', isAuthenticated, require('../routes/apiTokens'));
  app.get('/api/whoami', isAuthenticated, (q, s) => s.json({ token: q.apiToken ? q.apiToken.name : null, unlocked: !!controls.unlockedUntil(q) }));
  app.post('/api/automations/pause-all', isAuthenticated, controls.requireUnlocked, (q, s) => s.json({ paused: true }));
  app.post('/api/settings', isAuthenticated, (q, s) => s.json({ saved: true }));
  app.get('/editor', (q, s) => s.status(q.session && q.session.authenticated ? 200 : 302).send(''));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(res => server.once('listening', res));
  let cookie = '', csrf;
  const call = (method, p, { body, auth, browser } = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) };
    if (auth) headers.Authorization = auth;
    if (browser) Object.assign(headers, { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) });
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, res => {
      let t = ''; res.on('data', c => { t += c; });
      res.on('end', () => {
        if (browser && res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0];
        let j = null; try { j = JSON.parse(t); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body: j, setCookie: res.headers['set-cookie'] });
      });
    });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
  const bearer = t => `Bearer ${t}`;
  try {
    let res = await call('GET', '/api/whoami', { auth: bearer(reader.token) });
    assert.deepStrictEqual(res.body, { token: 'Hermes reads', unlocked: false });
    assert.strictEqual(res.setCookie, undefined, 'no session cookie for a token');
    res = await call('POST', '/api/settings', { auth: bearer(reader.token), body: {} });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.scope, 'read');
    res = await call('POST', '/api/automations/pause-all', { auth: bearer(controller.token), body: {} });
    assert.deepStrictEqual([res.status, res.body], [200, { paused: true }], 'a control token writes without CSRF and counts as unlocked');
    res = await call('POST', '/api/settings', { auth: bearer(controller.token), body: {} });
    assert.strictEqual(res.status, 403);
    res = await call('POST', '/api/settings', { auth: bearer(admin.token), body: {} });
    assert.strictEqual(res.status, 200);
    res = await call('GET', '/api/tokens', { auth: bearer(admin.token) });
    assert.strictEqual(res.status, 403, 'not even an admin token can list or make tokens');
    for (const auth of ['Bearer ekt_' + 'A'.repeat(43), 'Bearer nonsense', 'Bearer', 'bearer   ' + reader.token + 'x']) {
      res = await call('GET', '/api/whoami', { auth });
      assert.strictEqual(res.status, 401, auth);
      assert.match(res.body.error, /not valid/);
    }
    res = await call('GET', '/api/whoami', { auth: 'bearer ' + reader.token });
    assert.strictEqual(res.status, 200, 'the scheme is case-insensitive');
    res = await call('GET', '/editor', { auth: bearer(admin.token) });
    assert.strictEqual(res.status, 302, 'a token opens no pages, only /api');
    res = await call('GET', '/api/whoami', { auth: 'Basic dXNlcjpwYXNz' });
    assert.strictEqual(res.status, 401, 'Basic sign-in from a proxy falls through to the session check');
    assert.match(res.body.error, /Authentication required/);
    console.log('ok - over HTTP a token stands in for a session on /api only, within its scope, without CSRF or a cookie');

    // The browser path is unchanged, and making a token needs the password.
    await call('GET', '/signin', { browser: true });
    csrf = (await call('GET', '/api/csrf-token', { browser: true })).body.token;
    res = await call('POST', '/api/settings', { browser: true, body: {} });
    assert.strictEqual(res.status, 200);
    res = await call('POST', '/api/tokens', { browser: true, body: { name: 'Claude Code', scope: 'read', password: 'wrong' } });
    assert.strictEqual(res.status, 403);
    res = await call('POST', '/api/tokens', { browser: true, body: { name: 'Claude Code', scope: 'read', password: 'made-up-test-password' } });
    assert.strictEqual(res.status, 200);
    const made = res.body.token;
    assert.strictEqual((await call('GET', '/api/whoami', { auth: bearer(made) })).body.token, 'Claude Code');
    res = await call('GET', '/api/tokens', { browser: true });
    assert.strictEqual(res.body.tokens.length, 4);
    assert.ok(!JSON.stringify(res.body).includes(made));
    const id = res.body.tokens.find(t => t.name === 'Claude Code').id;
    assert.ok(res.body.tokens.find(t => t.name === 'Claude Code').lastUsedAt, 'last use is recorded');
    res = await call('POST', `/api/tokens/${id}/revoke`, { browser: true, body: {} });
    assert.strictEqual(res.status, 200);
    assert.strictEqual((await call('GET', '/api/whoami', { auth: bearer(made) })).status, 401, 'revoked at once');
    assert.strictEqual((await call('POST', `/api/tokens/${id}/revoke`, { browser: true, body: {} })).status, 404);
    res = await call('POST', '/api/tokens', { body: { name: 'Sneaky', scope: 'admin', password: 'made-up-test-password' } });
    assert.strictEqual(res.status, 403, 'no session and no CSRF token: refused before the route');
    console.log('ok - making a token needs a session and the password; revoking one stops it at once');

    // A broken file lets nothing in.
    fs.writeFileSync(process.env.API_TOKENS_FILE, '{not json');
    delete require.cache[require.resolve('../modules/apiTokens')];
    const fresh = require('../modules/apiTokens');
    assert.strictEqual(fresh.verify(admin.token), null);
    assert.deepStrictEqual(fresh.list(), []);
    console.log('ok - an unreadable tokens file lets no token in');
  } finally {
    server.close();
  }
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
