'use strict';
const checks = require('./_checks');
// The annual recap's battery, EV charging and lifetime sections (modules/recap.js): cycles from the energy discharged and
// the usable capacity, each month's average charge level, charging sessions from the charger's power (a short pause is
// one session), the year's charging from a daily or a lifetime counter, and the lifetime milestones with a baseline
// produced before Epilykos and the next milestone's expected date.
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const REPO = path.join(__dirname, '..');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-recap-bev-')));
process.env.ENC_KEY_FILE = path.join(process.cwd(), 'key');
const database = require(path.join(REPO, 'modules/database'));
database.initializeDatabase();
const db = database.getDb();
const R = require(path.join(REPO, 'modules/recap'));

const YEAR = 2025;
const NOW = new Date(2026, 11, 2, 12);
const at = (m, d, h = 0, min = 0) => Math.floor(new Date(YEAR, m, d, h, min).getTime() / 1000);
const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} is not ${b}`);

// A whole year: 10 kWh discharged a day (12 in March), 20 kWh of solar a day, a charge level of 40 + month %, and a
// zero now and then (the poller's "no reading").
const hist = db.prepare(`INSERT INTO history_5m (bucket_start, consumption_count, solar_count, battery_charge_count, battery_discharge_count,
  grid_import_count, grid_export_count, battery_soc_avg, battery_soc_count, daily_battery_discharge_last, daily_solar_last)
  VALUES (?, 0, 0, 0, 0, 0, 0, ?, ?, ?, ?)`);
const ev = db.prepare('INSERT INTO metrics_5m (bucket_start, metric, value_avg, value_min, value_max, value_count) VALUES (?, ?, ?, ?, ?, 1)');
let days = 0;
db.transaction(() => {
  for (let d = new Date(YEAR, 0, 1); d.getFullYear() === YEAR; d.setDate(d.getDate() + 1)) {
    days++;
    const start = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000);
    const end = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() / 1000);
    const dis = d.getMonth() === 2 ? 12 : 10;
    for (let t = start, i = 0; t < end; t += 300, i++) {
      const f = (t + 300 - start) / (end - start);
      hist.run(t, i % 50 === 0 ? 0 : 40 + d.getMonth(), 1, Math.round(dis * f * 1000) / 1000, Math.round(20 * f * 1000) / 1000);
    }
  }
  // The car: 7 kW for 2 hours every Saturday at 10:00; on 5 July with a 10-minute pause (one session); on 12 July twice,
  // three hours apart (two sessions). Its own daily counter follows.
  for (let d = new Date(YEAR, 0, 1); d.getFullYear() === YEAR; d.setDate(d.getDate() + 1)) {
    if (d.getDay() !== 6) continue;
    const m = d.getMonth(), day = d.getDate();
    const runs = (m === 6 && day === 12) ? [[10, 0], [15, 0]] : [[10, 0]];
    let counter = 0;
    for (const [h, min] of runs) {
      for (let i = 0; i < 24; i++) {
        if (m === 6 && day === 5 && (i === 10 || i === 11)) { ev.run(at(m, day, h, min) + i * 300, 'ev_w', 0, 0, 0); continue; }
        ev.run(at(m, day, h, min) + i * 300, 'ev_w', 7000, 7000, 7000);
        counter += 7 * 300 / 3600;
        ev.run(at(m, day, h, min) + i * 300, 'ev_kwh', counter, counter, counter);
      }
      ev.run(at(m, day, h, min) + 24 * 300, 'ev_w', 0, 0, 0);
    }
  }
})();
const saturdays = [...Array(days)].filter((_, i) => new Date(YEAR, 0, 1 + i).getDay() === 6).length;
const roles = new Set(['daily_battery_discharge', 'battery_soc', 'daily_solar']);
const base = { co2GPerKwh: 450 };

// ── The battery ──
let r = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings({ ...base, batteryUsableKwh: 10 }) });
const discharged = 10 * (days - 31) + 12 * 31;
close(r.battery.dischargedKwh, discharged, 0.5, 'discharged');
assert.equal(r.battery.cycles, Math.round(discharged / 10), 'cycles = energy discharged ÷ usable capacity');
close(r.battery.cyclesPerWeek, discharged / 10 / (days / 7), 0.11, 'a week');
assert.equal(r.battery.mostCyclesMonth.name, 'March');
assert.equal(r.battery.mostCyclesMonth.cycles, Math.round(12 * 31 / 10));
assert.deepEqual(r.battery.monthlySocAvg, Array.from({ length: 12 }, (_, m) => 40 + m), 'the zeros are not levels');
assert.deepEqual(r.battery.fullestMonth, { month: 12, name: 'December', socPct: 51 });
database.setConfig('battery_capacity_kwh', '20');
r = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings(base) });
assert.equal(r.battery.capacityKwh, 20, 'the Prices and savings capacity when no usable capacity is set');
assert.equal(r.battery.cycles, Math.round(discharged / 20));
database.setConfig('battery_capacity_kwh', '');
r = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings(base) });
assert.equal(r.battery.available, true); assert.equal(r.battery.cycles, null, 'no capacity: no cycles');
assert.ok(r.battery.monthlySocAvg, 'but the charge levels still show');
assert.equal(R.computeRecap(YEAR, { db, now: NOW, roles: new Set(['daily_solar']), settings: R.cleanSettings(base) }).battery.available, false);
console.log('ok - the battery\'s cycles, its busiest month and its charge level by month');

// ── EV charging ──
assert.equal(r.ev.available, false, 'no charger set up');
r = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings({ ...base, evPowerMetric: 'ev_w' }) });
assert.equal(r.ev.sessions, saturdays + 1, 'a 10-minute pause is one session, three hours apart is two');
const evKwh = 14 * saturdays + 14 - 7 * 600 / 3600;
close(r.ev.kwh, evKwh, 0.2, 'energy from the power');
assert.equal(r.ev.km, Math.round(r.ev.kwh / 0.18));
assert.equal(r.ev.worldPct, Math.round(r.ev.km / 40075 * 100));
close(r.ev.xmasTreeYears, r.ev.kwh * 1000 / (25 * 8760), 0.1, 'Christmas-tree years');
r = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings({ ...base, evPowerMetric: 'ev_w', evEnergyMetric: 'ev_kwh' }) });
close(r.ev.kwh, evKwh, 0.2, 'the energy counter (starting again each day) counts the same');
assert.equal(r.ev.sessions, saturdays + 1);
const lifetime = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings({ ...base, evEnergyMetric: 'ev_kwh', evEnergyKind: 'lifetime' }) });
assert.equal(lifetime.ev.sessions, null, 'no sessions without the power');
assert.equal(R.evSessions([{ timestamp: 0, value: 7 }, { timestamp: 300, value: 7 }], 1000, 1000).length, 1, 'a charger in kW');
console.log('ok - charging sessions and energy from the charger\'s power or its counter');

// ── Lifetime ──
r = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings({ ...base, installDate: '2023-02-10', lifetimeBaselineKwh: 12000 }) });
const solarYear = 20 * days;
close(r.lifetime.totalKwh, 12000 + solarYear, 1, 'baseline + recorded');
assert.equal(r.lifetime.since, '2023-02');
assert.equal(r.lifetime.installDateConfirmed, true);
const ms = r.lifetime.milestones.map(m => m.kwh);
assert.deepEqual(ms, [1000, 2500, 5000, 10000], 'every milestone passed');
assert.ok(r.lifetime.milestones.every(m => m.estimated), 'inside the baseline: estimated dates');
assert.equal(r.lifetime.next.kwh, 25000);
close(r.lifetime.next.expected.localeCompare('2026-01') >= 0 ? 1 : 0, 1, 0, 'expected after the year');
// Without a baseline the milestones come from the recorded days, each in its month.
r = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings(base) });
assert.deepEqual(r.lifetime.milestones.map(m => [m.kwh, m.date, m.thisYear]),
  [[1000, '2025-02', true], [2500, '2025-05', true], [5000, '2025-09', true]], JSON.stringify(r.lifetime.milestones));
// The expected date: (10000 - 7300) / 20 kWh a day = 135 days into 2026 → May.
assert.deepEqual(r.lifetime.next, { kwh: 10000, expected: '2026-05' });
// The inverter's own lifetime counter instead.
const lt = db.prepare('INSERT INTO metrics_5m (bucket_start, metric, value_avg, value_min, value_max, value_count) VALUES (?, ?, ?, ?, ?, 1)');
db.transaction(() => { for (let i = 0; i < days; i++) { const v = 30000 + 20 * i; lt.run(at(0, 1 + i, 12), 'pv_total', v, v, v); } })();
r = R.computeRecap(YEAR, { db, now: NOW, roles, settings: R.cleanSettings({ ...base, lifetimeMetric: 'pv_total' }) });
close(r.lifetime.totalKwh, 30000 + 20 * (days - 1), 1, 'the counter\'s last reading of the year');
assert.deepEqual(r.lifetime.next.kwh, 50000);
console.log('ok - lifetime production, its milestones and the next one\'s expected date');

// ── Settings ──
const s = R.cleanSettings({ evPowerMetric: '  ev_w ', evPowerUnit: 'kW', evEnergyKind: 'x', installDate: '2023-13-45', lifetimeBaselineKwh: -5 });
assert.equal(s.evPowerMetric, 'ev_w'); assert.equal(s.evPowerUnit, 'kW'); assert.equal(s.evEnergyKind, 'daily');
assert.equal(s.installDate, null); assert.equal(s.lifetimeBaselineKwh, 0);
console.log('ok - the new settings are checked');
checks.done();
