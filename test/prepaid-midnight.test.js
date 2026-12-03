'use strict';
const checks = require('./_checks');
// The prepaid meter across midnight (modules/prepaidMeter.js): a daily counter that still shows yesterday's total after
// midnight, or a reading that stopped updating, used to be counted a second time on the new day, in "used today" and off
// the balance. Now only what the counter rises by counts, a reset counts what it shows, a glitch counts for nothing, "used
// today" starts again at 0 each day, and a meter counted from the grid power gets a daily average (and so the days left).
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const REPO = path.join(__dirname, '..');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-prepaid-midnight-')));
process.env.ENC_KEY_FILE = path.join(process.cwd(), 'key');
const database = require(path.join(REPO, 'modules/database'));
database.initializeDatabase();
const P = require(path.join(REPO, 'modules/prepaidMeter'));

const at = (d, h, m = 0) => Math.floor(new Date(2026, 10, d, h, m, 0).getTime() / 1000);   // November 2026, local time
const put = (name, v, t) => { database.queueMetricValue(name, v, t, name === 'grid_import' ? 'W' : 'kWh'); database.flushMetrics(); };
const view = t => P.view({ authed: true, now: t });
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.011, `${msg}: ${a} is not ${b}`);

// ── The counter rule on its own ──
const last = { counter: 15.2, day: '2026-11-30' };
close(P.counterDelta(last, 15.3, '2026-12-01', 1000), 0.1, 'not reset yet after midnight: only the rise');
assert.equal(P.counterDelta(last, 15.2, '2026-12-01', 1000), 0, 'a reading that stopped updating adds nothing on the new day');
close(P.counterDelta({ counter: 15.3, day: 'x' }, 0.2, 'x', 1000), 0.2, 'a reset counts what the counter shows');
assert.equal(P.counterDelta({ counter: 15.2, day: 'a' }, 5, 'b', 1000), 5, 'after hours offline, a reset counter still counts');
close(P.counterDelta({ counter: 2, day: 'a' }, 3.5, 'a', 1000), 1.5, 'an ordinary rise');
close(P.counterDelta({ counter: 2, day: 'a' }, 4.5, 'a', 1000), 2.5, 'a big step (a source that reports seldom) still counts');
// A glitch: 3.0, then 0 for a moment, then 0.1, then back to 3.0 and on to 3.2: only the 0.2 beyond 3.0 is new.
let st = { counter: 3, day: 'a', ts: 1000 }, total = 0;
for (const [v, t] of [[0, 1030], [0.1, 1060], [3.0, 1090], [3.2, 1120]]) { const r = P.stepCounter(st, v, 'a', t); total += r.kwh; st = r.last; }
close(total, 0.2, 'a glitch: the day is not counted again on the way back');
// A real reset (midnight) keeps counting: 15.2 → 0 → 0.5 → 1.0 over 10 minutes.
st = { counter: 15.2, day: 'a', ts: 1000 }; total = 0;
for (const [v, t] of [[0, 1030], [0.5, 1300], [1.0, 1600]]) { const r = P.stepCounter(st, v, 'b', t); total += r.kwh; st = r.last; }
close(total, 1.0, 'a real reset: everything it shows after counts');

// ── A whole night through the tick ──
P.saveSettings({ enabled: true });
put('daily_grid_import', 14.9, at(29, 23, 50)); P.tick(at(29, 23, 50));
P.addCorrection(100, false, at(29, 23, 50));
put('daily_grid_import', 15.2, at(29, 23, 59)); P.tick(at(29, 23, 59));
close(view(at(29, 23, 59)).balance, 99.7, 'the evening: 0.3 kWh used');
close(view(at(29, 23, 59)).usedToday, 0.3, 'and counted for that day');

// After midnight the inverter still shows yesterday's 15.2, then a little more, then resets.
put('daily_grid_import', 15.2, at(30, 0, 1)); P.tick(at(30, 0, 1));
assert.equal(view(at(30, 0, 1)).usedToday, 0, '"used today" starts again at 0: yesterday\'s total is not counted again');
close(view(at(30, 0, 1)).balance, 99.7, 'and nothing comes off the balance');
put('daily_grid_import', 15.3, at(30, 0, 5)); P.tick(at(30, 0, 5));
close(view(at(30, 0, 5)).usedToday, 0.1, 'the counter still counting up after midnight: what it rose by is today\'s');
put('daily_grid_import', 0.0, at(30, 0, 20)); P.tick(at(30, 0, 20));
put('daily_grid_import', 0.4, at(30, 0, 30)); P.tick(at(30, 0, 30));
close(view(at(30, 0, 30)).usedToday, 0.5, 'then it resets, and what it shows after is new');
close(view(at(30, 0, 30)).balance, 99.2, 'the balance follows: 0.3 + 0.1 + 0.4 used in all');

// A glitch: the counter reads 0 for a poll, then the day's figure again.
put('daily_grid_import', 3.0, at(30, 9, 0)); P.tick(at(30, 9, 0));
const before = view(at(30, 9, 0)).balance;
put('daily_grid_import', 0, at(30, 9, 1)); P.tick(at(30, 9, 1));
put('daily_grid_import', 3.0, at(30, 9, 2)); P.tick(at(30, 9, 2));
close(view(at(30, 9, 2)).balance, before, 'the jump back after a glitch is not taken off the balance');
put('daily_grid_import', 3.1, at(30, 9, 3)); P.tick(at(30, 9, 3));
close(view(at(30, 9, 3)).balance, before - 0.1, 'and counting carries on from it');

// A day with no grid use at all: "used today" shows 0 even though nothing was counted that day.
assert.equal(P.view({ authed: true, now: at(30, 9, 2) + 86400 }).usedToday, 0, 'the next day, before any use: 0');

// ── A meter counted from the grid power gets an average, and so the days left ──
const db = database.getDb();
db.prepare("DELETE FROM latest_metrics WHERE metric = 'daily_grid_import'").run();
db.prepare("DELETE FROM metrics WHERE metric = 'daily_grid_import'").run();
// 1 kW from the grid for 2 hours a day, on each of the 8 days before today. Recent days: raw readings older than 30
// days are read from the 5-minute summaries, which this test does not write.
const ins = db.prepare('INSERT OR IGNORE INTO metrics (timestamp, metric, value) VALUES (?, ?, ?)');
const today = new Date();
const ago = (back, h) => Math.floor(new Date(today.getFullYear(), today.getMonth(), today.getDate() - back, h).getTime() / 1000);
for (let back = 8; back >= 1; back--) for (let t = ago(back, 10); t <= ago(back, 12); t += 60) ins.run(t, 'grid_import', 1000);
put('grid_import', 0, ago(0, 12));
const v = P.view({ authed: true, now: ago(0, 12) });
assert.equal(v.source, 'power');
close(v.avgDaily, 2, 'a daily average from the power readings: 2 kWh a day');
assert.ok(v.daysLeft > 0, 'so the days left show: ' + v.daysLeft);

console.log('ok - prepaid meter across midnight');
checks.done();
