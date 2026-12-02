'use strict';
const checks = require('./_checks');
// How the annual recap's year compares (modules/recap.js): with what PVGIS expects for the same panels at the same place,
// asked once and kept until the panels or the place change, counted over the days that were recorded; without PVGIS,
// with the year before. PVGIS is not reached: a stand-in answers.
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const REPO = path.join(__dirname, '..');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-recap-pvgis-')));
process.env.ENC_KEY_FILE = path.join(process.cwd(), 'key');
process.env.LOG_TO_FILE = 'false';
const database = require(path.join(REPO, 'modules/database'));
database.initializeDatabase();
const db = database.getDb();
const R = require(path.join(REPO, 'modules/recap'));

// 20 kWh of solar a day through 2024 and, in 2025, from 1 March (January and February not recorded).
const ins = db.prepare(`INSERT INTO history_5m (bucket_start, consumption_count, solar_count, battery_charge_count, battery_discharge_count,
  grid_import_count, grid_export_count, battery_soc_count, daily_solar_last) VALUES (?, 0, 0, 0, 0, 0, 0, 0, ?)`);
const fill = (from, to) => db.transaction(() => {
  for (let d = new Date(from); d < to; d.setDate(d.getDate() + 1)) {
    const start = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000), end = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() / 1000);
    for (let t = start; t < end; t += 900) ins.run(t, 20 * (t + 900 - start) / (end - start));
  }
})();
fill(new Date(2024, 0, 1), new Date(2025, 0, 1));
fill(new Date(2025, 2, 1), new Date(2026, 0, 1));
const roles = new Set(['daily_solar']);
const NOW = new Date(2026, 11, 2);

const asked = [];
const answer = kwp => ({ outputs: { monthly: { fixed: Array.from({ length: 12 }, (_, m) => ({ month: m + 1, E_m: kwp * 100 * (m < 6 ? 1 : 2) })) } } });
R.setFetchForTests(async url => { asked.push(url); const q = new URL(url).searchParams; return answer(Number(q.get('peakpower'))); });

(async () => {
  // Not set up: no place, no question.
  assert.equal(await R.pvgisExpectation(R.cleanSettings({})), null);
  assert.equal(asked.length, 0);

  database.setConfig('solar_latitude', '6.5244'); database.setConfig('solar_longitude', '3.3792');
  database.setConfig('solar_arrays', JSON.stringify([{ name: 'East', kwp: 4, tilt: 15, azimuth: 90 }, { name: 'West', kwp: 6, tilt: 15, azimuth: 270 }]));
  database.setConfig('solar_loss_factor', '0.86');
  const e = await R.pvgisExpectation(R.cleanSettings({}));
  assert.equal(asked.length, 2, 'one question per array');
  const q = new URL(asked[0]).searchParams;
  assert.deepEqual([q.get('lat'), q.get('lon'), q.get('peakpower'), q.get('angle'), q.get('aspect'), q.get('loss'), q.get('outputformat')], ['6.5244', '3.3792', '4', '15', '-90', '14', 'json']);
  assert.equal(new URL(asked[1]).searchParams.get('aspect'), '90', 'west');
  assert.equal(e.kwp, 10);
  assert.deepEqual(e.monthly, Array.from({ length: 12 }, (_, m) => (m < 6 ? 1000 : 2000)), 'the arrays added up');
  await R.pvgisExpectation(R.cleanSettings({}));
  assert.equal(asked.length, 2, 'kept: not asked again');
  await R.pvgisExpectation(R.cleanSettings({ pvKwp: 8 }));
  assert.equal(asked.length, 3, 'asked again when the panels change');
  assert.equal(new URL(asked[2]).searchParams.get('peakpower'), '8');
  assert.equal(await R.pvgisExpectation(R.cleanSettings({ pvgis: false })), null, 'off');
  console.log('ok - PVGIS is asked once per set of panels and place, and kept');

  // The year against it: only March to December recorded, so only they are expected.
  let r = (await R.getRecap(2025, { db, now: NOW, roles, settings: R.cleanSettings({}), fresh: true })).recap;
  const produced = 20 * 306;
  const expected = 4 * 1000 + 6 * 2000;
  assert.equal(r.comparison.kind, 'pvgis');
  assert.equal(r.comparison.expectedKwh, expected);
  assert.equal(r.comparison.pctOfExpected, Math.round(produced / expected * 100));
  assert.equal(r.comparison.specificYield, Math.round(produced / 10));
  assert.equal(r.comparison.monthlyExpected[0], null, 'January: not recorded, not expected');
  assert.equal(r.comparison.wholeYear, false);
  console.log('ok - the year against what PVGIS expects, over the recorded days');

  // PVGIS unreachable: 2024 has no year before it; 2025 is too short to set against 2024.
  database.setConfig('recap_pvgis', '');
  R.setFetchForTests(async () => { throw new Error('offline'); });
  r = (await R.getRecap(2025, { db, now: NOW, roles, settings: R.cleanSettings({}), fresh: true })).recap;
  assert.equal(r.comparison.kind, 'lastYear', '306 days is enough');
  assert.equal(r.comparison.lastYearKwh, 20 * 366);
  assert.equal(r.comparison.pctOfLastYear, Math.round(produced / (20 * 366) * 100));
  r = (await R.getRecap(2024, { db, now: NOW, roles, settings: R.cleanSettings({}), fresh: true })).recap;
  assert.equal(r.comparison.available, false, 'no year before 2024');
  assert.equal(R.comparison({ days: [], solar: { available: true, totalKwh: 5 }, expectation: null, previous: () => [] }).available, false);
  console.log('ok - without PVGIS, against the year before');
  R.setFetchForTests(null);
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
