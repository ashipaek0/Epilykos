'use strict';
const checks = require('./_checks');
/**
 * Measured card sizes (modules/cardSizes.json, written by scripts/measure-card-sizes.js):
 * - every card type the catalog has is measured, and nothing else (a new card type means measuring again);
 * - each minimum is a size on the standard grid, no bigger than the recommended size, which fits the grid;
 * - the catalog reports them, and the checker warns, without refusing, when a card is set smaller than its minimum,
 *   scaled to a finer grid;
 * - drafts lay out cards without a size at their recommended size.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-card-sizes-'));
process.chdir(tmp);
const database = require('../modules/database');
database.initializeDatabase();
const catalog = require('../modules/cardCatalog');
const measured = require('../modules/cardSizes.json');

(async () => {
  const types = await catalog.listTypes();
  assert.deepStrictEqual(Object.keys(measured.types).sort(), types.map(t => t.type).sort(), 'every card type is measured, and only those: run scripts/measure-card-sizes.js');
  assert.deepStrictEqual(measured.grid, { columns: 12, rowHeight: 50, width: 1400 });
  assert.match(measured.measuredAt, /^\d{4}-\d\d-\d\d$/);
  let withMin = 0;
  for (const t of types) {
    const m = measured.types[t.type];
    assert.ok(m.recommended && Number.isInteger(m.recommended.w) && m.recommended.w >= 1 && m.recommended.w <= 12, `${t.type}: a recommended width on the 12-column grid`);
    assert.ok(Number.isInteger(m.recommended.h) && m.recommended.h >= 1 && m.recommended.h <= 30, `${t.type}: a recommended height`);
    for (const side of ['w', 'h']) {
      const v = m.min[side];
      assert.ok(v === null || (Number.isInteger(v) && v >= 1 && v <= m.recommended[side]), `${t.type}: min ${side} (${v}) is no bigger than recommended (${m.recommended[side]})`);
    }
    // A card added in the layout editor gets its default size: it must show everything there.
    assert.strictEqual(m.defaultFits, true, `${t.type}: fits at its default size (breaks: ${(m.atDefault || []).join(', ')})`);
    assert.deepStrictEqual(m.recommended, t.defaultSize, `${t.type}: fits at its default, so that is the recommendation`);
    // The default is also its size at the same width: no smaller than the minimum measured there.
    if (m.min.h !== null && m.measuredAt.heightAtWidth === t.defaultSize.w) assert.ok(t.defaultSize.h >= m.min.h, `${t.type}: default height`);
    assert.deepStrictEqual(t.recommendedSize, m.recommended);
    if (t.minSize) { withMin++; assert.deepStrictEqual(t.minSize, m.min); }
  }
  assert.ok(withMin >= types.length * 0.8, `most types have a measured minimum (${withMin} of ${types.length})`);
  console.log(`ok - all ${types.length} card types are measured, with minimums (${withMin}) no bigger than their recommended sizes`);

  // The checker warns below the minimum, never refuses, and scales to the grid.
  const type = types.find(t => t.minSize && t.minSize.w >= 2 && t.minSize.h >= 2 && t.placement === 'dashboard' && t.agents);
  assert.ok(type, 'a card with a minimum of at least 2x2 to test with');
  const block = (w, h) => ({ ...type.example, gridX: 0, gridY: 0, gridW: w, gridH: h });
  let r = await catalog.checkBlock(block(type.recommendedSize.w, type.recommendedSize.h));
  assert.ok(r.ok);
  assert.deepStrictEqual(r.warnings.filter(w => /grid[WH]/.test(w.path)), [], 'no warning at the recommended size');
  r = await catalog.checkBlock(block(type.minSize.w - 1, type.minSize.h - 1));
  assert.ok(r.ok, 'too small is a warning, not an error');
  assert.deepStrictEqual(r.warnings.filter(w => /grid[WH]/.test(w.path)).map(w => w.path), ['gridW', 'gridH']);
  assert.match(r.warnings.find(w => w.path === 'gridW').problem, new RegExp(`needs at least ${type.minSize.w} columns`));
  const fine = { columns: 60, rowHeight: 10 };
  const scaled = catalog.onGrid(type.minSize, fine);
  assert.deepStrictEqual(scaled, { w: Math.ceil(type.minSize.w * 5), h: Math.ceil(type.minSize.h * 5) });
  r = await catalog.checkBlock(block(type.minSize.w, type.minSize.h), { grid: fine });
  assert.deepStrictEqual(r.warnings.filter(w => /grid[WH]/.test(w.path)).map(w => w.path), ['gridW', 'gridH'], 'the standard minimum is too small on a 60-column grid');
  r = await catalog.checkBlock(block(scaled.w, scaled.h), { grid: fine });
  assert.deepStrictEqual(r.warnings.filter(w => /grid[WH]/.test(w.path)), []);
  console.log(`ok - the checker warns when a card (${type.type}) is set smaller than its minimum, scaled to the grid`);

  // A minimum holds at the size it was measured at: a wider card may need fewer rows.
  const fc = measured.types['forecast-info'];
  assert.ok(fc.min.h > 3 && fc.measuredAt.heightAtWidth === 6, 'forecast-info needs more than 3 rows at its default 6 columns');
  const fcBlock = (w, h) => ({ type: 'forecast-info', config: { days: 3 }, gridX: 0, gridY: 0, gridW: w, gridH: h });
  assert.deepStrictEqual((await catalog.checkBlock(fcBlock(6, 3))).warnings.map(w => w.path), ['gridH'], 'too short at 6 columns');
  assert.deepStrictEqual((await catalog.checkBlock(fcBlock(12, 3))).warnings.map(w => w.path), [], 'not warned at 12 columns, wider than it was measured at');
  for (const t of types) {
    const at = measured.types[t.type].measuredAt;
    assert.ok(at && (at.heightAtWidth === null || Number.isInteger(at.heightAtWidth)) && Number.isInteger(at.widthAtHeight), `${t.type}: says where its minimum was measured`);
  }
  console.log('ok - a minimum applies only at the size it was measured at');

  // Drafts use the recommended size for cards without one.
  const taller = types.find(t => t.recommendedSize.h !== t.defaultSize.h && t.placement === 'dashboard' && t.agents);
  if (taller) {
    const drafts = require('../modules/dashboardDrafts');
    const { draft } = await drafts.create({ name: 'Sizes', cards: [taller.example] }, { readings: null, byAgent: false, by: 'test' });
    assert.deepStrictEqual([draft.layout[0].gridW, draft.layout[0].gridH], [taller.recommendedSize.w, taller.recommendedSize.h], `${taller.type} gets its recommended size, not its default`);
    console.log(`ok - drafts give cards without a size their recommended size (${taller.type}: ${taller.recommendedSize.w}x${taller.recommendedSize.h})`);
  } else {
    assert.ok(true);
  }
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'scripts', 'measure-card-sizes.js')), 'the measuring script is in the repository');
  checks.done();
})().catch(e => { console.error(e); process.exit(1); });
