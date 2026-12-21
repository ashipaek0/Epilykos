#!/usr/bin/env node
'use strict';
/**
 * Measures how small each dashboard card can be drawn before it breaks, and writes modules/cardSizes.json, which the
 * card catalog (modules/cardCatalog.js) reads. Run it after changing a card's look:
 *
 *   node scripts/measure-card-sizes.js http://localhost:3000 <admin password>
 *
 * It signs in, opens the card showcase (/showcase: every card fed by a made-up home, nothing read from the box),
 * and draws each card type on its own in a block of an exact size: widths in columns of the standard 12-column grid
 * at the dashboard's reference width (1,400 px), heights in 50 px rows, less the 2 px gap, as the dashboard places
 * them. A size breaks the card when something a person would see is cut off by the block or by the card's own
 * edges: text, a control, a chart, a picture; when text is squeezed short with "…", drawn over other text or too
 * small to read; when a part that scrolls is too small to scroll through; or when the card shows less than it does
 * at its default size (many cards hide parts when they get small). Decorations don't count.
 *
 * For each type it finds the shortest height that works at the default width, then the narrowest width that works
 * at that height (or the default height, if taller), assuming a card that works at some size also works when larger.
 * It also notes when the default size itself cuts something off, and recommends a size that doesn't. The cards are
 * fed the showcase's made-up home, so a card with more rows or longer names than that may need more room. Sizes are
 * for a computer screen; on a phone the dashboard stacks the cards full width.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.argv[2] || 'http://localhost:3000';
const PASSWORD = process.argv[3] || process.env.SETTINGS_PASSWORD;
const OUT = path.join(__dirname, '..', 'modules', 'cardSizes.json');
const REFERENCE_WIDTH = 1400, COLUMNS = 12, ROW = 50, GAP = 2, MAX_ROWS = 30;
// One card type: what breaks it, with the positions of what is cut (for looking into one); nothing is written.
// MEASURE_UPDATE=type,type…: measure only those and update them in the file.
const ONLY = process.argv[4] || null;
const UPDATE = process.env.MEASURE_UPDATE ? process.env.MEASURE_UPDATE.split(',').map(s => s.trim()).filter(Boolean) : null;

async function main() {
  if (!PASSWORD) throw new Error('Give the admin password as the second argument or SETTINGS_PASSWORD');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: REFERENCE_WIDTH + 40, height: MAX_ROWS * ROW + 60 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${BASE}/login`);
  await page.fill('input[type=password]', PASSWORD);
  await page.keyboard.press('Enter');
  await page.waitForURL(u => !String(u).includes('/login'), { timeout: 15000 });
  await page.goto(`${BASE}/showcase`);
  await page.waitForTimeout(2500);

  // The measuring code runs in the page, with the dashboard's and the showcase's own modules.
  await page.evaluate(async ({ COLUMNS, ROW, GAP, REFERENCE_WIDTH }) => {
    const [{ getBuilder, controlBuilders }, { SHOWCASE_BLOCKS }, { updateCards }, { dashboardState }, charts, tables, { applyBlockStyle }, { BLOCKS }] = await Promise.all([
      import('/js/components/index.js'), import('/private/js/showcase-layout.js'), import('/js/cards-update.js'),
      import('/private/js/showcase-data.js'), import('/js/charts.js'), import('/js/tables.js'), import('/js/components/blockStyle.js'),
      import('/js/editor-catalog.js'),
    ]);
    document.getElementById('sc-main')?.replaceChildren();   // the showcase's own cards would share ids with these
    // Only the block on the page, and every part of it hit-testable (the test asks what is on screen at a point).
    const style = document.createElement('style');
    style.textContent = 'body > *:not(.dashboard-block) { display: none !important } body > .dashboard-block, body > .dashboard-block * { pointer-events: auto !important }';
    document.head.appendChild(style);
    await (await import('/js/chartLoader.js')).ensureChartJS().catch(() => {});
    const host = document.createElement('div');
    host.className = 'dashboard-block';
    host.style.cssText = 'position:absolute;left:20px;top:20px;overflow:hidden;box-sizing:border-box';
    document.body.appendChild(host);
    const cell = REFERENCE_WIDTH / COLUMNS;
    const frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const configs = Object.fromEntries(SHOWCASE_BLOCKS.map(b => [b.type, b]));
    const SEEN = el => { const s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0; };
    const ownText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
    const MATTERS = el => ownText(el) || el.tagName === 'text' || ['BUTTON', 'INPUT', 'SELECT', 'CANVAS', 'IMG', 'TABLE'].includes(el.tagName) || (el.tagName === 'svg' && !el.parentElement.closest('svg'));
    // Readable: text at least this tall as drawn (gauges draw theirs inside a scaled picture), charts at least this big,
    // buttons at least this big to press.
    const MIN_TEXT_PX = 9, MIN_CHART = { w: 160, h: 60 }, MIN_TARGET = 24, MIN_SCROLL = { w: 160, h: 120 };

    window.__measure = async (type, w, h) => {
      const shown = configs[type] || { type, config: {} };
      const { type: _t, config, ...extra } = shown;
      const block = { id: 'measure', type, enabled: true, gridX: 0, gridY: 0, gridW: w, gridH: h, ...extra, config: structuredClone(config || {}) };
      host.style.width = `${w * cell - GAP}px`;
      host.style.height = `${h * ROW - GAP}px`;
      host.replaceChildren();
      const build = controlBuilders[type] || getBuilder(type);
      const card = build(structuredClone(block));
      if (!card) return ['not drawn'];
      applyBlockStyle(card, block);
      host.appendChild(card);
      try { if (/^chart-/.test(type)) { charts.initPowerChart(); charts.initEnergyChart(); charts.initMetricChart(); } } catch (_) { /* no chart library */ }
      try { updateCards(dashboardState(), new Set([type])); } catch (_) { /* a card without live values */ }
      if (/^data-table/.test(type)) { await tables.updateDailyTable().catch(() => {}); await tables.updateMonthlyTable().catch(() => {}); }
      // Wait until the card stops changing (some fill in after their data arrives): no change for 300 ms, at most 4 s.
      await frames();
      let last = '', still = 0;
      for (let waited = 0; waited < 4000 && still < 3; waited += 100) {
        await new Promise(r => setTimeout(r, 100));
        const now = host.innerHTML.length + ':' + host.querySelectorAll('*').length;
        still = now === last ? still + 1 : 0;
        last = now;
      }
      if (/^chart-/.test(type)) await new Promise(r => setTimeout(r, 400));   // Chart.js draws on a timer
      await frames();
      const R = host.getBoundingClientRect();
      const out = [];
      // Whether the element is drawn at a point: anywhere in the stack there (something on top of it is fine), and
      // inside the block. Clipping takes it out of the stack; being covered doesn't.
      const shows = (el, x, y) => {
        if (x < R.left || x > R.right || y < R.top || y > R.bottom) return false;
        return document.elementsFromPoint(x, y).some(hit => hit === el || el.contains(hit));
      };
      // A part that scrolls must itself be in view (its insides are judged by whether it is big enough, below). The
      // card as a whole scrolling doesn't count: it means the card doesn't fit; only a part inside it (a table, a strip).
      const cardRoot = host.firstElementChild;
      const scroller = el => {
        if (el === cardRoot) return false;
        const st = getComputedStyle(el);
        return /(auto|scroll)/.test(st.overflowX + ' ' + st.overflowY) && (el.scrollWidth > el.clientWidth + 4 || el.scrollHeight > el.clientHeight + 4);
      };
      for (const el of host.querySelectorAll('*')) {
        if (!(MATTERS(el) || scroller(el)) || !SEEN(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        // Inside a part that really scrolls (it holds more than it shows), it can be scrolled to; that part is judged
        // on its own. A part that could scroll but has nothing to scroll is like any other.
        let scrolls = false;
        for (let a = el.parentElement; a && a !== host; a = a.parentElement) if (scroller(a)) { scrolls = true; break; }
        if (scrolls) continue;
        const name = `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : ''}`;
        // Pictures' insides are tested at their middle; everything else at the middle of each edge, just inside
        // (a rounded corner doesn't count as part of an element, the middle of an edge always does).
        const inSvg = el.tagName !== 'svg' && !!el.closest('svg');
        const ix = Math.min(2, r.width / 4), iy = Math.min(2, r.height / 4), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const points = inSvg ? [[cx, cy]] : [[r.left + ix, cy], [r.right - ix, cy], [cx, r.top + iy], [cx, r.bottom - iy]];
        const cut = points.filter(([x, y]) => !shows(el, x, y)).length;
        if (cut) {
          out.push(`cut: ${name}` + (window.__debug ? ` [${Math.round(r.left - R.left)},${Math.round(r.top - R.top)} ${Math.round(r.width)}x${Math.round(r.height)}, ${cut} of ${points.length} points hidden]` : ''));
        } else if (ownText(el) && getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1) {
          out.push(`squeezed: ${name}`);
        } else if ((ownText(el) || el.tagName === 'text') && r.height < MIN_TEXT_PX) {
          out.push(`too small to read: ${name}`);
        } else if (el.tagName === 'CANVAS' && (r.width < MIN_CHART.w || r.height < MIN_CHART.h)) {
          out.push('chart too small');
        } else if ((el.tagName === 'BUTTON' || el.tagName === 'INPUT') && (r.width < MIN_TARGET || r.height < MIN_TARGET)) {
          out.push(`too small to press: ${name}`);
        }
      }
      // A part that scrolls (a long table, an hourly strip) is fine while it shows enough to scroll through.
      for (const el of host.querySelectorAll('*')) {
        const st = getComputedStyle(el);
        if (!SEEN(el)) continue;
        const r = el.getBoundingClientRect();
        const name = `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : ''}`;
        if (el === cardRoot) {
          if ((/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 4) || (/(auto|scroll)/.test(st.overflowX) && el.scrollWidth > el.clientWidth + 4)) out.push('the whole card has to scroll');
          continue;
        }
        if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 4 && Math.min(r.height, R.bottom - r.top) < MIN_SCROLL.h) out.push(`too small to scroll: ${name}`);
        if (/(auto|scroll)/.test(st.overflowX) && el.scrollWidth > el.clientWidth + 4 && Math.min(r.width, R.right - r.left) < MIN_SCROLL.w) out.push(`too small to scroll: ${name}`);
      }
      // Words drawn over other words can't be read either.
      // Measured on the text itself (a range over its own words), not its box: a big number's box is much taller than
      // its digits, and boxes touching is not words overlapping.
      const textBox = el => {
        let box = null;
        for (const n of el.childNodes) {
          if (n.nodeType !== 3 || !n.textContent.trim()) continue;
          const range = document.createRange(); range.selectNodeContents(n);
          for (const r of range.getClientRects()) {
            if (r.width < 1 || r.height < 1) continue;
            box = box ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) } : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
          }
        }
        if (!box) return null;
        // The glyphs sit in the middle of the line: trim the leading above and below.
        const size = parseFloat(getComputedStyle(el).fontSize) || 0, lead = Math.max(0, (box.bottom - box.top - size) / 2);
        return { left: box.left, right: box.right, top: box.top + lead, bottom: box.bottom - lead, width: box.right - box.left, height: Math.max(1, box.bottom - box.top - 2 * lead) };
      };
      const words = [...host.querySelectorAll('*')].filter(el => ownText(el) && SEEN(el)).map(el => [el, textBox(el)]).filter(([, r]) => r && r.width >= 1);
      for (let i = 0; i < words.length; i++) {
        for (let j = i + 1; j < words.length; j++) {
          const [a, ra] = words[i], [b, rb] = words[j];
          if (a.contains(b) || b.contains(a)) continue;
          const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left), h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
          if (w > 0 && h > 0 && w * h > 0.2 * Math.min(ra.width * ra.height, rb.width * rb.height)) { out.push('text overlaps'); i = words.length; break; }
        }
      }
      // What the card shows, to compare with its default size: a card that hides parts when small still "fits".
      const texts = [...host.querySelectorAll('*')].filter(el => ownText(el) && SEEN(el) && el.getBoundingClientRect().width >= 1).length;
      const graphics = [...host.querySelectorAll('svg, canvas, img')].filter(el => (el.tagName !== 'svg' || !el.parentElement.closest('svg')) && SEEN(el))
        .map(el => { const r = el.getBoundingClientRect(); return Math.min(r.width, r.height); }).filter(side => side >= 1);
      return { problems: [...new Set(out)], texts, graphics };
    };
    window.__types = Object.entries(BLOCKS).map(([type, b]) => ({ type, w: b.w, h: b.h }));
  }, { COLUMNS, ROW, GAP, REFERENCE_WIDTH });

  if (ONLY) await page.evaluate(() => { window.__debug = true; });
  const types = (await page.evaluate(() => window.__types)).filter(t => (!ONLY || t.type === ONLY) && (!UPDATE || UPDATE.includes(t.type)));
  const SHOTS = ONLY && process.env.MEASURE_SHOTS;   // a folder: a picture of each size tried
  let baseline = null;   // what the card shows at its default size
  const MIN_GRAPHIC = 48;
  /** What is wrong at a size: cut, squeezed, overlapping or too small, or showing less than at the default size. */
  const fits = async (type, w, h) => {
    const r = await page.evaluate(([t, a, b]) => window.__measure(t, a, b), [type, w, h]);
    if (SHOTS) await page.locator('body > .dashboard-block').last().screenshot({ path: path.join(SHOTS, `${type}-${w}x${h}.png`) });
    const problems = [...r.problems];
    if (baseline) {
      if (r.texts < baseline.texts) problems.push(`hides ${baseline.texts - r.texts} of its ${baseline.texts} pieces of text`);
      // Big graphics (dials, charts, pictures) must stay big; icons can be any size.
      const big = list => list.filter(side => side >= MIN_GRAPHIC).length;
      if (big(r.graphics) < big(baseline.graphics)) problems.push('a chart or picture shrinks too small to see');
    }
    return problems;
  };
  /** The smallest n in [1, max] for which ok(n), assuming ok stays true as n grows; null when not even max works. */
  async function smallest(max, ok) {
    if (max === null) return null;
    if (!(await ok(max))) return null;
    let lo = 1, hi = max;
    while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (await ok(mid)) hi = mid; else lo = mid + 1; }
    return lo;
  }
  const sizes = {};
  // MEASURE_AT=WxH with one card type: what is wrong at that size, and what is on it.
  if (ONLY && process.env.MEASURE_AT) {
    const [w, h] = process.env.MEASURE_AT.split('x').map(Number);
    const t = types[0];
    baseline = await page.evaluate(([x, a, b]) => window.__measure(x, a, b), [t.type, t.w, t.h]);
    const at = await page.evaluate(([x, a, b]) => window.__measure(x, a, b), [t.type, w, h]);
    console.log(JSON.stringify({ default: { texts: baseline.texts, graphics: baseline.graphics }, at: { ...at, judged: await fits(t.type, w, h) } }));
    if (process.env.MEASURE_FIND) console.log(JSON.stringify(await page.evaluate(word => {
      const host = document.querySelector('body > .dashboard-block'), R = host.getBoundingClientRect();
      return { block: [R.top, R.bottom], found: [...host.querySelectorAll('*')].filter(el => [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.includes(word))).map(el => {
        const r = el.getBoundingClientRect(), st = getComputedStyle(el);
        return { tag: el.tagName, cls: el.className, top: r.top, bottom: r.bottom, w: r.width, display: st.display, vis: st.visibility, opacity: st.opacity, stack: document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).slice(0, 3).map(x => x.className || x.tagName) };
      }) };
    }, process.env.MEASURE_FIND)));
    await browser.close();
    return;
  }
  for (const t of types) {
    baseline = null;
    baseline = await page.evaluate(([x, a, b]) => window.__measure(x, a, b), [t.type, t.w, t.h]);
    const atDefault = await fits(t.type, t.w, t.h);
    // The shortest height at the default width first; then the narrowest width at a height that works. A search
    // stops at the default when the default works (some cards don't like being drawn far wider than that); when no
    // height works at the default width, the narrowest width that works at the default height instead.
    const ok = async (w, h) => !(await fits(t.type, w, h)).length;
    const minH = await smallest(atDefault.length ? MAX_ROWS : t.h, h => ok(t.w, h));
    let rec;
    let minW;
    if (minH !== null) {
      const tall = Math.max(t.h, minH);
      minW = await smallest((await ok(t.w, tall)) ? t.w : COLUMNS, w => ok(w, tall));
      rec = { w: t.w, h: tall };
    } else {
      minW = await smallest(COLUMNS, w => ok(w, t.h));
      rec = minW === null ? null : { w: Math.max(t.w, minW), h: t.h };
    }
    sizes[t.type] = {
      min: { w: minW, h: minH },
      // Each minimum holds at the size it was measured at: the height at this width, the width at this height.
      measuredAt: { heightAtWidth: minH !== null ? t.w : null, widthAtHeight: minH !== null ? Math.max(t.h, minH) : t.h },
      recommended: rec,
      defaultFits: atDefault.length === 0,
      ...(atDefault.length ? { atDefault } : {}),
    };
    console.log(`${t.type.padEnd(20)} default ${t.w}x${t.h} ${atDefault.length ? 'BREAKS ' + atDefault.join(', ') : 'fits'}; min height ${minH ?? '-'} at ${t.w} columns, min width ${minW ?? '-'}; recommended ${rec ? rec.w + 'x' + rec.h : '-'}`);
  }
  await browser.close();
  if (ONLY) return;
  const out = {
    note: 'Written by scripts/measure-card-sizes.js: the smallest size each card can be drawn at on a computer screen (12-column grid, 50 px rows, at 1,400 px) before something is cut off. Re-run it after changing a card\'s look.',
    measuredAt: new Date().toISOString().slice(0, 10),
    grid: { columns: COLUMNS, rowHeight: ROW, width: REFERENCE_WIDTH },
    types: UPDATE ? { ...JSON.parse(fs.readFileSync(OUT, 'utf8')).types, ...sizes } : sizes,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  if (errors.length) console.log('Page errors:', [...new Set(errors)].slice(0, 5));
  console.log(`Wrote ${OUT}`);
}

main().catch(e => { console.error(e); process.exit(1); });
