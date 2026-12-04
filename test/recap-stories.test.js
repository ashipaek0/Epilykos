'use strict';
const checks = require('./_checks');
// The annual recap's stories (public/js/recap/stories.js): which stories show for what a recap has, the overview tiles,
// the solar clock, the "how your best day compares" histogram, the banner's year and the address. The module has no
// imports, so it is loaded as it is.
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../public/js/recap/stories.js'), 'utf8');
assert.ok(!/^\s*import\s/m.test(src), 'stories.js stays free of imports');

(async () => {
  const S = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
  const full = {
    year: 2025, period: { daysWithData: 365 },
    energy: { available: true, producedKwh: 42900, consumedKwh: 29300, netKwh: 13600, selfSufficiencyPct: 80 },
    consumption: { available: true, totalKwh: 29300, monthly: Array(12).fill(2400), busiestMonth: { month: 3, name: 'March' }, quietestMonth: { month: 1, name: 'January' } },
    highs: { available: true, maxDay: { day: '2025-05-22', kwh: 156 }, minDay: { day: '2025-01-02', kwh: 40 } },
    solar: { available: true, totalKwh: 42900, monthly: [2000, 2500, 4729, 4500, 4400, 4000, 4100, 3900, 3500, 3000, 2500, 1900] },
    peakSolarDay: { available: true, day: '2025-03-22', kwh: 194, avgDayKwh: 128, yearKwh: 42900, dailyKwh: [100, 120, 130, 194, 90], perspective: { evKm: 1080, homeDays: 24, phoneCharges: 12900 } },
    impact: { available: true, co2AvoidedKg: 21500, footprintKg: 14700, coveredPct: 100, trees: 1073, co2GPerKwh: 500 },
    battery: { available: true, cycles: 228, cyclesPerWeek: 4.4, monthlySocAvg: Array(12).fill(70) },
    ev: { available: true, sessions: 442, kwh: 2392, km: 13300, worldPct: 33, xmasTreeYears: 10.9 },
    lifetime: { available: true, totalKwh: 88700, milestones: [{ kwh: 50000, date: '2025-02', thisYear: true }], next: { kwh: 100000, expected: '2026-04' } },
  };
  const ids = s => S.buildStories(s).map(x => x.id);
  assert.deepEqual(ids(full), ['intro', 'flow', 'use', 'highs', 'solar', 'best', 'perspective', 'impact', 'battery', 'ev', 'lifetime', 'thanks', 'overview']);
  const bare = { year: 2025, period: {}, energy: { available: true, producedKwh: 1, consumedKwh: 1 }, consumption: { available: false }, highs: { available: false },
    solar: { available: false }, peakSolarDay: { available: false }, impact: { available: false }, battery: { available: false }, ev: { available: false, reason: 'not set up' }, lifetime: { available: false } };
  assert.deepEqual(ids(bare), ['intro', 'flow', 'thanks', 'overview'], 'a story without data is left out');
  assert.equal(S.buildStories(null).length, 0);
  const st = S.buildStories(full);
  assert.equal(st.find(s => s.id === 'solar').duration, 8000, 'a chart gets longer');
  assert.equal(st.find(s => s.id === 'overview').duration, 0, 'the overview waits');
  console.log('ok - the stories that show follow what the recap has');

  const tiles = S.overviewTiles(full);
  assert.deepEqual(tiles.map(t => t.id), ['produced', 'best', 'co2', 'ev', 'milestone', 'battery']);
  assert.deepEqual([tiles[0].value, tiles[0].unit, tiles[0].sub], ['42.9', 'MWh', 'vs. 29.3 MWh used']);
  assert.deepEqual([tiles[2].value, tiles[2].unit, tiles[2].sub], ['21.5', 't', "about 1,073 trees' worth"]);
  assert.equal(tiles[4].sub, 'reached in February');
  const withCompare = S.overviewTiles({ ...full, comparison: { available: true, kind: 'pvgis', pctOfExpected: 104 } });
  assert.equal(withCompare[1].id, 'compare'); assert.equal(withCompare[1].value, '104');
  const lastYear = S.overviewTiles({ ...full, comparison: { available: true, kind: 'lastYear', pctOfLastYear: 93 } });
  assert.deepEqual([lastYear[1].value, lastYear[1].sub], ['-7', 'solar on 2024']);
  const noBattery = S.overviewTiles({ ...full, battery: { available: false } });
  assert.equal(noBattery[5].id, 'self', 'self-sufficiency instead of the battery');
  console.log('ok - the overview tiles');

  assert.deepEqual(S.energy(950), { value: '950', unit: 'kWh' });
  assert.deepEqual(S.energy(4.25), { value: '4.3', unit: 'kWh' });
  assert.deepEqual(S.energy(13600), { value: '13.6', unit: 'MWh' });
  assert.deepEqual(S.co2(700), { value: '700', unit: 'kg' });
  assert.equal(S.dayText('2025-05-22'), '22 May'); assert.equal(S.dayText('2025-03-22', true), '22 March 2025');
  assert.equal(S.monthText('2024-09'), 'September 2024');

  const spokes = S.radialBars(full.solar.monthly);
  assert.equal(spokes.length, 12);
  assert.deepEqual([spokes[0].x1, spokes[0].y1], [150, 116], 'January at the top');
  assert.ok(spokes[3].x1 > 150 && Math.abs(spokes[3].y1 - 150) < 0.2, 'April at three o\'clock');
  assert.equal(spokes.findIndex(b => b.best), 2, 'March, the best month');
  const len = b => Math.hypot(b.x2 - b.x1, b.y2 - b.y1);
  assert.ok(Math.abs(len(spokes[2]) - 86) < 0.2, 'the best month reaches the outer ring');
  assert.ok(Math.abs(len(spokes[11]) / len(spokes[2]) - Math.sqrt(1900 / 4729)) < 0.01, 'lengths follow the square root');
  assert.equal(S.radialBars([null, ...Array(11).fill(10)])[0].empty, true, 'a month without data');
  console.log('ok - the solar clock');

  const h = S.histogram([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 10, 5);
  assert.deepEqual(h.counts, [2, 2, 2, 2, 2]); assert.equal(h.markBin, 4); assert.equal(h.belowPct, 90);
  assert.deepEqual(S.histogram([], 3).counts, []);
  const l = S.linePoints([50, null, 100, ...Array(9).fill(null)]);
  assert.equal(l.pts.length, 2); assert.equal(l.d, "M6,60 L58,6");
  const bars = S.monthBars([10, 20, null, ...Array(9).fill(5)], 1);
  assert.equal(bars[1].h, 140); assert.equal(bars[1].best, true); assert.equal(bars[2].h, 0);
  console.log('ok - the histogram, the line and the bars');

  assert.equal(S.bannerYear(new Date(2026, 0, 15), [2025, 2024]), 2025, 'January: last year');
  assert.equal(S.bannerYear(new Date(2026, 1, 1), [2025]), null, 'February: no banner');
  assert.equal(S.bannerYear(new Date(2025, 11, 1), [2025, 2024]), 2025, 'December: this year, as on VRM');
  assert.equal(S.bannerYear(new Date(2025, 11, 20), [2024]), null, 'December: only when this year has a recap');
  assert.equal(S.bannerYear(new Date(2026, 0, 5), [2023]), null, 'only when last year has a recap');
  assert.equal(S.yearFromQuery('?recap=2025'), 2025); assert.equal(S.yearFromQuery('?a=1&recap=2024&b=2'), 2024); assert.equal(S.yearFromQuery('?recap=20x5'), null);
  const entry = fs.readFileSync(path.join(__dirname, '../public/js/recap/entry.js'), 'utf8');
  assert.match(entry, /if \(promoted\) \{ headerLink\(promoted\); banner\(promoted\); \}/, 'the header link shows only in the season, with the banner');
  assert.equal((entry.match(/headerLink\(/g) || []).length, 2, 'and nowhere else (its definition and that one call)');
  console.log('ok - the banner and the header link show from 1 December to the end of January');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
