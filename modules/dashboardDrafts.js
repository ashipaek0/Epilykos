'use strict';
/**
 * Dashboard drafts: how an AI agent (or any program) builds a dashboard without touching the real ones.
 *
 *   - A draft is a dashboard kept apart from the dashboards (config dashboard_drafts): a name, a grid and its cards.
 *     Every card is checked against the card catalog (modules/cardCatalog.js) and the readings there are; cards
 *     without a place are laid out in order, at their default sizes.
 *   - A person looks at it (the dashboard page, ?draft=<id>, signed in) and publishes or discards it. Publishing is
 *     never open to an API token: it adds the draft as a new dashboard, or puts it in place of the one it is based
 *     on (`replaces`). Either way it starts hidden from visitors, like any new dashboard, until Settings →
 *     Appearance shows it.
 *   - What publishing replaces is kept (config dashboard_history, the last HISTORY_KEEP), and can be put back.
 *
 * @module modules/dashboardDrafts
 */
const crypto = require('crypto');
const { getConfig, setConfig } = require('./database');
const catalog = require('./cardCatalog');
const { getDashboardConfig, saveDashboardConfig } = require('./dashboard-config');
const { sanitizeGrid } = require('./dashboardGrid');
const { sanitizeAppearance, effectiveAppearance } = require('./dashboardAppearance');
const looks = require('./cardLooks');
const { logger } = require('./logger');

const DRAFTS_KEY = 'dashboard_drafts';
const HISTORY_KEY = 'dashboard_history';
const MAX_DRAFTS = 20;
const MAX_CARDS = 60;
const HISTORY_KEEP = 20;
const STANDARD = { columns: 12, rowHeight: 50 };

function readList(key) {
  try { const v = JSON.parse(getConfig(key) || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; }
}
const writeList = (key, list) => setConfig(key, JSON.stringify(list));
const newId = prefix => `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
const problem = (status, code, error, extra) => Object.assign(new Error(error), { status, code, extra });

/** Sizes are for the standard grid; a finer grid scales them. */
function scaled(size, grid) {
  const cols = grid.columns || STANDARD.columns, row = grid.rowHeight || STANDARD.rowHeight;
  return { w: Math.max(1, Math.min(cols, Math.round(size.w * cols / STANDARD.columns))), h: Math.max(1, Math.round(size.h * STANDARD.rowHeight / row)) };
}

/** Places the cards that have no place: left to right, a new row when one is full, under the placed ones. */
function layOut(cards, grid, sizes) {
  const cols = grid.columns || STANDARD.columns;
  let y = cards.filter(c => Number.isInteger(c.gridY)).reduce((m, c) => Math.max(m, c.gridY + (c.gridH || 1)), 0);
  let x = 0, rowH = 0;
  for (const c of cards) {
    const def = scaled(sizes[c.type] || { w: 6, h: 4 }, grid);
    if (!Number.isInteger(c.gridW)) c.gridW = def.w;
    if (!Number.isInteger(c.gridH)) c.gridH = def.h;
    c.gridW = Math.min(c.gridW, cols);
    if (Number.isInteger(c.gridX) && Number.isInteger(c.gridY)) continue;
    if (x + c.gridW > cols) { x = 0; y += rowH; rowH = 0; }
    c.gridX = x; c.gridY = y;
    x += c.gridW; rowH = Math.max(rowH, c.gridH);
  }
  return cards;
}

/**
 * Checks and tidies a draft as sent: { name, cards: [{ type, config, …, gridX?, gridY?, gridW?, gridH? }], grid?,
 * replaces?, note? }. Throws a 400 with every card's problems; returns { draft fields, warnings }.
 */
async function prepare(input, { readings, byAgent }) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const name = String(body.name == null ? '' : body.name).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name || name.length > 60) throw problem(400, 'invalid', 'Give the draft a name of up to 60 characters.');
  if (!Array.isArray(body.cards) || !body.cards.length) throw problem(400, 'invalid', 'A draft needs at least one card.');
  if (body.cards.length > MAX_CARDS) throw problem(400, 'invalid', `A draft can have up to ${MAX_CARDS} cards.`);
  const note = body.note == null ? '' : String(body.note).slice(0, 500);
  let replaces = null;
  if (body.replaces != null && body.replaces !== '') {
    replaces = String(body.replaces);
    if (!getDashboardConfig().dashboards.some(d => d.id === replaces)) throw problem(400, 'invalid', 'replaces must be the id of a dashboard there is.');
  }
  const grid = body.grid === undefined ? undefined : sanitizeGrid(body.grid);
  // The dashboard's own look, kept only when every part of it is valid (the editor's rules: dashboardAppearance.js).
  let appearance;
  if (body.appearance !== undefined && body.appearance !== null) {
    appearance = sanitizeAppearance(body.appearance);
    const sent = body.appearance && typeof body.appearance === 'object' ? Object.keys(body.appearance).filter(k => body.appearance[k] !== undefined) : ['?'];
    const dropped = sent.filter(k => !appearance || !(k in appearance));
    if (dropped.length) throw problem(400, 'invalid', `appearance: ${dropped.join(', ')} not valid. It takes bgLight and bgDark (#rrggbb), bgImage, transparentBlocks, squareCorners, glassCards, glassBlur (0-40) and glassFrost (20-200).`);
    // A background picture is fetched by every visitor's browser: an https address or a path on this box only.
    if (appearance.bgImage && !/^(https:\/\/\S+|\/(?!\/)\S*)$/i.test(appearance.bgImage)) throw problem(400, 'invalid', 'appearance.bgImage must be an https:// address or a path starting with /.');
  }
  if (body.grid !== undefined && body.grid !== null && !grid) throw problem(400, 'invalid', 'grid: columns is 12, 24 or 60; gap 0 to 24.');

  // Colours are judged against what the published dashboard will look like: its own look if the draft has one,
  // else the look of the dashboard it replaces, over Settings → Appearance.
  const replaced = replaces && getDashboardConfig().dashboards.find(d => d.id === replaces);
  const look = effectiveAppearance(appearance || (replaced && replaced.appearance));
  const errors = [], warnings = [], cards = [];
  for (let i = 0; i < body.cards.length; i++) {
    const raw = body.cards[i];
    const r = await catalog.checkBlock(raw, { readings, placement: 'dashboard', byAgent, grid: { ...STANDARD, ...(grid || {}) }, appearance: look });
    r.errors.forEach(e => errors.push({ card: i, path: e.path, problem: e.problem }));
    r.warnings.forEach(w => warnings.push({ card: i, path: w.path, problem: w.problem }));
    if (!r.ok) continue;
    // Palette names become their colours (cards take colours), and the look is also kept on the block, where the
    // dashboard reads it, as the editor does.
    const config = looks.resolvePalette({ ...(raw.config || {}) }, catalog.colourPaths(raw.type));
    const card = { id: newId('b'), type: raw.type, enabled: raw.enabled !== false, config };
    for (const k of looks.LOOK_KEYS) if (config[k] !== undefined && config[k] !== '') card[k] = config[k];
    for (const k of ['gridX', 'gridY', 'gridW', 'gridH']) if (Number.isInteger(raw[k]) && raw[k] >= 0) card[k] = raw[k];
    if (raw.type === 'metric-cards') card.cards = Array.isArray(raw.cards) ? raw.cards : [];
    cards.push(card);
  }
  if (errors.length) throw problem(400, 'invalid', `${errors.length} problem(s) in the cards: ${errors.slice(0, 3).map(e => `card ${e.card} ${e.path}: ${e.problem}`).join('; ')}`, { errors });
  // Cards without a size get their recommended one (measured: modules/cardSizes.json).
  const sizes = Object.fromEntries((await catalog.listTypes()).map(t => [t.type, t.recommendedSize]));
  layOut(cards, { ...STANDARD, ...(grid || {}) }, sizes);
  return { fields: { name, note, replaces, ...(grid ? { grid } : {}), ...(appearance ? { appearance } : {}), layout: cards }, warnings };
}

const summary = d => ({ id: d.id, name: d.name, note: d.note || '', replaces: d.replaces || null, cards: d.layout.length, createdBy: d.createdBy, createdAt: d.createdAt, updatedAt: d.updatedAt });

function list() { return readList(DRAFTS_KEY).map(summary); }
function get(id) { return readList(DRAFTS_KEY).find(d => d.id === String(id)) || null; }

async function create(input, { readings, byAgent, by }) {
  const drafts = readList(DRAFTS_KEY);
  if (drafts.length >= MAX_DRAFTS) throw problem(409, 'too_many', `There are already ${MAX_DRAFTS} drafts. Publish or discard some first.`);
  const { fields, warnings } = await prepare(input, { readings, byAgent });
  const now = Date.now();
  const draft = { id: newId('draft'), ...fields, createdBy: by, createdAt: now, updatedAt: now };
  writeList(DRAFTS_KEY, drafts.concat([draft]));
  logger.info(`Dashboard draft "${draft.name}" made by ${by} (${draft.layout.length} cards)`);
  return { draft, warnings };
}

async function update(id, input, { readings, byAgent, by }) {
  const drafts = readList(DRAFTS_KEY);
  const i = drafts.findIndex(d => d.id === String(id));
  if (i === -1) throw problem(404, 'not_found', 'There is no draft with that id.');
  const { fields, warnings } = await prepare(input, { readings, byAgent });
  drafts[i] = { ...drafts[i], ...fields, ...(fields.grid ? {} : { grid: undefined }), ...(fields.appearance ? {} : { appearance: undefined }), updatedBy: by, updatedAt: Date.now() };
  writeList(DRAFTS_KEY, drafts);
  return { draft: drafts[i], warnings };
}

function discard(id) {
  const drafts = readList(DRAFTS_KEY);
  const draft = drafts.find(d => d.id === String(id));
  if (!draft) return false;
  writeList(DRAFTS_KEY, drafts.filter(d => d !== draft));
  logger.info(`Dashboard draft "${draft.name}" discarded`);
  return true;
}

function remember(dashboard, reason) {
  const history = readList(HISTORY_KEY);
  history.unshift({ id: newId('h'), savedAt: Date.now(), reason, dashboard });
  writeList(HISTORY_KEY, history.slice(0, HISTORY_KEEP));
}

/** The dashboards with one replaced (and the old one kept) or added. Returns the dashboard's id. */
function putDashboard(dashboard, reason) {
  const config = getDashboardConfig();
  const at = config.dashboards.findIndex(d => d.id === dashboard.id);
  if (at === -1) config.dashboards.push(dashboard);
  else { remember(config.dashboards[at], reason); config.dashboards[at] = dashboard; }
  saveDashboardConfig({ dashboards: config.dashboards, activeDashboard: config.activeDashboard });
  return dashboard.id;
}

/** Publishes a draft: a person only (the caller checks). Re-checks its cards against the catalog first. */
async function publish(id, { by }) {
  const draft = get(id);
  if (!draft) throw problem(404, 'not_found', 'There is no draft with that id.');
  for (const block of draft.layout) {
    const r = await catalog.checkBlock(block, { placement: 'dashboard' });
    if (!r.ok) throw problem(409, 'invalid', `The draft has a card the catalog no longer takes (${block.type}): ${r.errors[0].problem}`);
  }
  const replacing = draft.replaces && getDashboardConfig().dashboards.find(d => d.id === draft.replaces);
  const dashboard = { id: replacing ? replacing.id : newId('db'), name: draft.name, layout: draft.layout, ...(draft.grid ? { grid: draft.grid } : {}) };
  if (draft.appearance) dashboard.appearance = draft.appearance;
  else if (replacing && replacing.appearance) dashboard.appearance = replacing.appearance;
  putDashboard(dashboard, `replaced by the draft "${draft.name}"`);
  discard(draft.id);
  logger.info(`Dashboard draft "${draft.name}" published by ${by}${replacing ? ` in place of "${replacing.name}"` : ''}`);
  return { dashboardId: dashboard.id, replaced: !!replacing };
}

function history() {
  return readList(HISTORY_KEY).map(h => ({ id: h.id, savedAt: h.savedAt, reason: h.reason, dashboardId: h.dashboard.id, name: h.dashboard.name, cards: (h.dashboard.layout || []).length }));
}

/** Puts a kept dashboard back (what it replaces is kept in turn). A person only (the caller checks). */
function restore(historyId, { by }) {
  const entry = readList(HISTORY_KEY).find(h => h.id === String(historyId));
  if (!entry) throw problem(404, 'not_found', 'There is no kept version with that id.');
  const dashboardId = putDashboard(entry.dashboard, 'replaced by putting back an earlier version');
  writeList(HISTORY_KEY, readList(HISTORY_KEY).filter(h => h.id !== entry.id));
  logger.info(`Dashboard "${entry.dashboard.name}" put back by ${by}`);
  return { dashboardId };
}

module.exports = { list, get, create, update, discard, publish, history, restore, MAX_DRAFTS, MAX_CARDS, HISTORY_KEEP, layOut, scaled };
