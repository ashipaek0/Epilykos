'use strict';
const checks = require('./_checks');
// "Your recap is ready" (modules/recap.js tick): sent once, from 10:00 on 1 December, for the year so far (as on VRM), when it
// has figures and the notification is on; never in the rest of the year.
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const REPO = path.join(__dirname, '..');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-recap-notify-')));
process.env.ENC_KEY_FILE = path.join(process.cwd(), 'key');
process.env.LOG_TO_FILE = 'false';
const database = require(path.join(REPO, 'modules/database'));
database.initializeDatabase();
const db = database.getDb();
const R = require(path.join(REPO, 'modules/recap'));
const events = require(path.join(REPO, 'modules/notifications/events'));
const links = require(path.join(REPO, 'modules/notifications/links'));

const ins = db.prepare(`INSERT INTO history_5m (bucket_start, consumption_count, solar_count, battery_charge_count, battery_discharge_count,
  grid_import_count, grid_export_count, battery_soc_count, daily_solar_last, daily_consumption_last) VALUES (?, 0, 0, 0, 0, 0, 0, 0, ?, ?)`);
db.transaction(() => {
  for (let d = new Date(2025, 0, 1); d.getFullYear() === 2025; d.setDate(d.getDate() + 1)) {
    const start = Math.floor(new Date(2025, d.getMonth(), d.getDate()).getTime() / 1000), end = Math.floor(new Date(2025, d.getMonth(), d.getDate() + 1).getTime() / 1000);
    for (let t = start; t < end; t += 900) { const f = (t + 900 - start) / (end - start); ins.run(t, 30 * f, 20 * f); }
  }
})();
database.setConfig('role_metrics', JSON.stringify({ daily_solar: 'pv', daily_consumption: 'load' }));

const sent = [];
events.onEvent(e => { if (e.type === 'recap.ready') sent.push(e); });
const settle = () => new Promise(r => setTimeout(r, 50));
const at = (y, m, d, h, min = 0) => new Date(y, m, d, h, min);
const tick = async t => { R.resetTickForTests(); R.tick(t); await settle(); };

(async () => {
  assert.ok(events.EVENT_TYPES['recap.ready'], 'a Notifications event type');
  assert.equal(links.pathFor('recap.ready'), '/', 'opens the dashboard, where the recap is offered');

  await tick(at(2025, 10, 30, 23));
  await tick(at(2025, 11, 1, 9, 30));
  assert.equal(sent.length, 0, 'not before 10:00 on 1 December');
  await tick(at(2025, 11, 1, 10, 5));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Your 2025 recap is ready');
  assert.match(sent[0].message, /produced 10\.0 MWh in 2025/, 'the year so far: 334 days of 30 kWh');
  await tick(at(2025, 11, 2, 11)); await tick(at(2025, 11, 20, 11));
  assert.equal(sent.length, 1, 'once a year');
  assert.equal(database.getConfig('recap_notified'), '2025');
  await tick(at(2026, 0, 5, 11)); await tick(at(2026, 5, 1, 11));
  assert.equal(sent.length, 1, 'never outside December');
  // Throttled: a second call within 10 minutes does nothing.
  database.setConfig('recap_notified', '');
  R.resetTickForTests(); R.tick(at(2025, 11, 3, 12)); R.tick(at(2025, 11, 3, 12, 5)); await settle();
  assert.equal(sent.length, 2, 'the missed one is sent later in December, once');
  // Switched off.
  database.setConfig('recap_notified', '');
  R.saveSettings({ notify: false });
  await tick(at(2025, 11, 4, 12));
  assert.equal(sent.length, 2, 'off: not sent');
  assert.equal(database.getConfig('recap_notified'), '', 'and not marked as sent');
  // The recap itself turned off: no notification either, even with notify on.
  R.saveSettings({ notify: true, enabled: false });
  await tick(at(2025, 11, 5, 12));
  assert.equal(sent.length, 2, 'recap off: not sent');
  assert.equal(database.getConfig('recap_notified'), '', 'and not marked as sent');
  console.log('ok - "your recap is ready" goes once, from 10:00 on 1 December');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
