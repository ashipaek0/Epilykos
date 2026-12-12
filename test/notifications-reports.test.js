'use strict';

/**
 * Notifications phase 3–4: persisted rule state, scheduled reports (day
 * summary, forecast with "only below", status), the webhook channel, the
 * forecast.unavailable event wiring and Telegram commands.
 *
 * Isolation: chdir into a mkdtemp scratch dir (DB_PATH is CWD-relative) and
 * point ENC_KEY_FILE there. No network: channel sends and Telegram fetches
 * are stubbed, the forecast is stubbed on the solar module.
 *
 * Run: node --test test/notifications-reports.test.js
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-notif-reports-'));
process.chdir(tmp);
process.env.ENC_KEY_FILE = path.join(tmp, 'encryption-key');

const { initializeDatabase, getDb, setConfig } = require('../modules/database');
initializeDatabase();
const solar = require('../modules/solar');
const notifications = require('../modules/notifications');
const rules = require('../modules/notifications/rules');
const reports = require('../modules/notifications/reports');
const store = require('../modules/notifications/store');
const { CHANNEL_TYPES } = require('../modules/notifications/dispatcher');
const { normalizeRule } = require('../modules/notifications/routes');
const webhook = require('../modules/notifications/channels/webhook');
const bot = require('../modules/notifications/telegramBot');

// Built at runtime so no file holds a token-shaped string (secret scanners).
const fakeToken = (botId = 123456) => `${botId}:${'x'.repeat(35)}`;

const sent = [];
CHANNEL_TYPES.telegram.send = async (config, msg) => { sent.push({ config, msg }); };
const TG = { id: 'ch_tg', type: 'telegram', name: 'Me', enabled: true, config: { bot_token: fakeToken(), chat_id: '42' } };

before(() => {
  store.saveChannels([TG]);
  notifications.init();
});
after(() => notifications.stop());

const today = reports.dayString(0), tomorrow = reports.dayString(1);
const at = (h, m) => { const d = new Date(); d.setHours(h, m, 0, 0); return d; };

test('dueSchedules: time window, weekdays, once a day', () => {
  const r = { id: 's1', kind: 'schedule', enabled: true, time: '21:00', days: [] };
  const date = (h, m) => new Date(2026, 9, 12, h, m); // a Monday
  assert.deepStrictEqual(rules.dueSchedules([r], date(20, 59), {}, '2026-10-12'), []);
  assert.strictEqual(rules.dueSchedules([r], date(21, 0), {}, '2026-10-12').length, 1);
  assert.strictEqual(rules.dueSchedules([r], date(22, 30), {}, '2026-10-12').length, 1, 'catch up within 2 h');
  assert.deepStrictEqual(rules.dueSchedules([r], date(23, 30), {}, '2026-10-12'), [], 'too late, skip the day');
  assert.deepStrictEqual(rules.dueSchedules([r], date(21, 5), { s1: '2026-10-12' }, '2026-10-12'), [], 'already ran');
  assert.deepStrictEqual(rules.dueSchedules([{ ...r, days: [0, 6] }], date(21, 0), {}, '2026-10-12'), [], 'weekends only');
  assert.strictEqual(rules.dueSchedules([{ ...r, days: [1] }], date(21, 0), {}, '2026-10-12').length, 1);
});

test('metric rule state survives a restart (no repeat alert, no lost cooldown)', () => {
  const rule = { id: 'r1', kind: 'metric', enabled: true, name: 'Low', metric: 'SOC', operator: 'lt', value: 20, cooldown_s: 3600, channels: [] };
  const rows = new Map([['SOC', { value: 10, timestamp: 1000, unit: '%' }]]);
  const a = rules.createMetricEvaluator();
  assert.strictEqual(a.evaluate([rule], rows, 1000).length, 1);
  const saved = JSON.parse(JSON.stringify(a.exportState()));
  const b = rules.createMetricEvaluator();
  b.importState(saved);
  assert.strictEqual(b.evaluate([rule], rows, 1030).length, 0, 'still firing after restart: no second alert');
  const c = rules.createMetricEvaluator();
  c.importState({ r1: { ...saved.r1, sig: 'other' } });
  assert.strictEqual(c.evaluate([rule], rows, 1030).length, 1, 'a changed rule starts fresh');
  c.importState({ bad: { phase: 'nonsense' }, worse: null });
  assert.ok(!c.states.has('bad'));
});

test('index persists rule state to config when it changes', () => {
  store.saveRules([{ id: 'rp', kind: 'metric', enabled: true, name: 'Low', metric: 'Battery SOC', operator: 'lt', value: 20, cooldown_s: 0, for_s: 0, channels: [TG.id] }]);
  getDb().prepare('INSERT OR REPLACE INTO latest_metrics (metric, value, timestamp, unit) VALUES (?, ?, ?, ?)').run('Battery SOC', 15, Math.floor(Date.now() / 1000), '%');
  notifications.evaluateMetrics();
  assert.strictEqual(store.getState().metric.rp.phase, 'firing');
  store.saveRules([]);
});

test('day summary reads the day totals and grid time', async () => {
  const { start } = reports.dayBounds(today);
  getDb().prepare('INSERT INTO history (timestamp, daily_solar, daily_consumption, daily_grid_import, daily_grid_export) VALUES (?, ?, ?, ?, ?)')
    .run(start + 3600, 12.34, 20.5, 6.1, 0);
  setConfig('grid_status_entity', 'Grid Status');
  // The grid goes off a quarter, and back on half, of the way through the day so far. (Fixed offsets such as
  // +30 min and +90 min are in the future in the first hour or two of the day, which no real log has.)
  const elapsed = Math.floor(Date.now() / 1000) - start;
  const offAt = start + Math.floor(elapsed / 4), onAt = start + Math.floor(elapsed / 2);
  getDb().prepare('INSERT INTO grid_status (timestamp, state) VALUES (?, ?)').run(start - 600, 1);
  getDb().prepare('INSERT INTO grid_status (timestamp, state) VALUES (?, ?)').run(offAt, 0);
  getDb().prepare('INSERT INTO grid_status (timestamp, state) VALUES (?, ?)').run(onAt, 1);
  const r = await reports.daySummary('today');
  assert.strictEqual(r.title, "Today's energy");
  assert.match(r.body, /☀️ Solar: 12\.3 kWh/);
  assert.match(r.body, /🏠 Used: 20\.5 kWh/);
  assert.match(r.body, /🔌 Grid: 6\.1 kWh in, 0 kWh out/);
  assert.match(r.body, /⚡ Grid available: /);
  // On at start → off at a quarter of the day so far → on again at half: off for the time between.
  const { end } = reports.dayBounds(today);
  const span = Math.min(end, Math.floor(Date.now() / 1000)) - start;
  assert.strictEqual(reports.gridOnSeconds(getDb(), start, end), span - (onAt - offAt));
  const y = await reports.daySummary('yesterday');
  assert.match(y.body, /No energy totals recorded/);
});

test('status report uses the role metrics', async () => {
  setConfig('role_metrics', JSON.stringify({ solar: 'PV Power', battery_soc: 'Battery SOC', consumption: 'Load Power' }));
  const now = Math.floor(Date.now() / 1000);
  getDb().prepare('INSERT OR REPLACE INTO latest_metrics (metric, value, timestamp, unit) VALUES (?, ?, ?, ?)').run('PV Power', 2450, now, 'W');
  getDb().prepare('INSERT OR REPLACE INTO latest_metrics (metric, value, timestamp, unit) VALUES (?, ?, ?, ?)').run('Load Power', 0.8, now, 'kW');
  const r = await reports.statusReport();
  assert.match(r.body, /☀️ Solar: 2\.45 kW/);
  assert.match(r.body, /🏠 Load: 800 W/);
  assert.match(r.body, /🔋 Battery: 15%/);
  assert.match(r.body, /Updated just now/);
});

test('scheduled forecast report honours "only below"', async () => {
  solar.getSolarForecast = async () => ({ source_label: 'Open-Meteo', daily: [{ date: tomorrow, total_kwh: 3.2, peak_kw: 1.1 }] });
  const rule = { id: 'sf', kind: 'schedule', enabled: true, name: 'Low solar tomorrow', report: 'forecast', day: 'tomorrow', time: '19:00', days: [], below_kwh: 5, severity: 'warning', channels: [TG.id] };
  store.saveRules([rule]);
  sent.length = 0;
  assert.strictEqual((await notifications.runSchedules(at(19, 1))).length, 1);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].msg.title, 'Low solar tomorrow', 'the rule name is the title');
  assert.match(sent[0].msg.body, /^Your panels are expected to make 3\.2 kWh tomorrow\.\nYou asked to be told when that's under 5 kWh\./, 'what is expected, for which day, and why it was sent come first');
  assert.match(sent[0].msg.body, /\n\nPeak solar output: up to 1\.1 kW · Forecast from Open-Meteo$/, 'the details come last (no periods in this forecast, so no time)');
  assert.strictEqual(sent[0].msg.shortBody, 'Solar tomorrow: about 3.2 kWh\nYou set this alert for days under 5 kWh\nForecast: Open-Meteo', 'a short form for phones');
  assert.strictEqual((await notifications.runSchedules(at(19, 2))).length, 0, 'once a day');
  assert.strictEqual(store.getState().schedule.sf, today, 'last run persisted');

  // A sunny day: the rule runs but sends nothing.
  solar.getSolarForecast = async () => ({ daily: [{ date: tomorrow, total_kwh: 18, peak_kw: 4 }] });
  store.saveRules([{ ...rule, id: 'sf2' }]);
  sent.length = 0;
  await notifications.runSchedules(at(19, 3));
  assert.strictEqual(sent.length, 0);
});

test('a limited forecast says why it was sent, and compares with recent solar and use', async () => {
  // Four recent days of totals: solar averages 22.5 kWh, use averages 26 kWh.
  for (const [back, sol, use] of [[1, 22, 25], [2, 23, 26], [3, 21, 27], [4, 24, 26]]) {
    const { start } = reports.dayBounds(reports.dayString(-back));
    getDb().prepare('INSERT INTO history (timestamp, daily_solar, daily_consumption) VALUES (?, ?, ?)').run(start + 43200, sol, use);
  }
  solar.getSolarForecast = async () => ({ source_label: 'Open-Meteo', daily: [{ date: tomorrow, total_kwh: 28.9, peak_kw: 4.1 }] });
  const rule = { id: 'sl', kind: 'schedule', enabled: true, name: 'Low solar tomorrow', report: 'forecast', day: 'tomorrow', time: '19:00', days: [], below_kwh: 30, severity: 'warning', channels: [TG.id] };
  store.saveRules([rule]);
  sent.length = 0;
  await notifications.runSchedules(at(19, 4));
  assert.strictEqual(sent.length, 1, 'below the limit, so it is sent');
  const body = sent[0].msg.body;
  assert.match(body, /^You asked to be told when that's under 30 kWh\.$/m, 'the limit that made it a warning, as the user\'s own setting');
  assert.match(body, /🏠 Your home usually uses about 26 kWh a day/, 'with recent use beside it');
  assert.match(body, /✅ That should cover what your home usually uses/, 'and whether the forecast covers it');
  assert.match(body, /📊 This past week your panels averaged 22\.5 kWh a day, so tomorrow is more than usual/, 'the average is of solar, in words');
  // Without a limit nothing is added.
  store.saveRules([{ ...rule, id: 'sl2', below_kwh: 0 }]);
  sent.length = 0;
  await notifications.runSchedules(at(19, 5));
  assert.strictEqual(sent.length, 1);
  assert.doesNotMatch(sent[0].msg.body, /asked to be told/);
  assert.doesNotMatch(sent[0].msg.shortBody, /You set this alert/);
  store.saveRules([]);
});

test('a forecast limit can be a number of kWh or a share of the 7-day average solar or use', async () => {
  // The four days seeded above: average solar 22.5 kWh, average use 26 kWh. Tomorrow's forecast: 28.9 kWh.
  solar.getSolarForecast = async () => ({ source_label: 'Open-Meteo', daily: [{ date: tomorrow, total_kwh: 28.9, peak_kw: 4.1 }] });
  const base = { kind: 'schedule', enabled: true, name: 'Low solar tomorrow', report: 'forecast', day: 'tomorrow', time: '19:00', days: [], severity: 'warning', channels: [TG.id] };
  let minute = 10;
  const run = async over => {
    store.saveRules([{ ...base, id: 'lim' + minute, ...over }]);
    sent.length = 0;
    await notifications.runSchedules(at(19, minute++));
    return sent.length ? sent[0].msg.body : null;
  };
  assert.strictEqual(await run({ below_mode: 'avg_solar', below_pct: 100 }), null, '128% of the average solar is not below it');
  const b130 = await run({ below_mode: 'avg_solar', below_pct: 130 });
  assert.match(b130, /^You asked to be told when that's under 130% of your panels' daily average this past week \(22\.5 kWh\)\.$/m);
  assert.strictEqual(await run({ below_mode: 'avg_use', below_pct: 100 }), null, 'above the average use');
  assert.match(await run({ below_mode: 'avg_use', below_pct: 120 }), /^You asked to be told when that's under 120% of what your home usually uses \(26 kWh\)\.$/m);
  assert.strictEqual(await run({ below_mode: 'kwh', below_kwh: 20 }), null, 'a number still works');
  assert.match(await run({ below_mode: 'kwh', below_kwh: 30 }), /under 30 kWh\./);
  assert.match(await run({ below_pct: 50, below_kwh: 30 }), /under 30 kWh\./, 'no mode is a number of kWh, as before');
  store.saveRules([]);

  // The decision on its own: a share of an average needs the average.
  const lim = reports.forecastLimit;
  assert.deepStrictEqual(lim({ below_mode: 'avg_use', below_pct: 100 }, { kwh: 10, average_kwh: 20, average_use_kwh: null }), { skip: 'no 7-day average use yet' });
  assert.deepStrictEqual(lim({ below_mode: 'avg_solar' }, { kwh: null, average_kwh: 20 }), { skip: 'no forecast available' });
  assert.deepStrictEqual(lim({ below_mode: 'avg_solar' }, { kwh: 10, average_kwh: 20 }), {
    line: "You asked to be told when that's under your panels' daily average this past week (20 kWh).",
    short: 'You set this alert for days under your usual solar (20 kWh)',
  }, 'no percent given is 100');
  assert.strictEqual(lim({ below_mode: 'avg_use', below_pct: 80 }, { kwh: 10, average_use_kwh: 20 }).short, 'You set this alert for days under 80% of your usual use (20 kWh)');
  assert.deepStrictEqual(lim({ below_kwh: 0 }, { kwh: 99 }), {}, '0 kWh = no limit');
  assert.deepStrictEqual(lim({ below_mode: 'bogus', below_kwh: 5 }, { kwh: 3 }).short, 'You set this alert for days under 5 kWh', 'an unknown mode is a number of kWh');
});

test('the forecast message reads plainly: the full form and the short one for phones', () => {
  const { forecastText, forecastLimit, dayString } = reports;
  // The example from the owner's screenshot: today, 17.5 kWh expected, 1.6 kWh so far, a 30 kWh limit.
  const data = { date: dayString(0), kwh: 17.5, peak_kw: 2.9, peak_at: '12:15', average_kwh: 17.3, average_use_kwh: 26.5, so_far: 1.6, source: 'Solcast' };
  const { body, shortBody } = forecastText(data, forecastLimit({ below_kwh: 30 }, data));
  assert.strictEqual(body, [
    'Your panels are expected to make 17.5 kWh today.',
    "You asked to be told when that's under 30 kWh.",
    '',
    '☀️ Made so far today: 1.6 kWh',
    '🏠 Your home usually uses about 26.5 kWh a day',
    '🔋 So about 9 kWh will need to come from your battery or the grid',
    '📊 This past week your panels averaged 17.3 kWh a day, so today is about normal',
    '',
    'Peak solar output: up to 2.9 kW around 12:15 · Forecast from Solcast',
  ].join('\n'));
  assert.strictEqual(shortBody, [
    'Solar today: about 17.5 kWh (1.6 kWh so far)',
    'Your home uses: about 26.5 kWh a day',
    'About 9 kWh will come from battery or grid',
    'You set this alert for days under 30 kWh',
    'Forecast: Solcast',
  ].join('\n'));
  // Without history, the lines that need it are left out; a low forecast reads "less than usual".
  const bare = forecastText({ date: dayString(1), kwh: 4, peak_kw: 0, average_kwh: null, average_use_kwh: null, so_far: null, source: null });
  assert.strictEqual(bare.body, 'Your panels are expected to make 4 kWh tomorrow.');
  assert.strictEqual(bare.shortBody, 'Solar tomorrow: about 4 kWh');
  assert.match(forecastText({ ...data, kwh: 10 }).body, /so today is less than usual/);
});

test('the peak\'s time is the middle of the forecast period with the most solar, on that day', () => {
  const { peakTime, dayString } = reports;
  const [y, m, d] = dayString(1).split('-').map(Number);
  const at = (h, min, dayOffset = 0) => new Date(y, m - 1, d + dayOffset, h, min).toISOString();
  const periods = [
    { period_end: at(12, 0), period: 'PT30M', pv_estimate: 2.5 },
    { period_end: at(12, 30), period: 'PT30M', pv_estimate: 2.9 },
    { period_end: at(13, 0), period: 'PT30M', pv_estimate: 2.9 },     // a tie: the first one wins
    { period_end: at(12, 30, 1), period: 'PT30M', pv_estimate: 4 },   // the next day: not counted
  ];
  assert.strictEqual(peakTime(periods, dayString(1)), '12:15', 'the period ending 12:30 is 12:00 to 12:30');
  assert.strictEqual(peakTime([{ period_end: at(14, 0), period: 'PT1H', pv_estimate: 1 }], dayString(1)), '13:30', 'an hour-long period');
  assert.strictEqual(peakTime([], dayString(1)), null);
  assert.strictEqual(peakTime(undefined, dayString(1)), null);
});

test('phone channels get the short form, the others the full one', () => {
  const msg = { title: 'Low solar today', body: 'the full form', shortBody: 'the short form', severity: 'warning' };
  const webpush = require('../modules/notifications/channels/webpush');
  const ntfy = require('../modules/notifications/channels/ntfy');
  const discord = require('../modules/notifications/channels/discord');
  assert.strictEqual(JSON.parse(webpush.payloadFor(msg)).body, 'the short form');
  assert.strictEqual(ntfy.buildRequest({ topic: 't' }, msg).body.message, 'the short form');
  assert.strictEqual(discord.buildRequest({ webhook_url: 'https://discord.com/api/webhooks/1/x' }, msg).body.embeds[0].description, 'the full form');
  assert.strictEqual(JSON.parse(webpush.payloadFor({ ...msg, shortBody: undefined })).body, 'the full form', 'a message without a short form is sent whole');
});

test('forecast rule limit settings are validated', () => {
  const rule = over => normalizeRule({ kind: 'schedule', name: 'F', report: 'forecast', day: 'tomorrow', time: '19:00', days: [], channels: [TG.id], ...over });
  let r = rule({ below_mode: 'avg_use', below_pct: 80, below_kwh: 12 });
  assert.strictEqual(r.below_mode, 'avg_use'); assert.strictEqual(r.below_pct, 80); assert.strictEqual(r.below_kwh, 12, 'the number is kept for when it is switched back');
  r = rule({ below_mode: 'nonsense', below_pct: 'x' });
  assert.strictEqual(r.below_mode, 'kwh'); assert.strictEqual(r.below_pct, 100);
  assert.strictEqual(rule({ below_mode: 'avg_solar', below_pct: 5000 }).below_pct, 1000, 'at most 1000');
  assert.strictEqual(rule({ below_mode: 'avg_solar', below_pct: 0 }).below_pct, 100, 'at least 1 (0 falls back to 100)');
  // Other reports carry none of it
  r = normalizeRule({ kind: 'schedule', name: 'S', report: 'day_summary', day: 'today', time: '19:00', days: [], channels: [TG.id], below_mode: 'avg_use', below_pct: 80 });
  assert.strictEqual(r.below_mode, undefined); assert.strictEqual(r.below_kwh, 0);
  // The settings page
  const ui = fs.readFileSync(path.join(__dirname, '..', 'public/js/notifications-settings.js'), 'utf8');
  assert.match(ui, /id="nt-r-below-mode"|'nt-r-below-mode'/); assert.match(ui, /d\.below_mode = val\('nt-r-below-mode'\)/); assert.match(ui, /d\.below_pct = val\('nt-r-below-pct'\)/);
  assert.match(ui, /el\.id === 'nt-r-below-mode'/, 'changing it redraws the field');
});

test('scheduled reports go out during quiet hours', async () => {
  store.saveSettings({ ...store.getSettings(), quiet_hours: { enabled: true, start: '00:00', end: '23:59' } });
  store.saveRules([{ id: 'sum', kind: 'schedule', enabled: true, name: 'Evening summary', report: 'day_summary', day: 'today', time: '00:00', days: [], severity: 'info', channels: [TG.id] }]);
  sent.length = 0;
  await notifications.runSchedules(at(0, 30));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].msg.title, 'Evening summary');
  assert.match(sent[0].msg.body, /^Today's energy\n/);
  store.saveSettings({ ...store.getSettings(), quiet_hours: { enabled: false, start: '22:00', end: '07:00' } });
  store.saveRules([]);
});

test('schedule rule validation', () => {
  const ok = normalizeRule({ kind: 'schedule', name: 'Summary', report: 'day_summary', day: 'bogus', time: '7:05', days: [0, 1, 2, 3, 4, 5, 6], channels: [TG.id] });
  assert.deepStrictEqual({ day: ok.day, time: ok.time, days: ok.days, severity: ok.severity, below: ok.below_kwh }, { day: 'today', time: '07:05', days: [], severity: 'info', below: 0 });
  assert.throws(() => normalizeRule({ kind: 'schedule', name: 'x', report: 'nope', time: '07:00', channels: [TG.id] }), /report/);
  assert.throws(() => normalizeRule({ kind: 'schedule', name: 'x', report: 'status', time: '25:00', channels: [TG.id] }), /time/);
  assert.strictEqual(normalizeRule({ kind: 'schedule', name: 'x', report: 'forecast', time: '19:00', below_kwh: '4.5', channels: [TG.id] }).below_kwh, 4.5);
});

test('forecast.unavailable is in the catalog for rules to match', () => {
  const { listEventTypes } = require('../modules/notifications/events');
  assert.ok(listEventTypes().some(e => e.type === 'forecast.unavailable'));
  const src = fs.readFileSync(path.join(__dirname, '..', 'modules', 'solar.js'), 'utf8');
  assert.match(src, /emitEvent\('forecast\.unavailable'/, 'solar.js raises it on Solcast/Open-Meteo failure');
});

test('webhook channel: JSON body, auth header, URL never in errors', async () => {
  const cfg = { webhook_url: 'https://hooks.example.com/api/webhook/SECRET123', auth_header: 'Bearer tok' };
  assert.strictEqual(webhook.validate(cfg), null);
  assert.ok(webhook.validate({ webhook_url: 'ftp://x' }));
  assert.ok(webhook.validate({ webhook_url: 'https://x', auth_header: 'a\r\nInjected: 1' }));
  const { headers, body } = webhook.buildRequest(cfg, { title: 'T', body: 'B', severity: 'critical', event: 'grid.off', timestamp: 1_800_000_000 });
  assert.strictEqual(headers.Authorization, 'Bearer tok');
  assert.deepStrictEqual({ source: body.source, title: body.title, message: body.message, severity: body.severity, event: body.event }, { source: 'epilykos', title: 'T', message: 'B', severity: 'critical', event: 'grid.off' });
  await assert.rejects(webhook.send(cfg, { title: 'T' }, { fetch: async () => { throw new Error('ECONNREFUSED'); } }), (e) => {
    assert.match(e.message, /Could not reach hooks\.example\.com: ECONNREFUSED/);
    assert.ok(!e.message.includes('SECRET123'));
    return true;
  });
});

test('telegram commands: answers only the configured chat', async () => {
  assert.match((await bot.answer('/help')).body, /\/status/);
  assert.match((await bot.answer('/status@MyEnergyBot')).body, /Solar/);
  assert.strictEqual(await bot.answer('hello'), null);
  assert.match((await bot.answer('/nope')).body, /Try \/help/);
  sent.length = 0;
  const cfg = TG.config;
  assert.strictEqual(await bot.handleUpdate(cfg, { message: { chat: { id: 999, type: 'private' }, text: '/status' } }), false, 'stranger ignored');
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(await bot.handleUpdate(cfg, { message: { chat: { id: 42, type: 'private' }, text: '/today' } }), true);
  assert.strictEqual(sent[0].msg.title, "Today's energy");
  assert.strictEqual(sent[0].msg.silent, false, 'replies make a sound');
});

test('telegram poller starts only for channels with commands on, and stops', async () => {
  const calls = [];
  bot._setFetch(async (url, init) => {
    calls.push(url.replace(/bot[^/]+/, 'bot<token>'));
    if (url.includes('getUpdates')) {
      await new Promise((r, j) => { const t = setTimeout(r, 5000); init.signal.addEventListener('abort', () => { clearTimeout(t); j(new Error('aborted')); }); });
    }
    return { ok: true, json: async () => ({ ok: true, result: [] }) };
  });
  bot.sync();
  assert.strictEqual(bot._pollers.size, 0, 'commands off: no poller');
  store.saveChannels([{ ...TG, config: { ...TG.config, commands: true } }]);
  bot.sync();
  assert.strictEqual(bot._pollers.size, 1);
  await new Promise(r => setTimeout(r, 30));
  assert.ok(calls.some(u => u.endsWith('/setMyCommands')));
  assert.ok(calls.some(u => u.includes('/getUpdates?timeout=50')));
  store.saveChannels([{ ...TG, enabled: false, config: { ...TG.config, commands: true } }]);
  bot.sync();
  assert.strictEqual(bot._pollers.size, 0, 'disabled channel: poller stopped');
});

test('telegram: in a group, commands addressed to another bot are ignored', async () => {
  sent.length = 0;
  const poller = { username: 'EpilykosBot', chats: new Map() };
  const msg = (text) => ({ message: { chat: { id: 42, type: 'group' }, text } });
  assert.strictEqual(await bot.handleUpdate(TG.config, msg('/status@OtherBot'), poller), false);
  assert.strictEqual(await bot.handleUpdate(TG.config, msg('/status@EpilykosBot'), poller), true);
  assert.strictEqual(await bot.handleUpdate(TG.config, { edited_message: { chat: { id: 42 }, text: '/status' } }, poller), false, 'edits are not re-answered');
  assert.strictEqual(sent.length, 1);
});

test('status report shows one signed battery power line', async () => {
  setConfig('role_metrics', JSON.stringify({ battery_charge: 'Battery Power', battery_discharge: 'Battery Power', grid_import: 'Grid Power' }));
  const now = Math.floor(Date.now() / 1000);
  getDb().prepare('INSERT OR REPLACE INTO latest_metrics (metric, value, timestamp, unit) VALUES (?, ?, ?, ?)').run('Battery Power', -650, now, 'W');
  getDb().prepare('INSERT OR REPLACE INTO latest_metrics (metric, value, timestamp, unit) VALUES (?, ?, ?, ?)').run('Grid Power', 0, now, 'W');
  const r = await reports.statusReport();
  assert.match(r.body, /🔋 Battery power: -650 W/);
  assert.ok(!/Charging|Discharging/.test(r.body));
  assert.ok(!/Grid import/.test(r.body), 'zero flows are left out');
});

test('source events use friendly names', () => {
  const { onEvent } = require('../modules/notifications/events');
  let msg = '';
  const off = onEvent(e => { if (e.type === 'source.offline') msg = e.message; });
  for (let i = 0; i < 3; i++) notifications.noteSourceResult('ha', false, new Error('timeout'));
  off();
  assert.match(msg, /^Home Assistant failed 3 polls in a row: timeout/);
});

test('telegram poller records channels for Find chat and answers commands posted there', async () => {
  sent.length = 0;
  const poller = { username: 'EpilykosBot', chats: new Map() };
  const cfg = { ...TG.config, chat_id: '-1001234567890' };
  await bot.handleUpdate(cfg, { my_chat_member: { chat: { id: -1001234567890, type: 'channel', title: 'Epilykos' } } }, poller);
  assert.deepStrictEqual(poller.chats.get('-1001234567890'), { id: '-1001234567890', type: 'channel', name: 'Epilykos' });
  assert.strictEqual(await bot.handleUpdate(cfg, { channel_post: { chat: { id: -1001234567890, type: 'channel', title: 'Epilykos' }, text: '/status' } }, poller), true);
  assert.strictEqual(sent.length, 1);
});
