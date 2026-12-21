'use strict';
const checks = require('./_checks');
/**
 * Card looks and the layout sketch (modules/cardLooks.js, modules/layoutSketch.js, API v1):
 * - every palette colour stands out (3:1) on a light and a dark card; colours are parsed, CSS variables refused;
 * - the catalog check warns about faint colours, text colours without a background, and low-contrast pairs;
 * - a draft turns palette names into colours, keeps look options where the dashboard reads them, and takes the
 *   dashboard's looks (checked), which publishing keeps;
 * - the sketch finds overlaps, cards past the edge, cards too small, and holes, as text and as an escaped SVG.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-looks-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
process.env.API_TOKENS_FILE = path.join(tmp, 'data', 'api-tokens.json');
const database = require('../modules/database');
database.initializeDatabase();
const express = require('express');
const session = require('express-session');
const apiTokens = require('../modules/apiTokens');
const { csrfProtection, csrfToken } = require('../modules/csrfProtection');
const { getDashboardConfig } = require('../modules/dashboard-config');
const looks = require('../modules/cardLooks');
const catalog = require('../modules/cardCatalog');
const sketch = require('../modules/layoutSketch');

(async () => {
  // ── The palette ──
  for (const p of looks.palette()) {
    assert.ok(p.contrast.light >= looks.MIN_GRAPHIC && p.contrast.dark >= looks.MIN_GRAPHIC, `${p.name} stands out on both cards`);
  }
  assert.ok(Math.abs(looks.contrast('#000000', '#ffffff') - 21) < 0.01, 'WCAG contrast');
  assert.deepStrictEqual(looks.parseColor('solar'), { name: 'solar', hex: '#be7a08' });
  for (const ok of ['#abc', '#abcd', '#aabbcc', '#aabbccdd', 'rgb(10, 20, 30)', 'transparent']) assert.ok(!looks.parseColor(ok).error, ok);
  for (const bad of ['var(--accent)', 'calc(1px)', '#ggg', 'url(x)', 'banana']) assert.ok(looks.parseColor(bad).error, bad);
  console.log('ok - every palette colour stands out on light and dark cards; colours are parsed, variables refused');

  // ── The catalog check ──
  const warns = async (config, extra = {}) => (await catalog.checkBlock({ type: 'gauge-card', config: { metric: 'battery_soc', ...config }, ...extra }, { placement: 'dashboard' }));
  let r = await warns({ color: 'battery' });
  assert.deepStrictEqual([r.errors, r.warnings.filter(w => /colour|color/i.test(w.problem))], [[], []], 'a palette name is fine');
  r = await warns({ color: '#ffc107' });
  assert.ok(r.warnings.some(w => w.path === 'config.color' && /light/.test(w.problem)), 'yellow is faint on a light card');
  r = await warns({ color: '#333333' });
  assert.ok(r.warnings.some(w => w.path === 'config.color' && /dark/.test(w.problem)), 'dark grey is faint on a dark card');
  r = await warns({ color: 'var(--accent)' });
  assert.ok(r.errors.some(e => e.path === 'config.color'), 'a CSS variable is an error');
  r = await warns({ fontColor: '#111111' });
  assert.ok(r.warnings.some(w => w.path === 'config.fontColor'), 'a text colour without a background');
  r = await warns({ bgColor: '#222222', fontColor: '#333333' });
  assert.ok(r.warnings.some(w => w.path === 'config.fontColor' && /4\.5/.test(w.problem)), 'a low-contrast pair');
  r = await warns({ bgColor: '#222222', fontColor: '#ffffff' });
  assert.ok(!r.warnings.some(w => /fontColor|bgColor/.test(w.path)), 'a readable pair is fine');
  r = await warns({ bgColor: '#222222' });
  assert.ok(r.warnings.some(w => w.path === 'config.bgColor'), 'a background without a text colour');
  r = await warns({ fontSize: '115%', glass: 'on', transparent: true });
  assert.ok(!r.warnings.some(w => /not in the catalog/.test(w.problem)), 'look options are known');
  assert.ok((await warns({ fontSize: '300%' })).errors.some(e => e.path === 'config.fontSize'), 'font sizes are the editor\'s');
  console.log('ok - the catalog check flags faint colours, text colours without a background and unreadable pairs');

  // ── What is behind a card ──
  assert.deepStrictEqual(looks.backdropOf({ config: {} }, {}), { ...looks.CARD, on: 'card' }, 'a plain card');
  assert.deepStrictEqual(looks.backdropOf({ transparent: true }, { bgDark: '#000000' }), { light: looks.PAGE.light, dark: '#000000', on: 'dashboard background', transparent: true });
  assert.ok(looks.backdropOf({ config: {} }, { transparentBlocks: true }).transparent, 'every card transparent');
  assert.ok(looks.backdropOf({ config: { transparent: true } }, { bgImage: '/sky.jpg' }).picture, 'a transparent card over a picture');
  assert.ok(looks.backdropOf({ config: {} }, { bgImage: '/sky.jpg', glassCards: true }).picture, 'glass cards over a picture');
  assert.ok(!looks.backdropOf({ glass: 'off' }, { bgImage: '/sky.jpg', glassCards: true }).picture, 'a card with glass off has its own background');
  const on = (config, appearance) => catalog.checkBlock({ type: 'gauge-card', config: { metric: 'battery_soc', ...config } }, { placement: 'dashboard', appearance });
  r = await on({ transparent: true, fontColor: '#111111' }, { bgImage: '/sky.jpg' });
  assert.ok(!r.warnings.some(w => w.path === 'config.fontColor'), 'a text colour chosen for the picture is fine');
  r = await on({ transparent: true }, { bgImage: '/sky.jpg' });
  assert.ok(r.warnings.some(w => w.path === 'config.fontColor' && /picture/.test(w.problem)), 'text that follows the theme over a picture');
  r = await on({ transparent: true, color: '#ffc107' }, { bgImage: '/sky.jpg', transparentBlocks: true });
  assert.ok(!r.warnings.some(w => w.path === 'config.color'), 'colours over a picture are not judged');
  r = await on({ transparent: true, color: '#4f46e5' }, {});
  assert.ok(r.warnings.some(w => w.path === 'config.color' && /dark dashboard background/.test(w.problem)), 'a transparent card is judged on the dashboard background');
  r = await on({ transparent: true, fontColor: '#ffffff' }, { bgLight: '#101010', bgDark: '#000000' });
  assert.ok(!r.warnings.some(w => w.path === 'config.fontColor'), 'white text on a dashboard dark in both modes');
  r = await on({ transparent: true, bgColor: '#222222' }, {});
  assert.ok(!r.warnings.some(w => w.path === 'config.bgColor'), 'a transparent card shows no background of its own');
  console.log('ok - colours are judged against what is behind the card: its own background, the dashboard\'s, or a picture');

  // ── The layout editor's check agrees ──
  const ed = await import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'colourContrast.js'))).toString('base64'));
  assert.deepStrictEqual([ed.CARD, ed.PAGE, ed.MIN_GRAPHIC, ed.MIN_TEXT], [looks.CARD, looks.PAGE, looks.MIN_GRAPHIC, looks.MIN_TEXT], 'the same backgrounds and limits');
  for (const [name, hex] of Object.entries(ed.PALETTE)) assert.strictEqual(hex, looks.PALETTE[name] && looks.PALETTE[name].hex, `palette ${name}`);
  for (const [a, b] of [['#ffc107', '#f5f5f5'], ['#333333', '#111111'], ['#be7a08', '#0f172a'], ['#ffffff', '#000000']]) assert.strictEqual(ed.contrast(a, b), looks.contrast(a, b), `contrast ${a} on ${b}`);
  const cases = [[{}, {}], [{ transparent: true }, {}], [{}, { transparentBlocks: true, bgDark: '#000000' }], [{ transparent: true }, { bgImage: '/sky.jpg' }], [{}, { glassCards: true, bgImage: '/sky.jpg' }], [{ glass: 'off' }, { glassCards: true, bgImage: '/sky.jpg' }], [{ glass: 'on' }, {}]];
  for (const [card, look] of cases) {
    const server = looks.backdropOf({ config: card }, look), browser = ed.backdropOf(card, look);
    assert.deepStrictEqual([!!browser.picture, browser.light, browser.dark, !!browser.transparent], [!!server.picture, server.light, server.dark, !!server.transparent], `backdrop ${JSON.stringify([card, look])}`);
  }
  // Notes appear where the server warns, and not where it doesn't.
  const graphic = async (color, card, look) => (await catalog.checkBlock({ type: 'gauge-card', config: { metric: 'battery_soc', color, ...card } }, { placement: 'dashboard', appearance: look })).warnings.some(w => w.path === 'config.color');
  for (const color of ['#ffc107', '#333333', '#be7a08', '#4f46e5', '#888888']) {
    for (const [card, look] of cases) {
      assert.strictEqual(!!ed.colourNote(color, 'graphic', ed.backdropOf(card, look)), await graphic(color, card, look), `${color} on ${JSON.stringify([card, look])}`);
    }
  }
  assert.match(ed.colourNote('#111111', 'text', ed.backdropOf({}, {})), /dark mode/);
  assert.strictEqual(ed.colourNote('#ffffff', 'text', ed.backdropOf({}, {}), { bgColor: '#222222' }), '', 'a readable pair');
  assert.match(ed.colourNote('#222222', 'background', ed.backdropOf({}, {}), {}), /set a text colour/);
  assert.strictEqual(ed.colourNote('#222222', 'background', ed.backdropOf({ transparent: true }, {}), {}), '', 'no background on a transparent card');
  console.log('ok - the layout editor judges colours as the server does');

  // ── A box ──
  const nowS = Math.floor(Date.now() / 1000);
  for (const m of ['battery_soc', 'pv_power', 'load_power']) database.getDb().prepare('INSERT INTO latest_metrics (metric, value, timestamp) VALUES (?, ?, ?)').run(m, 50, nowS);
  const control = apiTokens.create({ name: 'Hermes', scope: 'control' }).token;
  const read = apiTokens.create({ name: 'Viewer', scope: 'read' }).token;
  const app = express();
  app.use(require('express-rate-limit').rateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: 'draft-6', legacyHeaders: false }));
  app.use(apiTokens.middleware);
  app.use(apiTokens.unlessToken(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } })));
  app.use(apiTokens.unlessToken(csrfProtection));
  app.use(express.json());
  app.get('/signin', (q, s) => { q.session.authenticated = true; s.send('ok'); });
  app.get('/api/csrf-token', csrfToken);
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
      res.on('end', () => { if (browser && res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0]; let j = null; try { j = JSON.parse(t); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: j, text: t, headers: res.headers }); });
    });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
  try {
    // ── The looks for agents ──
    r = await call('GET', '/api/v1/card-looks', { token: read });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.palette.map(p => p.name), Object.keys(looks.PALETTE));
    assert.deepStrictEqual(r.body.cardBackground, looks.CARD);
    assert.ok(r.body.rules.length && r.body.cardOptions.fontColor && r.body.dashboardOptions);
    console.log('ok - GET /card-looks gives the palette, the card backgrounds, the rules and the look options');

    // ── Drafts ──
    const cards = [
      { type: 'gauge-card', config: { metric: 'battery_soc', title: 'SOC <room>', color: 'battery', fontSize: '115%', glass: 'off' }, gridX: 0, gridY: 0, gridW: 3, gridH: 5 },
      { type: 'chart-power', config: { datasets: [{ label: 'Solar', metric: 'pv_power', color: 'solar' }, { label: 'Load', metric: 'load_power', color: '#0c92ce' }] }, gridX: 3, gridY: 0, gridW: 9, gridH: 6 },
    ];
    for (const bad of [{ bgLight: 'red' }, { bgImage: 'http://example.com/a.png' }, { bgImage: '//example.com/a.png' }, { nonsense: 1 }]) {
      r = await call('POST', '/api/v1/dashboard-drafts', { token: control, body: { name: 'Bad', cards, appearance: bad } });
      assert.strictEqual(r.status, 400, `appearance ${JSON.stringify(bad)} is refused`);
      assert.match(JSON.stringify(r.body), /appearance|bgLight|bgImage|nonsense/i, `and the answer says why: ${JSON.stringify(r.body)}`);
    }
    r = await call('POST', '/api/v1/dashboard-drafts', { token: control, body: { name: 'Battery <room>', cards, appearance: { bgLight: '#eeeeee', bgDark: '#0a0a0a', bgImage: '/images/sky.jpg', glassCards: true } } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const made = r.body.draft;
    assert.strictEqual(made.cards[0].config.color, '#769250', 'a palette name is saved as its colour');
    assert.deepStrictEqual(made.cards[1].config.datasets.map(d => d.color), ['#be7a08', '#0c92ce'], 'in arrays too');
    assert.deepStrictEqual([made.cards[0].fontSize, made.cards[0].glass], ['115%', 'off'], 'looks are kept where the dashboard reads them');
    assert.deepStrictEqual([made.appearance.bgLight, made.appearance.bgImage, made.appearance.glassCards], ['#eeeeee', '/images/sky.jpg', true]);
    const onPicture = (r.body.warnings || []).filter(w => w.path === 'config.fontColor' && /picture/.test(w.problem)).map(w => w.card);
    assert.deepStrictEqual(onPicture, [1], 'cards are checked against the draft\'s own look: the glass card over its picture, not the one with glass off');
    console.log('ok - a draft turns palette names into colours, keeps looks on the card, and takes checked dashboard looks');

    // ── The sketch ──
    r = await call('GET', `/api/v1/dashboard-drafts/${made.id}/sketch`, { token: read });
    assert.strictEqual(r.status, 200);
    assert.match(r.body.sketch, /^ 0 AAABBBBBBBBB$/m);
    assert.match(r.body.sketch, /^A {2}"SOC <room>" /m);
    assert.match(r.body.sketch, /No problems found/);
    assert.deepStrictEqual(r.body.problems, []);
    r = await call('GET', `/api/v1/dashboard-drafts/${made.id}/sketch?format=svg`, { token: read });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers['content-type'], /^image\/svg\+xml/);
    assert.match(r.headers['content-security-policy'], /default-src 'none'/);
    assert.ok(r.text.startsWith('<svg') && r.text.includes('SOC &lt;room&gt;') && !r.text.includes('<room>'), 'the picture escapes the words');
    assert.strictEqual((await call('GET', '/api/v1/dashboard-drafts/nope/sketch', { token: read })).status, 404);
    assert.strictEqual((await call('GET', '/api/v1/dashboards/nope/sketch', { token: read })).status, 404);
    assert.strictEqual((await call('GET', `/api/v1/dashboard-drafts/${made.id}/sketch`)).status, 401, 'needs a token');

    const flawed = { name: 'Flawed', layout: [
      { type: 'gauge-card', config: { title: 'A' }, gridX: 0, gridY: 0, gridW: 3, gridH: 5 },
      { type: 'chart-power', config: {}, gridX: 3, gridY: 0, gridW: 9, gridH: 6 },
      { type: 'ring-gauge', config: {}, gridX: 2, gridY: 4, gridW: 4, gridH: 4 },
      { type: 'text-block', config: {}, gridX: 10, gridY: 10, gridW: 4, gridH: 2 },
    ] };
    const t = await sketch.text(flawed);
    const said = t.problems.map(p => p.problem).join('\n');
    assert.match(said, /C \(Ring gauge\) is too short/);
    assert.match(said, /D \(.+\) runs past the right edge/);
    assert.match(said, /A \(A\) and C \(Ring gauge\) are on top of each other/);
    assert.match(said, /B \(.+\) and C \(Ring gauge\) are on top of each other/);
    assert.match(said, /empty cells with cards below them/);
    assert.match(t.text, /#/, 'the overlap shows on the map');
    assert.ok(!(await sketch.analyse({ ...flawed, grid: { overlap: true } })).problems.some(p => /on top/.test(p.problem)), 'unless the dashboard allows overlap');
    const s = await sketch.svg(flawed);
    assert.match(s.svg, /stroke="#c94a3e"/, 'flagged cards are drawn in red');
    const fine = await sketch.text({ name: 'Fine', grid: { columns: 24, rowHeight: 25 }, layout: [{ type: 'gauge-card', config: {}, gridX: 0, gridY: 0, gridW: 6, gridH: 10 }] });
    assert.match(fine.text, /^ 0 AAA\.{9}$/m, 'a finer grid is drawn at 12 columns');
    console.log('ok - the sketch finds overlaps, cards past the edge, cards too small and holes; the SVG escapes words');

    // ── Publishing keeps the looks ──
    await call('GET', '/signin', { browser: true });
    csrf = (await call('GET', '/api/csrf-token', { browser: true })).body.token;
    r = await call('POST', `/api/v1/dashboard-drafts/${made.id}/publish`, { browser: true, body: {} });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const live = getDashboardConfig().dashboards.find(d => d.id === r.body.dashboardId);
    assert.deepStrictEqual([live.appearance.bgLight, live.appearance.glassCards], ['#eeeeee', true], 'the looks are published');
    assert.strictEqual(live.layout[0].config.color, '#769250');
    r = await call('GET', `/api/v1/dashboards/${live.id}/sketch`, { token: read });
    assert.strictEqual(r.status, 200);
    assert.match(r.body.sketch, /^Battery <room>: 2 cards/);
    console.log('ok - publishing keeps the dashboard looks; a live dashboard can be sketched');
  } finally {
    server.close();
  }
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
