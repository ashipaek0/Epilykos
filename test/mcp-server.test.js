'use strict';
const checks = require('./_checks');
/**
 * The MCP server (modules/mcpServer.js), driven by the SDK's own MCP client over Streamable HTTP:
 * - only API tokens get in; no token and a revoked token are refused;
 * - a read token sees only read tools (plus checking and dry-running automations); a control token sees all;
 * - tools return the same replies as API v1, errors as isError with the v1 { error, code };
 * - changes go through the same checks (Allow device changes, expected value) and are logged with the token's name;
 * - every tool calls an operation of modules/apiV1.js, and has a description and annotations.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-mcp-'));
process.chdir(tmp);
process.env.SETTINGS_PASSWORD = 'made-up-test-password';
process.env.API_TOKENS_FILE = path.join(tmp, 'data', 'api-tokens.json');
const database = require('../modules/database');
database.initializeDatabase();
const express = require('express');
const session = require('express-session');
const apiTokens = require('../modules/apiTokens');
const { csrfProtection } = require('../modules/csrfProtection');
const controls = require('../modules/deviceControls');
const api = require('../modules/apiV1');
const mcp = require('../modules/mcpServer');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

(async () => {
  // ── The tool list itself ──
  const ops = new Set(Object.values(api));
  for (const t of mcp.TOOLS) {
    assert.ok(ops.has(t.uses || t.op), `${t.name} runs an API v1 operation`);
    assert.ok(t.description && t.description.length > 20, `${t.name} explains itself`);
    assert.ok(t.annotations && typeof t.annotations.readOnlyHint === 'boolean', `${t.name} says whether it changes anything`);
    assert.strictEqual(t.annotations.readOnlyHint, t.scope === 'read', `${t.name}: read-only exactly when any token may use it`);
    assert.match(t.name, /^[a-z_]+$/);
  }
  assert.strictEqual(new Set(mcp.TOOLS.map(t => t.name)).size, mcp.TOOLS.length, 'names are unique');
  console.log(`ok - ${mcp.TOOLS.length} tools, each running an API v1 operation, described and annotated`);

  // ── A box ──
  database.setConfig('tuya_devices', JSON.stringify([{ name: 'Geyser', enabled: true, dps: { relay: 1 } }]));
  const nowS = Math.floor(Date.now() / 1000);
  database.getDb().prepare('INSERT INTO latest_metrics (metric, value, timestamp, unit) VALUES (?, ?, ?, ?)').run('battery_soc', 87, nowS - 30, '%');
  let inverterValue = 40;
  const sent = [];
  controls.listDevices = () => [{ name: 'Inverter 1', kind: 'dongle', profile: 'geta', profileName: 'GETA 3K6',
    settings: [{ type: 'number', name: 'charge_current', label: 'Charge current', unit: 'A', min: 0, max: 100, step: 1 }] }];
  controls.readSetting = async () => ({ value: inverterValue, inRange: true });
  controls.changeSetting = async (p, req) => {
    sent.push({ ...p, by: req.apiToken && req.apiToken.name });
    if (p.expected !== inverterValue) return { success: false, error: `It changed since you looked: it is now ${inverterValue}.`, current: inverterValue };
    inverterValue = p.value;
    return { success: true, value: inverterValue };
  };
  const read = apiTokens.create({ name: 'Hermes reads', scope: 'read' });
  const control = apiTokens.create({ name: 'Hermes', scope: 'control' });
  const gone = apiTokens.create({ name: 'Old', scope: 'admin' });
  apiTokens.revoke(gone.record.id);

  const app = express();
  app.use(require('express-rate-limit').rateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: 'draft-6', legacyHeaders: false }));
  app.use(apiTokens.middleware);
  app.use(apiTokens.unlessToken(session({ secret: 'test-only', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } })));
  app.use(apiTokens.unlessToken(csrfProtection));
  app.use(express.json());
  app.all('/api/mcp', mcp.handle);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(res => server.once('listening', res));
  const url = new URL(`http://127.0.0.1:${server.address().port}/api/mcp`);
  async function connect(token) {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} } }));
    return client;
  }
  const result = r => JSON.parse(r.content[0].text);
  try {
    // ── Who gets in ──
    await assert.rejects(connect(null), 'no token');
    await assert.rejects(connect(gone.token), 'a revoked token');
    const raw = await fetch(url, { headers: { Authorization: `Bearer ${read.token}` } });
    assert.strictEqual(raw.status, 405, 'GET is refused: the server is stateless');
    console.log('ok - only a valid API token gets in; GET is refused');

    // ── What each token sees ──
    const reader = await connect(read.token);
    assert.strictEqual(reader.getServerVersion().name, 'epilykos');
    assert.match(reader.getInstructions(), /Ask the user before every change/);
    const readTools = (await reader.listTools()).tools.map(t => t.name).sort();
    assert.deepStrictEqual(readTools, mcp.TOOLS.filter(t => t.scope === 'read').map(t => t.name).sort());
    assert.ok(readTools.includes('dry_run_automation') && !readTools.includes('change_device_setting'));
    const controller = await connect(control.token);
    const allTools = (await controller.listTools()).tools;
    assert.strictEqual(allTools.length, mcp.TOOLS.length);
    const change = allTools.find(t => t.name === 'change_device_setting');
    assert.deepStrictEqual(change.inputSchema.required.sort(), ['device', 'expected', 'setting', 'value']);
    assert.strictEqual(change.annotations.readOnlyHint, false);
    assert.strictEqual(allTools.find(t => t.name === 'delete_automation').annotations.destructiveHint, true);
    console.log('ok - a read token sees the read tools only; a control token sees them all, with schemas and hints');

    // ── Reading ──
    let r = await reader.callTool({ name: 'get_overview', arguments: {} });
    assert.deepStrictEqual(result(r).caller, { via: 'token', name: 'Hermes reads', scope: 'read' });
    r = await reader.callTool({ name: 'list_readings', arguments: { names: ['battery_soc'] } });
    assert.strictEqual(result(r).readings[0].value, 87);
    assert.strictEqual(result(r).readings[0].unit, '%');
    r = await reader.callTool({ name: 'get_reading_history', arguments: { name: 'nope' } });
    assert.strictEqual(r.isError, true);
    assert.strictEqual(result(r).code, 'not_found');
    r = await reader.callTool({ name: 'get_health', arguments: {} });
    assert.strictEqual(typeof result(r).attention, 'number');
    r = await reader.callTool({ name: 'read_device_setting', arguments: { device: 'Inverter 1', setting: 'charge_current' } });
    assert.strictEqual(result(r).value, 40);
    const def = { name: 'Geyser on sun', enabled: true, when: [{ type: 'metric', metric: 'battery_soc', operator: 'gt', value: 90 }],
      then: [{ target: { source: 'tuya', device: 'Geyser', entity: 'relay' }, op: 'on' }] };
    r = await reader.callTool({ name: 'dry_run_automation', arguments: { definition: def } });
    assert.strictEqual(result(r).dryRun.met, false);
    r = await reader.callTool({ name: 'change_device_setting', arguments: { device: 'Inverter 1', setting: 'charge_current', value: 50, expected: 40 } });
    assert.strictEqual(r.isError, true, 'a read token cannot call a tool it was not offered');
    assert.strictEqual(inverterValue, 40);
    console.log('ok - read tools answer as API v1 does, and a read token cannot change anything');

    // ── Changing ──
    const args = { device: 'Inverter 1', setting: 'charge_current', value: 50, expected: 40 };
    r = await controller.callTool({ name: 'change_device_setting', arguments: args });
    assert.deepStrictEqual([r.isError, result(r).code], [true, 'device_changes_off'], '"Allow device changes" is off');
    controls.setSwitches({ enabled: true });
    r = await controller.callTool({ name: 'change_device_setting', arguments: { ...args, expected: 39 } });
    assert.deepStrictEqual([r.isError, result(r).code, result(r).current], [true, 'changed_since_read', 40]);
    r = await controller.callTool({ name: 'change_device_setting', arguments: args });
    assert.ok(!r.isError);
    assert.strictEqual(result(r).value, 50);
    assert.strictEqual(sent[sent.length - 1].by, 'Hermes', 'the change is made as the token');
    r = await controller.callTool({ name: 'change_device_setting', arguments: { device: 'Inverter 1', setting: 'charge_current' } });
    assert.strictEqual(r.isError, true, 'missing arguments are refused by the schema');
    r = await controller.callTool({ name: 'create_automation', arguments: { definition: def } });
    const made = result(r).automation;
    assert.strictEqual(made.updatedBy, 'token:Hermes');
    r = await controller.callTool({ name: 'suspend_automation', arguments: { id: made.id, untilResumed: true } });
    assert.strictEqual(result(r).automation.suspendedUntilResumed, true);
    r = await controller.callTool({ name: 'set_automations_paused', arguments: { paused: true } });
    assert.strictEqual(result(r).paused, true);
    r = await controller.callTool({ name: 'delete_automation', arguments: { id: made.id } });
    assert.deepStrictEqual(result(r), { deleted: true, id: made.id });
    r = await reader.callTool({ name: 'list_changes', arguments: { limit: 20 } });
    const labels = result(r).changes.map(c => c.label);
    for (const l of ['Automation created', 'Automation suspended', 'Automations paused', 'Automation deleted']) assert.ok(labels.includes(l), l);
    console.log('ok - control tools change things through the same checks as API v1, logged as the token');

    // ── Looks and sketches ──
    r = await reader.callTool({ name: 'get_card_looks', arguments: {} });
    assert.ok(result(r).palette.some(p => p.name === 'solar' && p.contrast.light >= 3 && p.contrast.dark >= 3), 'the palette, with its contrast');
    r = await controller.callTool({ name: 'create_dashboard_draft', arguments: { name: 'Looks', appearance: { bgLight: '#eeeeee' }, cards: [{ type: 'gauge-card', config: { metric: 'battery_soc', color: 'battery' }, gridX: 0, gridY: 0, gridW: 3, gridH: 5 }, { type: 'gauge-card', config: { metric: 'battery_soc' }, gridX: 2, gridY: 0, gridW: 3, gridH: 5 }] } });
    const looked = result(r).draft;
    assert.strictEqual(looked.cards[0].config.color, '#769250', 'a palette name is saved as its colour');
    assert.strictEqual(looked.appearance.bgLight, '#eeeeee', 'the dashboard looks get through MCP');
    r = await reader.callTool({ name: 'sketch_dashboard_draft', arguments: { id: looked.id } });
    assert.match(result(r).sketch, /^ 0 AA#BB/m, 'the map shows the overlap');
    assert.ok(result(r).problems.some(p => /on top of each other/.test(p.problem)));
    r = await reader.callTool({ name: 'sketch_dashboard_draft', arguments: { id: 'nope' } });
    assert.strictEqual(r.isError, true, 'no such draft');
    await controller.callTool({ name: 'delete_dashboard_draft', arguments: { id: looked.id } });
    console.log('ok - card looks and the layout sketch over MCP; palette names become colours');

    // A token revoked while a client is connected stops at its next message.
    apiTokens.revoke(control.record.id);
    await assert.rejects(controller.callTool({ name: 'list_automations', arguments: {} }));
    console.log('ok - revoking a token stops a connected client at its next call');
    await reader.close();
  } finally {
    server.close();
  }
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
