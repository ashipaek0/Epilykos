'use strict';
const checks = require('./_checks');
/**
 * The dashboard card catalog (modules/cardCatalog.js):
 * - the catalog, the layout editor's library (public/js/editor-catalog.js) and the cards the dashboard can draw
 *   (public/js/components/index.js) list exactly the same types;
 * - every type has a description, a size, a schema whose reading options are text, and an example that passes;
 * - every card of the dashboards that ship (presets/) passes, with no unknown options;
 * - the checker finds what an agent gets wrong: an unknown type, a value outside its choices or range, a reading
 *   that doesn't exist (a role placeholder always counts), a control card on a dashboard, a frame from an agent,
 *   an address that isn't https or a path on this box, a size off the grid, a bad metric-cards list;
 * - API v1 lists the types, describes one, and checks a card, with a read token.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-card-catalog-'));
const repo = path.join(__dirname, '..');
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
process.env.API_TOKENS_FILE = path.join(tmp, 'data', 'api-tokens.json');
const database = require('../modules/database');
database.initializeDatabase();
const catalog = require('../modules/cardCatalog');

(async () => {
  // ── Three lists, one set of types ──
  const { blocks } = await catalog.loadEditorBlocks();
  const editorTypes = Object.keys(blocks).sort();
  const indexSource = fs.readFileSync(path.join(repo, 'public/js/components/index.js'), 'utf8');
  const drawn = [...new Set([...indexSource.matchAll(/^\s+'([a-z0-9-]+)':\s/gm)].map(m => m[1]))].sort();
  const described = Object.keys(catalog.OPTIONS).sort();
  assert.deepStrictEqual(described, editorTypes, 'the catalog has exactly the editor\'s types');
  assert.deepStrictEqual(described, drawn, 'and exactly the cards the dashboard draws');
  console.log(`ok - the catalog, the layout editor and the dashboard agree on ${described.length} card types`);

  // ── Each type ──
  const types = await catalog.listTypes();
  assert.strictEqual(types.length, described.length);
  const readingOptions = [];
  const walk = (schema, at, type) => {
    if (!schema || typeof schema !== 'object') return;
    if (schema['x-metric']) { assert.strictEqual(schema.type, 'string', `${type} ${at}: a reading option is text`); readingOptions.push(`${type}:${at}`); }
    for (const [k, v] of Object.entries(schema.properties || {})) walk(v, `${at}.${k}`, type);
    if (schema.items) walk(schema.items, `${at}[]`, type);
  };
  for (const t of types) {
    assert.ok(t.name && t.description.length > 10, `${t.type} has a name and description`);
    assert.ok(Number.isInteger(t.defaultSize.w) && t.defaultSize.w >= 1 && t.defaultSize.w <= 12 && Number.isInteger(t.defaultSize.h), `${t.type} has a size on the 12-column grid`);
    assert.ok(['dashboard', 'controls'].includes(t.placement));
    assert.strictEqual(t.placement === 'controls', blocks[t.type].group === 'controls', `${t.type}: controls cards go on the Controls page`);
    walk(t.config, 'config', t.type);
    if (t.blockFields) walk(t.blockFields, '', t.type);
    const example = await catalog.checkBlock(t.example, { placement: t.placement });
    assert.ok(example.ok, `${t.type} example passes: ${JSON.stringify(example.errors)}`);
    assert.deepStrictEqual(example.warnings, [], `${t.type} example uses only catalog options`);
  }
  assert.ok(readingOptions.length >= 90, `reading options are marked (${readingOptions.length})`);
  console.log(`ok - every type is described, sized and placed, with an example that passes (${readingOptions.length} reading options)`);

  // ── The dashboards that ship ──
  let shipped = 0;
  const colourNotes = [];
  for (const file of fs.readdirSync(path.join(repo, 'presets')).filter(f => f.endsWith('.json') && f !== 'index.json')) {
    const preset = JSON.parse(fs.readFileSync(path.join(repo, 'presets', file), 'utf8'));
    for (const dash of preset.dashboards) {
      for (const block of dash.layout) {
        const r = await catalog.checkBlock(block, { placement: catalog.OPTIONS[block.type] && catalog.OPTIONS[block.type].placement || 'dashboard', appearance: dash.appearance || {} });
        assert.ok(r.ok, `${file} ${block.type}: ${JSON.stringify(r.errors)}`);
        assert.deepStrictEqual(r.warnings.filter(w => /not in the catalog/.test(w.problem)), [], `${file} ${block.type}: no options unknown to the catalog`);
        // Colours are judged against what is behind them on that dashboard: its card, its background, or its picture.
        for (const w of r.warnings.filter(x => !/not in the catalog/.test(x.problem))) colourNotes.push(`${file} ${block.type} ${w.path}: ${w.problem}`);
        shipped++;
      }
    }
  }
  assert.ok(shipped >= 15);
  assert.deepStrictEqual(colourNotes, [], 'every colour on the bundled dashboards is easy to see in light and dark mode');
  console.log(`ok - all ${shipped} cards of the bundled dashboards pass, and their colours are easy to see in both modes`);

  // ── What an agent gets wrong ──
  const readings = new Set(['battery_soc', 'pv_power']);
  const problems = async (block, opts = {}) => (await catalog.checkBlock(block, { readings, ...opts })).errors.map(e => `${e.path}: ${e.problem}`);
  assert.match((await problems({ type: 'gauge-cards', config: {} }))[0], /unknown card type/);
  assert.match((await problems(null))[0], /must be an object/);
  assert.deepStrictEqual(await problems({ type: 'gauge-card', config: { metric: 'battery_soc', min: 0, max: 100 } }), []);
  assert.deepStrictEqual(await problems({ type: 'gauge-card', config: { metric: '{{role:battery_soc}}' } }), [], 'a role placeholder counts');
  assert.deepStrictEqual(await problems({ type: 'gauge-card', config: { metric: 'battery_sco' } }), ['config.metric: there is no reading named "battery_sco"']);
  assert.deepStrictEqual(await problems({ type: 'gauge-card', config: {} }), ['config: needs metric']);
  assert.deepStrictEqual(await problems({ type: 'gauge-card', config: { metric: 'pv_power', max: 'lots' } }), ['config.max: must be a number']);
  assert.deepStrictEqual(await problems({ type: 'bar-single', config: { metric: 'pv_power', range: '30d' } }), ['config.range: must be one of "24h", "7d"']);
  assert.deepStrictEqual(await problems({ type: 'ring-gauge', config: { rings: [1, 2, 3, 4].map(() => ({ metric: 'pv_power' })) } }), ['config.rings: must have at most 3 items']);
  assert.deepStrictEqual(await problems({ type: 'ring-gauge', config: { rings: [{ metric: 'pv_power' }, { metric: 'nope' }] } }), ['config.rings[1].metric: there is no reading named "nope"']);
  assert.deepStrictEqual(await problems({ type: 'peak-histogram', config: { bins: 3 } }), ['config.bins: must be at least 4']);
  assert.deepStrictEqual(await problems({ type: 'switch-block', config: { entity: 'switch.geyser' } }), ['type: a control card goes on the Controls page, not a dashboard']);
  assert.deepStrictEqual(await problems({ type: 'switch-block', config: { entity: 'switch.geyser' } }, { placement: 'controls' }), []);
  assert.deepStrictEqual(await problems({ type: 'gauge-card', config: { metric: 'pv_power' } }, { placement: 'controls' }), ['type: only control cards go on the Controls page']);
  assert.deepStrictEqual(await problems({ type: 'iframe-card', config: { url: 'https://example.com' } }), [], 'a person may add a frame');
  assert.deepStrictEqual(await problems({ type: 'iframe-card', config: { url: 'https://example.com' } }, { byAgent: true }), ['type: an agent may not add this card type; add it in the layout editor']);
  assert.deepStrictEqual(await problems({ type: 'iframe-card', config: { url: 'javascript:alert(1)' } }), ['config.url: must be an https:// address']);
  assert.deepStrictEqual(await problems({ type: 'system-hero', config: { image: '//evil.example/x.png' } }), ['config.image: must be an https:// address or a path starting with /']);
  assert.deepStrictEqual(await problems({ type: 'system-hero', config: { image: '/images/house.png' } }), []);
  assert.deepStrictEqual(await problems({ type: 'gauge-card', gridW: 0, gridH: 2.5, config: { metric: 'pv_power' } }), ['gridW: must be a whole number of grid cells from 1 to 200', 'gridH: must be a whole number of grid cells from 1 to 200']);
  assert.deepStrictEqual(await problems({ type: 'metric-cards', cards: [{ title: 'SOC', metric: 'battery_soc' }, { metric: 'nope' }] }), ['cards[1].metric: there is no reading named "nope"']);
  assert.deepStrictEqual(await problems({ type: 'metric-cards', cards: 'SOC' }), ['cards: must be a list']);
  const r = await catalog.checkBlock({ type: 'gauge-card', config: { metric: 'pv_power', sparkle: true, bgColor: '#000' } }, { readings });
  assert.ok(r.ok, 'an unknown option is not an error');
  assert.deepStrictEqual(r.warnings.filter(w => /not in the catalog/.test(w.problem)), [{ path: 'config.sparkle', problem: 'not in the catalog; kept as it is' }], 'but is noted; look options are not');
  assert.match(r.warnings.find(w => w.path === 'config.bgColor').problem, /stays the same in dark mode/, 'a background without a text colour is warned about');
  assert.deepStrictEqual(r.readings, ['pv_power']);
  console.log('ok - the checker finds unknown types, bad values, missing readings, wrong placement, frames from agents and bad addresses');

  // ── Over API v1 ──
  const express = require('express');
  const apiTokens = require('../modules/apiTokens');
  const { token } = apiTokens.create({ name: 'designer', scope: 'read' });
  database.getDb().prepare('INSERT INTO latest_metrics (metric, value, timestamp) VALUES (?, ?, ?)').run('battery_soc', 80, Math.floor(Date.now() / 1000));
  const app = express();
  app.use(require('express-rate-limit').rateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: 'draft-6', legacyHeaders: false }));
  app.use(apiTokens.middleware);
  app.use(express.json());
  app.use('/api/v1', require('../routes/v1'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(res => server.once('listening', res));
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let t = ''; res.on('data', c => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t) }));
    });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
  try {
    let res = await call('GET', '/api/v1/card-types');
    assert.strictEqual(res.body.cardTypes.length, described.length);
    assert.ok(!('config' in res.body.cardTypes[0]), 'the list is short: no schemas');
    assert.match(res.body.grid, /12 columns/);
    res = await call('GET', '/api/v1/card-types?group=Controls');
    assert.ok(res.body.cardTypes.length >= 6 && res.body.cardTypes.every(t => t.placement === 'controls'));
    res = await call('GET', '/api/v1/card-types/gauge-card');
    assert.strictEqual(res.body.cardType.config.properties.metric['x-metric'], true);
    assert.strictEqual((await call('GET', '/api/v1/card-types/nope')).status, 404);
    res = await call('POST', '/api/v1/cards/check', { card: { type: 'gauge-card', config: { metric: 'battery_soc' } } });
    assert.deepStrictEqual([res.status, res.body.ok], [200, true], 'a read token may check a card');
    res = await call('POST', '/api/v1/cards/check', { card: { type: 'gauge-card', config: { metric: 'pv_power' } } });
    assert.strictEqual(res.body.ok, false);
    assert.match(res.body.errors[0].problem, /no reading named "pv_power"/);
    res = await call('POST', '/api/v1/cards/check', { card: { type: 'iframe-card', config: { url: 'https://example.com' } } });
    assert.match(res.body.errors[0].problem, /agent may not add/, 'a token counts as an agent');
    assert.strictEqual((await call('POST', '/api/v1/cards/check', { card: { type: 'gauge-card' }, placement: 'roof' })).status, 400);
    console.log('ok - API v1 lists the types, describes one, and checks a card with a read token');
  } finally {
    server.close();
  }
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
