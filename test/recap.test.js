'use strict';
process.env.TZ = 'Europe/London';   // a zone with summer time: the year has a 23-hour and a 25-hour day
const checks = require('./_checks');
// The annual recap's figures (modules/recap.js): a year of 5-minute history, starting part-way through 15 March, read
// through the daily counters and, for a site with only power roles, from the power readings. The partial first day and
// the partial first month are left out of the highs and lows and of the busiest / quietest / best / lowest month.
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const REPO = path.join(__dirname, '..');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-recap-')));
process.env.ENC_KEY_FILE = path.join(process.cwd(), 'key');
const database = require(path.join(REPO, 'modules/database'));
database.initializeDatabase();
const db = database.getDb();
const R = require(path.join(REPO, 'modules/recap'));

const YEAR = 2025;
const NOW = new Date(2026, 11, 2, 12);
const SOLAR = [0, 0, 30, 30, 40, 50, 55, 50, 40, 30, 25, 20];   // kWh a day, by month
const solarOf = day => (day === '2025-06-21' ? 60 : SOLAR[Number(day.slice(5, 7)) - 1]);
const useOf = day => ({ '2025-03-15': 2, '2025-08-10': 50, '2025-11-05': 5 }[day] ?? 25);
const IMPORT = 10;

// Every 5 minutes from 15 March 10:00 to the end of the year: the daily counters rise through the day to the day's
// total; the solar power is 1000 W from 06:00 to 18:00 and the load 500 W all day (for the power-only site).
const ins = db.prepare(`INSERT INTO history_5m (bucket_start, consumption_avg, consumption_count, solar_avg, solar_count,
  battery_charge_count, battery_discharge_count, grid_import_count, grid_export_count, battery_soc_count,
  daily_consumption_last, daily_solar_last, daily_grid_import_last) VALUES (?, 500, 1, ?, 1, 0, 0, 0, 0, 0, ?, ?, ?)`);
const days = [];
db.transaction(() => {
  for (let d = new Date(YEAR, 2, 15); d.getFullYear() === YEAR; d.setDate(d.getDate() + 1)) {
    const start = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000);
    const end = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() / 1000);
    const day = R.yearDays(YEAR).find(x => x === `${YEAR}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    days.push(day);
    const from = day === '2025-03-15' ? start + 10 * 3600 : start;
    for (let t = from; t < end; t += 300) {
      const f = (t + 300 - start) / (end - start);
      const hour = new Date(t * 1000).getHours();
      ins.run(t, hour >= 6 && hour < 18 ? 1000 : 0, round3(useOf(day) * f), round3(solarOf(day) * f), round3(IMPORT * f));
    }
  }
})();
function round3(v) { return Math.round(v * 1000) / 1000; }
const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} is not ${b}`);
const sum = (fn, list = days) => list.reduce((s, d) => s + fn(d), 0);

// ── The daily counters ──
const counters = new Set(['daily_solar', 'daily_consumption', 'daily_grid_import', 'solar', 'consumption']);
const t0 = Date.now();
const r = R.computeRecap(YEAR, { db, now: NOW, roles: counters, settings: R.cleanSettings({}) });
const took = Date.now() - t0;

assert.equal(r.period.firstDataDay, '2025-03-15');
assert.equal(r.period.lastDataDay, '2025-12-31');
assert.equal(r.period.daysWithData, days.length);
assert.equal(r.period.daysInYear, 365);
assert.equal(r.period.complete, true, 'the year is over');
assert.equal(r.period.partial, true, 'it started in March');

close(r.energy.producedKwh, sum(solarOf), 0.5, 'produced');
close(r.energy.consumedKwh, sum(useOf), 0.5, 'used');
close(r.energy.netKwh, sum(solarOf) - sum(useOf), 1, 'the balance');
close(r.energy.gridImportKwh, IMPORT * days.length, 0.5, 'from the grid');
assert.equal(r.energy.gridExportKwh, null, 'no export role: no figure, rather than 0');
assert.equal(r.energy.available, true);
console.log('ok - the year\'s totals from the daily counters, across both clock changes');

assert.equal(r.consumption.monthly[0], null, 'January: no data, not 0');
assert.equal(r.consumption.busiestMonth.name, 'August');
assert.equal(r.consumption.quietestMonth.name, 'November', 'March (half a month) is not the quietest');
assert.equal(r.highs.maxDay.day, '2025-08-10'); close(r.highs.maxDay.kwh, 50, 0.1, 'busiest day');
assert.equal(r.highs.minDay.day, '2025-11-05', 'the partial first day (2 kWh) is not the quietest day');
console.log('ok - the busiest and quietest month and day, partial ones left out');

close(r.solar.monthly[6], 55 * 31, 0.5, 'July');
close(r.solar.monthly[5], 50 * 29 + 60, 0.5, 'June');
assert.equal(r.solar.bestMonth.name, 'July');
assert.equal(r.solar.lowestMonth.name, 'December', 'not March, which only had half its days');
assert.deepEqual(r.solar.top3.names, ['July', 'August', 'June']);
assert.equal(r.solar.top3.sharePct, Math.round((55 * 31 + 50 * 31 + 50 * 29 + 60) / sum(solarOf) * 100));
assert.equal(r.peakSolarDay.day, '2025-06-21'); close(r.peakSolarDay.kwh, 60, 0.1, 'best solar day');
close(r.peakSolarDay.avgDayKwh, sum(solarOf) / days.length, 0.1, 'its average day');
assert.ok(r.peakSolarDay.dailyKwh.length >= days.length - 1 && r.peakSolarDay.dailyKwh.includes(60), 'every whole day, for the comparison chart');
assert.deepEqual(r.peakSolarDay.perspective, { evKm: Math.round(60 / 0.18), homeDays: Math.round(60 / 8), phoneCharges: 4000 });
console.log('ok - the solar year, its best month, its top three and its best day');

const avoided = Math.round(r.energy.producedKwh * 450 / 1000);
assert.equal(r.impact.co2AvoidedKg, avoided);
assert.equal(r.impact.trees, Math.round(avoided / 20));
assert.equal(r.impact.coveredPct, 100, 'more produced than used');
const green = R.summarise({ year: YEAR, ...R.readYear(db, YEAR, counters), settings: R.cleanSettings({ co2GPerKwh: 250 }), now: NOW });
assert.equal(green.impact.co2AvoidedKg, Math.round(r.energy.producedKwh * 250 / 1000), 'the CO2 factor follows the setting');
console.log('ok - the CO2 avoided and the trees');

// ── A site with only the power roles ──
const power = R.computeRecap(YEAR, { db, now: NOW, roles: new Set(['solar', 'consumption']), settings: R.cleanSettings({}) });
close(power.energy.producedKwh, 12 * (days.length - 1) + 8, 2, 'solar from 1 kW for 12 hours a day (8 hours on the first day)');
close(power.energy.consumedKwh, 0.5 * 24 * (days.length - 1) + 0.5 * 14, 2, 'use from 500 W all day');
assert.equal(power.highs.available, true);
console.log('ok - from the power readings where no daily counter is mapped');

// ── Nothing mapped, or no data ──
assert.equal(R.computeRecap(YEAR, { db, now: NOW, roles: new Set(), settings: R.cleanSettings({}) }).energy.available, false);
const empty = R.computeRecap(2024, { db, now: NOW, roles: counters, settings: R.cleanSettings({}) });
assert.equal(empty.energy.available, false); assert.equal(empty.solar.available, false); assert.equal(empty.highs.available, false);
assert.equal(empty.period.daysWithData, 0);
assert.deepEqual(R.availableYears(db, NOW), [2025], 'only finished years with history');
assert.deepEqual(R.availableYears(db, new Date(2025, 10, 30)), [], 'not the year still running before December');
assert.deepEqual(R.availableYears(db, new Date(2025, 11, 1)), [2025], 'from 1 December, as on VRM');
console.log('ok - no figures without a role or without data; a year is offered from 1 December');

// ── The year still running: from 1 December, to the day before ──
const dec10 = new Date(2025, 11, 10, 15);
const running = R.computeRecap(YEAR, { db, now: dec10, roles: counters, settings: R.cleanSettings({}) });
assert.equal(running.period.lastDataDay, '2025-12-09', 'today is not over: up to yesterday');
assert.equal(running.period.complete, false);
close(running.energy.producedKwh, sum(solarOf, days.filter(d => d < '2025-12-10')), 0.5, 'produced so far');
assert.equal(running.solar.lowestMonth.name, 'November', 'December (a third of it) is not ranked');
console.log('ok - the year still running counts to the day before');

// ── Settings ──
assert.deepEqual(R.cleanSettings({ co2GPerKwh: '300', kgCo2PerTree: -1, public: true, evKwhPerKm: 'x' }),
  { ...R.DEFAULTS, co2GPerKwh: 300, public: true });
assert.equal(R.saveSettings({ co2GPerKwh: 500 }).co2GPerKwh, 500);
assert.equal(R.loadSettings().co2GPerKwh, 500);
assert.equal(R.saveSettings({ public: true }).co2GPerKwh, 500, 'a partial save keeps the rest');
assert.equal(R.dayParts('2025-03-30'), 92); assert.equal(R.dayParts('2025-10-26'), 100); assert.equal(R.dayParts('2025-06-01'), 96);
console.log(`ok - recap settings (a year read in ${took} ms)`);
checks.done();
