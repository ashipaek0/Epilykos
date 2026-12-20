'use strict';
/**
 * A sketch of a dashboard's layout, for agents that build dashboards (API v1 and MCP) and for the person checking
 * one: where each card sits, how big it is, what it shows, and what is wrong with the layout.
 *
 *   - text: a map of the grid in characters, one letter per card, with a legend. Language models read it
 *     reliably, and it needs nothing on the box to draw.
 *   - svg: the same as a picture, for people and for clients that show images.
 *
 * Both list the problems: cards on top of each other (unless the dashboard allows overlap), cards past the right
 * edge, cards smaller than they were measured to need (modules/cardSizes.json), and empty holes with cards below.
 * Every word in them comes from the dashboard, so the picture escapes it all.
 *
 * @module modules/layoutSketch
 */
const catalog = require('./cardCatalog');

const STANDARD = { columns: 12, rowHeight: 50 };
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** The words a card is best known by: its title, else its type's name; and the readings it shows (up to 3). */
async function describe(block, names) {
  const c = block.config || {};
  const first = (block.cards && block.cards[0] && block.cards[0].title) || '';
  const title = String(c.title || c.label || c.name || first || '').trim();
  const r = await catalog.checkBlock(block, { placement: 'dashboard' });
  return { title, kind: names[block.type] || block.type, readings: r.readings.slice(0, 3) };
}

/**
 * Lays out what the dashboard has: { name, layout: [blocks], grid? }. Returns { cards, problems, rows, grid }, each
 * card { letter, id, type, kind, title, readings, x, y, w, h }.
 */
async function analyse(dashboard) {
  const grid = { ...STANDARD, ...((dashboard && dashboard.grid) || {}) };
  const names = Object.fromEntries((await catalog.listTypes()).map(t => [t.type, t.name]));
  const blocks = ((dashboard && dashboard.layout) || []).filter(b => b && b.enabled !== false);
  const cards = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const d = await describe(b, names);
    cards.push({ letter: LETTERS[i] || '?', id: b.id, type: b.type, ...d, x: Number(b.gridX) || 0, y: Number(b.gridY) || 0, w: Math.max(1, Number(b.gridW) || grid.columns), h: Math.max(1, Number(b.gridH) || 4) });
  }
  const rows = cards.reduce((m, c) => Math.max(m, c.y + c.h), 0);
  const problems = [];
  const label = c => `${c.letter} (${c.title || c.kind})`;
  for (const c of cards) {
    if (c.x + c.w > grid.columns) problems.push({ card: c.letter, problem: `${label(c)} runs past the right edge (columns ${c.x}-${c.x + c.w - 1} of ${grid.columns})` });
    const r = await catalog.checkBlock({ type: c.type, gridW: c.w, gridH: c.h }, { placement: 'dashboard', grid });
    for (const w of r.warnings.filter(x => x.path === 'gridW' || x.path === 'gridH')) problems.push({ card: c.letter, problem: `${label(c)} ${w.problem.replace(/^at \d+ cells it is /, 'is ')}` });
  }
  if (!grid.overlap) {
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        const a = cards[i], b = cards[j];
        if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) problems.push({ card: `${a.letter}${b.letter}`, problem: `${label(a)} and ${label(b)} are on top of each other` });
      }
    }
  }
  // Holes: empty cells with a card below them in the same column (the dashboard packs cards up only in the editor).
  const filled = Array.from({ length: rows }, () => new Array(grid.columns).fill(false));
  for (const c of cards) for (let y = c.y; y < c.y + c.h; y++) for (let x = c.x; x < Math.min(grid.columns, c.x + c.w); x++) if (filled[y]) filled[y][x] = true;
  let holes = 0;
  for (let x = 0; x < grid.columns; x++) {
    let below = false;
    for (let y = rows - 1; y >= 0; y--) { if (filled[y][x]) below = true; else if (below) holes++; }
  }
  if (holes) problems.push({ card: '', problem: `${holes} empty cell${holes === 1 ? '' : 's'} with cards below them: the layout has holes` });
  return { cards, problems, rows, grid };
}

/** The map in characters: a column of letters per grid column, a line per row (finer grids are shown at 12 columns). */
async function text(dashboard) {
  const { cards, problems, rows, grid } = await analyse(dashboard);
  const scaleX = grid.columns / 12, scaleY = STANDARD.rowHeight / grid.rowHeight;   // shown on the standard grid
  const cols = 12, lines = Math.ceil(rows / scaleY);
  const map = Array.from({ length: lines }, () => new Array(cols).fill('.'));
  for (const c of cards) {
    const x0 = Math.floor(c.x / scaleX), x1 = Math.ceil((c.x + c.w) / scaleX), y0 = Math.floor(c.y / scaleY), y1 = Math.ceil((c.y + c.h) / scaleY);
    for (let y = y0; y < y1 && y < lines; y++) for (let x = x0; x < x1 && x < cols; x++) map[y][x] = map[y][x] === '.' ? c.letter : '#';
  }
  const out = [];
  out.push(`${dashboard.name || 'Dashboard'}: ${cards.length} cards, ${lines} rows of 50 px on 12 columns${grid.columns !== 12 ? ` (drawn from its ${grid.columns}-column grid)` : ''}.`);
  out.push('Each character is one column; each line one row. "." is empty, "#" two cards on top of each other.');
  out.push('');
  out.push('   ' + Array.from({ length: cols }, (_, i) => String(i % 10)).join(''));
  map.forEach((line, i) => out.push(String(i).padStart(2) + ' ' + line.join('')));
  out.push('');
  for (const c of cards) out.push(`${c.letter}  ${c.title ? `"${c.title}" ` : ''}${c.kind} (${c.type}), ${c.w}x${c.h} at column ${c.x}, row ${c.y}${c.readings.length ? `; shows ${c.readings.join(', ')}` : ''}`);
  out.push('');
  out.push(problems.length ? 'Problems:\n' + problems.map(p => `- ${p.problem}`).join('\n') : 'No problems found in the layout.');
  return { text: out.join('\n'), problems };
}

/** The same as an SVG picture, 1,200 px wide. */
async function svg(dashboard) {
  const { cards, problems, rows, grid } = await analyse(dashboard);
  const W = 1200, cell = W / grid.columns, rowPx = grid.rowHeight * (W / 1400), H = Math.max(1, rows) * rowPx;
  const pad = 8, legendH = 22 * (problems.length + 1) + 16;
  const flagged = new Set(problems.flatMap(p => p.card.split('')));
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W + pad * 2}" height="${Math.round(H + pad * 2 + legendH)}" viewBox="0 0 ${W + pad * 2} ${Math.round(H + pad * 2 + legendH)}" font-family="system-ui, sans-serif">`);
  parts.push(`<title>${esc(dashboard.name || 'Dashboard')}: layout sketch</title>`);
  parts.push(`<rect width="100%" height="100%" fill="#fafaf7"/>`);
  for (let x = 0; x <= grid.columns; x += grid.columns / 12) parts.push(`<line x1="${pad + x * cell}" y1="${pad}" x2="${pad + x * cell}" y2="${pad + H}" stroke="#e5e5df"/>`);
  for (const c of cards) {
    const x = pad + c.x * cell + 2, y = pad + c.y * rowPx + 2, w = Math.max(4, c.w * cell - 4), h = Math.max(4, c.h * rowPx - 4);
    const bad = flagged.has(c.letter);
    parts.push(`<g><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${bad ? '#fde8e4' : '#ffffff'}" fill-opacity="0.85" stroke="${bad ? '#c94a3e' : '#8a837e'}" stroke-width="${bad ? 2.5 : 1.2}"/>`);
    parts.push(`<text x="${x + 10}" y="${y + 24}" font-size="18" font-weight="700" fill="#333">${esc(c.letter)}</text>`);
    parts.push(`<text x="${x + 32}" y="${y + 23}" font-size="14" font-weight="600" fill="#222">${esc((c.title || c.kind).slice(0, Math.max(4, Math.floor(w / 8))))}</text>`);
    if (h > 44) parts.push(`<text x="${x + 10}" y="${y + 44}" font-size="12" fill="#666">${esc(`${c.kind} · ${c.w}×${c.h}`.slice(0, Math.max(4, Math.floor(w / 7))))}</text>`);
    if (h > 64 && c.readings.length) parts.push(`<text x="${x + 10}" y="${y + 62}" font-size="12" fill="#888">${esc(c.readings.join(', ').slice(0, Math.max(4, Math.floor(w / 7))))}</text>`);
    parts.push('</g>');
  }
  let ly = pad + H + 26;
  parts.push(`<text x="${pad}" y="${ly}" font-size="14" font-weight="700" fill="${problems.length ? '#c94a3e' : '#1b9d4b'}">${problems.length ? `${problems.length} problem${problems.length === 1 ? '' : 's'}` : 'No problems found in the layout'}</text>`);
  for (const p of problems) { ly += 22; parts.push(`<text x="${pad}" y="${ly}" font-size="13" fill="#444">${esc('• ' + p.problem)}</text>`); }
  parts.push('</svg>');
  return { svg: parts.join(''), problems };
}

module.exports = { analyse, text, svg };
