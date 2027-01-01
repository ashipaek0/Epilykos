/**
 * The layout editor (/editor): arrange each dashboard's cards on a grid, change their settings, and save.
 *
 * Changes are kept in memory with undo and redo, and saved together when you press Save (leaving with unsaved
 * changes asks first). Every card's settings form is built here from its type; the cards themselves come from
 * components/, so the editor shows each one live as it will look.
 *
 * Sections, in order:
 *   Saving · Undo / redo
 *   Settings forms           each card type's form, and reading it back into the block's config (the bulk of the file)
 *   Block content on the grid · Preview scale · Live previews
 *   Selection and the block toolbar · Block actions · Copy and paste · Inspector
 *   Dashboard style · Layout grid · Block library · Canvas
 *   Dashboards               add, rename, reorder, import and export dashboards
 *   Preset gallery · Leaving the editor · Sheets (narrow screens) · Setup (start-up)
 */
import { fetchDashboardConfig, saveDashboardConfig, fetchDashboardState, fetchPublicConfig } from './api.js';
import { globalAppearance, effectiveAppearance, cleanOverrides, applyAppearance, clearAppearance } from './appearance.js';
import { STANDARD_GRID, PRECISIONS, MAX_GAP, SCALE_REFERENCE_WIDTH, gridOf, cleanGrid, precisionOf, rescaleLayout, sizeOnGrid, looseBlocks } from './layoutGrid.js';
import { componentBuilders } from './components/index.js';
import { initTheme } from './theme.js';
import { GROUPS, BLOCKS, blockInfo, icon } from './editor-catalog.js';
import { openDialog, openMenu, closeMenu, isMenuOpen, toast, hideToast } from './editor-ui.js';
import { updateCards } from './cards-update.js';
import { ensureChartJS } from './chartLoader.js';
import { initPowerChart, initEnergyChart, initMetricChart } from './charts.js';
import { updateDailyTable, updateMonthlyTable } from './tables.js';
import { applyBlockStyle, fontScale, cardGlass } from './components/blockStyle.js';
import { backdropOf, colourNote, hexOf, contrast, PALETTE, MIN_GRAPHIC } from './colourContrast.js';
import { barGaugeLook } from './components/barGaugeLook.js';
import { controlStyle, layoutHasPill, layoutLabel, LAYOUTS as CONTROL_LAYOUTS, DEFAULT_LAYOUT as CONTROL_DEFAULT_LAYOUT, LAYOUT_LABELS as CONTROL_LAYOUT_LABELS } from './components/controlStyle.js';
import { MDI_ICONS } from './components/buttonIcons.js';
import { initColorPicker } from './editor-color.js';
import { iconHtml, buildButtonCard, DEFAULT_ON_COLOR, DEFAULT_OFF_COLOR } from './components/buttonCard.js';
import { buildQuickActions, MAX_QUICK_ACTIONS } from './components/quickActions.js';
// Builders by block type. A Map has no inherited entries, so a saved or imported
// layout naming "constructor" / "toString" can never resolve to a callable.
const BLOCK_BUILDERS = new Map(Object.entries(componentBuilders));
// The button card previews as itself (icon, colours, live state) but can't be
// tapped here: actions run on the Controls page only.
BLOCK_BUILDERS.set('button-card', function(block) {
  return buildButtonCard(Object.assign({}, block, { config: Object.assign({}, block.config, { tapAction: 'none' }) }));
});

// Quick actions preview the same way: icons, colours and live state, but no taps.
BLOCK_BUILDERS.set('quick-actions', function(block) {
  var cfg = Object.assign({}, block.config);
  cfg.items = (Array.isArray(cfg.items) ? cfg.items : []).map(function(it) { return Object.assign({}, it, { tapAction: 'none' }); });
  return buildQuickActions(Object.assign({}, block, { config: cfg }));
});

function escHtml(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }

// The grid the dashboard on the canvas is placed on (public/js/layoutGrid.js): columns across the width and
// the height of a row in px. The standard grid is 12 x 50; a dashboard can be finer. The Controls page
// is always the standard grid. loadTab sets these for the tab it shows.
var GRID_COLUMNS = 12, CELL_HEIGHT = 50;
var editorGrid = STANDARD_GRID;
function setEditorGrid(tab) {
  editorGrid = !tab || tab.controls ? STANDARD_GRID : gridOf(tab);
  GRID_COLUMNS = editorGrid.columns;
  CELL_HEIGHT = editorGrid.rowHeight;
  GRID_MARGIN = editorGrid.gap / 2;   // the space between blocks is half on each side of a block
}
/** Blocks may stay where they are dropped: free placement, and overlap needs it. */
function gridIsFree() { return !!(editorGrid.free || editorGrid.overlap); }

var grid = null, dashboardConfig = null, currentTabId = null;
var selectedBlockId = null;      // block shown in the inspector
var inspectorTab = 'data';       // data | style | layout
var availableMetrics = [];       // metric names from dashboard state
var metricsPromise = null;       // fetched once per editor session
var availableRestSources = [];   // REST source names from /api/settings external_sources (S3)
var switchables = [];            // what a toggle card can switch (/api/switchable-entities)
var readOnly = false;
// The Controls page's own layout (switch and selector cards only), edited
// like a dashboard but saved to /api/controls/layout. Null when signed out.
var CONTROLS_TAB_ID = 'controls-page';
var controlsTab = null;
var controlsSaved = '';           // last saved controls layout, as JSON

function $(id) { return document.getElementById(id); }
function isNarrow() { return window.matchMedia('(max-width: 900px)').matches; }

function allTabs() {
  return controlsTab ? dashboardConfig.dashboards.concat([controlsTab]) : dashboardConfig.dashboards;
}
function findTab(id) {
  return allTabs().find(function(db) { return db.id === id; }) || null;
}
function currentTab() { return findTab(currentTabId); }
function onControlsTab() { return !!controlsTab && currentTabId === CONTROLS_TAB_ID; }
/** Switch and selector cards go on the Controls page; everything else on dashboards. */
function typeFitsTab(type) { return (blockInfo(type).group === 'controls') === onControlsTab(); }
function findBlock(id) {
  var tab = currentTab();
  return tab ? tab.layout.find(function(b) { return b.id === id; }) || null : null;
}
function gridItemEl(id) {
  return document.querySelector('.grid-stack-item[data-block-id="' + CSS.escape(id) + '"]');
}
function newBlockId() { return 'b_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8); }

function showLoading(msg) { var o = $('loading-overlay'); $('loading-message').textContent = msg; o.hidden = false; }
function hideLoading() { $('loading-overlay').hidden = true; }

/**
 * Copy grid positions back onto the current tab's blocks. Existing block
 * objects are updated in place so every saved field (enabled, styling,
 * config, ...) survives; blocks the editor could not render (unknown types)
 * are kept as they are instead of being dropped.
 */
function syncLayoutFromGrid() {
  var tab = currentTab();
  if (!tab || !grid) return;
  var byId = new Map(tab.layout.map(function(b) { return [b.id, b]; }));
  var seen = new Set();
  var layout = [];
  grid.getGridItems().forEach(function(el) {
    var n = el.gridstackNode;
    var block = byId.get(el.dataset.blockId);
    if (!block) return;
    block.gridX = n.x; block.gridY = n.y; block.gridW = n.w; block.gridH = n.h;
    layout.push(block);
    seen.add(block.id);
  });
  tab.layout.forEach(function(b) { if (!seen.has(b.id)) layout.push(b); });
  tab.layout = layout;
}

// ── Saving ───────────────────────────────────────────────────────────────
// Every change autosaves after a short pause. One status in the top bar says
// whether the work is saved; there is no separate "save" step.

var saveTimer = null, saving = null, saveState = 'saved', lastSaveError = null, lastSavedAt = null;

function setSaveStatus(state) {
  saveState = state;
  var el = $('save-status');
  if (!el) return;
  el.dataset.state = state;
  el.title = '';
  if (state === 'saving' || state === 'pending') {
    el.innerHTML = '<span class="ed-status-icon is-spinning">' + icon('spinner', 14) + '</span>Saving…';
  } else if (state === 'saved') {
    el.innerHTML = '<span class="ed-status-icon">' + icon('check', 14) + '</span>Saved';
    if (lastSavedAt) el.title = 'Saved at ' + lastSavedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } else if (state === 'error') {
    var expired = lastSaveError && /\((401|403)\)/.test(String(lastSaveError.message || ''));
    el.innerHTML = '<span class="ed-status-icon">' + icon('alert', 14) + '</span>' +
      (expired ? 'Signed out, not saved' : "Couldn't save") +
      (expired ? '<a class="ed-status-action" href="/login" target="_blank" rel="noopener">Sign in</a>' : '') +
      '<button type="button" class="ed-status-action" id="save-retry">Retry</button>';
    el.title = expired
      ? 'Your session ended. Sign in (opens a new tab), then press Retry.'
      : (lastSaveError ? String(lastSaveError.message || lastSaveError) : '');
    var retry = $('save-retry');
    if (retry) retry.addEventListener('click', function() { flushSave(); });
  } else if (state === 'readonly') {
    el.innerHTML = '<span class="ed-status-icon">' + icon('lock', 14) + '</span>Read-only';
  }
}

function scheduleSave(delay) {
  if (readOnly) return;
  clearTimeout(saveTimer);
  setSaveStatus('pending');
  saveTimer = setTimeout(flushSave, delay == null ? 600 : delay);
}

/** Save now. Resolves true when everything is saved. */
async function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (readOnly) return false;
  while (saving) await saving;
  syncLayoutFromGrid();
  setSaveStatus('saving');
  saving = saveDashboardConfig(dashboardConfig).then(saveControlsLayout).then(function() { return true; }, function(e) {
    console.warn('Save failed:', e);
    lastSaveError = e;
    return false;
  });
  var ok = await saving;
  saving = null;
  if (saveTimer) return ok;  // a newer change is already queued
  if (ok) { lastSaveError = null; lastSavedAt = new Date(); setSaveStatus('saved'); }
  else setSaveStatus('error');
  return ok;
}

async function saveControlsLayout() {
  if (!controlsTab) return;
  var json = JSON.stringify(controlsTab.layout);
  if (json === controlsSaved) return;
  var res = await fetch('/api/controls/layout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({ layout: controlsTab.layout })
  });
  if (!res.ok) {
    var msg = 'Saving the Controls page failed (' + res.status + ')';
    try { var err = await res.json(); if (err.error) msg = err.error + ' (' + res.status + ')'; } catch (e) {}
    throw new Error(msg);
  }
  controlsSaved = json;
}

// ── Undo / redo ──────────────────────────────────────────────────────────
// Snapshots of the whole config, taken before each change.

var undoStack = [], redoStack = [];

function snapshot() {
  syncLayoutFromGrid();
  return JSON.stringify({ config: dashboardConfig, controls: controlsTab && controlsTab.layout, tab: currentTabId, selected: selectedBlockId });
}
function pushUndo() {
  if (readOnly) return;
  undoStack.push(snapshot());
  if (undoStack.length > 60) undoStack.shift();
  redoStack = [];
  updateUndoButtons();
}
function restoreSnapshot(snap) {
  var s = JSON.parse(snap);
  dashboardConfig = s.config;
  if (controlsTab && Array.isArray(s.controls)) controlsTab.layout = s.controls;
  var tabId = findTab(s.tab) ? s.tab : dashboardConfig.dashboards[0].id;
  loadTab(tabId, { skipSync: true, keepSelection: s.selected });
  scheduleSave(0);
}
function undo() {
  if (!undoStack.length || readOnly) return;
  hideToast();
  redoStack.push(snapshot());
  restoreSnapshot(undoStack.pop());
  updateUndoButtons();
}
function redo() {
  if (!redoStack.length || readOnly) return;
  hideToast();
  undoStack.push(snapshot());
  restoreSnapshot(redoStack.pop());
  updateUndoButtons();
}
function updateUndoButtons() {
  $('undo-btn').disabled = readOnly || !undoStack.length;
  $('redo-btn').disabled = readOnly || !redoStack.length;
}

function uniqueDashboardId(id, usedIds) {
  var candidate = id;
  var suffix = 2;
  while (usedIds.has(candidate)) candidate = id + '_' + suffix++;
  return candidate;
}

function applyDashboardImport(currentConfig, imported, choice) {
  if (!imported || !Array.isArray(imported.dashboards)) throw new Error('Invalid format: dashboards must be an array');
  var stagedDashboards = imported.dashboards.map(function(db) {
    if (!db || typeof db !== 'object' || Array.isArray(db)) throw new Error('Invalid dashboard entry');
    if (typeof db.id !== 'string' || !db.id.trim()) throw new Error('Invalid dashboard id');
    return JSON.parse(JSON.stringify(db));
  });
  if (choice === 'Replace') return Object.assign({}, imported, { dashboards: stagedDashboards });
  if (choice !== 'Append') throw new Error('Invalid import choice');
  var existingDashboards = currentConfig.dashboards;
  var usedIds = new Set(existingDashboards.map(function(db) { return db.id; }));
  stagedDashboards.forEach(function(db) {
    db.id = uniqueDashboardId(db.id, usedIds);
    usedIds.add(db.id);
  });
  return Object.assign({}, currentConfig, { dashboards: existingDashboards.concat(stagedDashboards) });
}

// ── Settings forms ──────────────────────────────────────────────────────
// Each block type's fields, rendered into the inspector. Field ids keep their
// historical "modal-" prefix; readSettingsForm() reads them back.

/** Build a <select> dropdown with metric options */
function metricSelect(selectedName, existingId, extraOptions) {
  var id = existingId || ('ms_' + Math.random().toString(36).slice(2,8));
  var sel = '<select id="' + id + '" data-ui="input">';
  sel += '<option value="">-- select --</option>';
  for (var i = 0; i < availableMetrics.length; i++) {
    var m = availableMetrics[i];
    sel += '<option value="' + escHtml(m) + '"' + (m === selectedName ? ' selected' : '') + '>' + escHtml(m) + '</option>';
  }
  // Additive per-block overrides (e.g. computed 'battery_power' for chart-power) not present as live metrics.
  if (extraOptions) {
    for (var j = 0; j < extraOptions.length; j++) {
      var eo = extraOptions[j];
      if (availableMetrics.indexOf(eo.value) !== -1) continue;
      sel += '<option value="' + escHtml(eo.value) + '"' + (eo.value === selectedName ? ' selected' : '') + '>' + escHtml(eo.label) + '</option>';
    }
  }
  // A saved metric that is not reporting right now stays selected rather than
  // being silently cleared on the next save.
  var known = !selectedName || availableMetrics.indexOf(selectedName) !== -1 || (extraOptions || []).some(function(eo) { return eo.value === selectedName; });
  if (!known) sel += '<option value="' + escHtml(selectedName) + '" selected>' + escHtml(selectedName) + ' (no data yet)</option>';
  sel += '</select>';
  return sel;
}

// Text size choices, saved as a percentage. Older free-text values
// ("1.2rem", "18px") still work and show as a custom choice.
var FONT_SIZES = [['', 'Default'], ['80%', 'Smaller (80%)'], ['90%', 'Small (90%)'], ['115%', 'Large (115%)'], ['130%', 'Larger (130%)'], ['150%', 'Extra large (150%)'], ['175%', 'Huge (175%)']];
function fontSizeSelect(current) {
  var cur = String(current || '');
  var known = FONT_SIZES.some(function(o) { return o[0] === cur; });
  var opts = FONT_SIZES.map(function(o) { return '<option value="' + o[0] + '"' + (o[0] === cur ? ' selected' : '') + '>' + o[1] + '</option>'; });
  if (!known) {
    var k = fontScale(cur);
    opts.push('<option value="' + escHtml(cur) + '" selected>Custom (' + escHtml(cur) + (k ? ', ' + Math.round(k * 100) + '%' : '') + ')</option>');
  }
  return '<select id="modal-fontsize" data-ui="input">' + opts.join('') + '</select>';
}

/** Build common appearance fields: transparent, bgColor, fontColor, fontSize (Style tab) */
function buildAppearanceFields(block) {
  var config = block.config || {};
  var bgColor = block.bgColor || config.bgColor || '';
  var fontColor = block.fontColor || config.fontColor || '';
  var fontSize = block.fontSize || config.fontSize || '';
  var transparent = !!(block.transparent || config.transparent);
  return [
    '<fieldset data-ui="section">',
    '<legend data-ui="legend">Colors and text</legend>',
    '<div data-ui="grid2">',
    '<span class="toggle-wrap" data-ui="span"><label class="toggle-switch"><input type="checkbox" id="modal-transparent"' + (transparent ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-transparent">Transparent</label></span>',
    '<label data-ui="label">Bg Color <input type="color" id="modal-bgcolor" value="' + escHtml(bgColor) + '" data-dirty="false" data-ui="color"></label>',
    '<label data-ui="label">Font Color <input type="color" id="modal-fontcolor" value="' + escHtml(fontColor) + '" data-dirty="false" data-ui="color"></label>',
    '</div>',
    '<label data-ui="field">Text size ' + fontSizeSelect(fontSize) + '</label>',
    '</fieldset>',
    buildGlassFields(block)
  ].join('\n');
}

/** A card's own glass: on, off or the dashboard's, with its own blur and frost. Empty = follows the dashboard. */
function buildGlassFields(block) {
  var own = cardGlass(Object.assign({}, block.config, block));
  var tab = currentTab();
  var look = effectiveAppearance(defaultLook, tab && !tab.controls ? tab.appearance : null);
  return [
    '<fieldset data-ui="section">',
    '<legend data-ui="legend">Glass</legend>',
    '<label data-ui="field">Glass effect <select id="modal-glass" data-ui="input">',
    '<option value=""' + (own.glass ? '' : ' selected') + '>Follow the dashboard (' + onOff(look.glassCards) + ')</option>',
    '<option value="on"' + (own.glass === 'on' ? ' selected' : '') + '>On</option>',
    '<option value="off"' + (own.glass === 'off' ? ' selected' : '') + '>Off</option>',
    '</select></label>',
    '<div data-ui="grid2">',
    '<label data-ui="label">Blur (px) <input type="number" id="modal-glassblur" min="0" max="40" step="1" data-ui="input" placeholder="' + escHtml(look.glassBlur) + '" value="' + (own.glassBlur === undefined ? '' : own.glassBlur) + '"></label>',
    '<label data-ui="label">Frost (%) <input type="number" id="modal-glassfrost" min="20" max="200" step="5" data-ui="input" placeholder="' + escHtml(look.glassFrost) + '" value="' + (own.glassFrost === undefined ? '' : own.glassFrost) + '"></label>',
    '</div>',
    '<p data-ui="help">Leave blur and frost empty to follow the dashboard. They show only where the card is glass.</p>',
    '</fieldset>'
  ].join('\n');
}

/** Flow Card: metrics object with dropdowns */
function buildFlowCardForm(block) {
  var cfg = block.config || {};
  var metrics = cfg.metrics || {};
  var slots = ['solar','battery_soc','battery_charge','battery_discharge','consumption','grid_import','grid_export'];
  var labels = {solar:'Solar',battery_soc:'Battery SoC',battery_charge:'Battery Charge',battery_discharge:'Battery Discharge',consumption:'Consumption',grid_import:'Grid Import',grid_export:'Grid Export'};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Metrics Map</legend>';
  for (var i = 0; i < slots.length; i++) {
    var s = slots[i];
    html += '<div data-ui="row">';
    html += '<span data-ui="row-label">' + labels[s] + '</span>';
    html += '<div data-ui="grow">' + metricSelect(metrics[s] || s, 'modal-metric-' + s) + '</div>';
    html += '</div>';
  }
  html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-showgauge"' + (cfg.showGauge !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-showgauge">Show solar gauge</label></span>';
  html += buildBreakdownFields(cfg);
  html += '</fieldset>';
  return html;
}

/**
 * Flow cards: show the parts behind a combined total (e.g. PV1 / PV2 behind
 * the solar total). Off by default, so the card shows only the total.
 */
function buildBreakdownFields(cfg) {
  var mode = cfg.breakdown === 'inline' || cfg.breakdown === 'hover' ? cfg.breakdown : 'off';
  var depth = cfg.breakdown_depth === 'all' ? 'all' : 'one';
  var opt = function(v, l, cur) { return '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + l + '</option>'; };
  var html = '<h4 class="ps-subhead">Parts of combined totals</h4><p data-ui="help">When a value is a combined metric, such as the solar total of several MPPTs or inverters, this can also list its parts. Off shows only the total.</p>';
  html += '<div data-ui="grid2"><label data-ui="field">Show parts <select id="modal-breakdown" data-ui="input">' + opt('off', 'Off', mode) + opt('inline', 'Under the value', mode) + opt('hover', 'Tap or hover', mode) + '</select></label>';
  html += '<label data-ui="field">Nested totals <select id="modal-breakdown-depth" data-ui="input">' + opt('one', 'First level only', depth) + opt('all', 'Every level', depth) + '</select></label></div>';
  return html;
}
function readBreakdownFields(config) {
  var m = document.getElementById('modal-breakdown'), d = document.getElementById('modal-breakdown-depth');
  if (!m) return;
  if (m.value === 'inline' || m.value === 'hover') config.breakdown = m.value; else delete config.breakdown;
  if (d && d.value === 'all') config.breakdown_depth = 'all'; else delete config.breakdown_depth;
}

/** One line of an on/off switch in a card form. */
function formToggle(id, label, checked) {
  return '<span class="toggle-wrap" data-ui="span"><label class="toggle-switch"><input type="checkbox" id="' + id + '"' + (checked ? ' checked' : '') + '><span class="slider"></span></label><label for="' + id + '">' + label + '</label></span>';
}

/**
 * A list of rows for Ring gauge rings, Battery readings and Status list rows. Each field is an input with data-k (its key),
 * so saving only has to read the rows' inputs. `spec`: { list, fields: [{ k, type, ph, options }], blank, max }.
 */
function buildRowList(spec, rows) {
  return '<div id="' + spec.list + '-rows" class="rl-rows" data-max="' + spec.max + '"></div>' +
    '<button type="button" id="' + spec.list + '-add" data-ui="add">+ Add row</button>' +
    '<script id="' + spec.list + '-data" type="application/json">' + JSON.stringify(rows || []).replace(/</g, '\\u003c') + '</script>';
}
function readRowList(listEl) {
  var out = [];
  listEl.querySelectorAll('.rl-row').forEach(function(row) {
    var o = {};
    row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
    out.push(o);
  });
  return out;
}
function renderRowList(container, spec) {
  var dataEl = container.querySelector('#' + spec.list + '-data');
  var rowsEl = container.querySelector('#' + spec.list + '-rows');
  if (!dataEl || !rowsEl) return;
  var rows = [];
  try { rows = JSON.parse(dataEl.textContent) || []; } catch(e) {}
  var html = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    html += '<div class="rl-row" data-ui="card grid2">';
    for (var f = 0; f < spec.fields.length; f++) {
      var fd = spec.fields[f], v = r[fd.k] == null ? '' : r[fd.k];
      if (fd.type === 'metric') {
        html += '<div data-ui="span">' + metricSelect(v, spec.list + '-metric-' + i).replace('<select ', '<select data-k="' + fd.k + '" ') + '</div>';
      } else if (fd.type === 'select') {
        html += '<select data-k="' + fd.k + '" data-ui="input">' + fd.options.map(function(o) { return '<option value="' + o[0] + '"' + (String(v) === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>';
      } else if (fd.type === 'color') {
        html += '<label data-ui="inline-label">' + fd.ph + ' <input type="color" data-k="' + fd.k + '" value="' + escHtml(v || fd.fallback || '#888888') + '" data-ui="swatch"></label>';
      } else {
        html += '<input type="' + fd.type + '" data-k="' + fd.k + '" value="' + escHtml(v) + '" placeholder="' + escHtml(fd.ph || '') + '" data-ui="input"' + (fd.type === 'number' ? ' step="any"' : '') + (fd.type === 'text' && fd.maxlength ? ' maxlength="' + fd.maxlength + '"' : '') + '>';
      }
    }
    html += '<button type="button" class="rl-remove row-remove-btn" data-idx="' + i + '" data-ui="span" aria-label="Remove row">✕ Remove</button></div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#' + spec.list + '-add');
  if (addBtn) {
    addBtn.disabled = rows.length >= spec.max;
    addBtn.onclick = function() {
      var cur = readRowList(rowsEl);
      if (cur.length >= spec.max) return;
      cur.push(JSON.parse(JSON.stringify(spec.blank)));
      dataEl.textContent = JSON.stringify(cur);
      renderRowList(container, spec);
    };
  }
  rowsEl.querySelectorAll('.rl-remove').forEach(function(btn) {
    btn.onclick = function() {
      var cur = readRowList(rowsEl);
      cur.splice(parseInt(btn.dataset.idx, 10), 1);
      dataEl.textContent = JSON.stringify(cur);
      renderRowList(container, spec);
    };
  });
}

var RING_SPEC = { list: 'rg', max: 3, blank: { label: '', metric: '', unit: '', min: 0, max: 100, color: '#22c55e' }, fields: [
  { k: 'label', type: 'text', ph: 'Label', maxlength: 30 }, { k: 'metric', type: 'metric' }, { k: 'unit', type: 'text', ph: 'Unit (empty: from the metric)', maxlength: 12 },
  { k: 'min', type: 'number', ph: 'Lowest' }, { k: 'max', type: 'number', ph: 'Highest' }, { k: 'color', type: 'color', ph: 'Colour' }] };
var CHIP_SPEC = { list: 'bc', max: 4, blank: { label: '', metric: '', unit: '', color: '' }, fields: [
  { k: 'label', type: 'text', ph: 'Label (e.g. Inside)', maxlength: 24 }, { k: 'metric', type: 'metric' }, { k: 'unit', type: 'text', ph: 'Unit (empty: from the metric)', maxlength: 12 },
  { k: 'color', type: 'text', ph: 'Dot colour #rrggbb (optional)', maxlength: 7 }] };
var STATUS_SPEC = { list: 'sl', max: 12, blank: { label: '', metric: '', unit: '', when: 'on', limit: 0, color: '' }, fields: [
  { k: 'label', type: 'text', ph: 'Label (e.g. Boiler)', maxlength: 40 }, { k: 'metric', type: 'metric' },
  { k: 'when', type: 'select', options: [['on', 'On when it says on, or is above 0'], ['above', 'On when above the limit'], ['below', 'On when below the limit']] },
  { k: 'limit', type: 'number', ph: 'Limit' }, { k: 'unit', type: 'text', ph: 'Unit (for the value)', maxlength: 12 },
  { k: 'color', type: 'text', ph: 'Dot colour #rrggbb (optional)', maxlength: 7 }] };

/** Ring gauge: its rings (the first two are read out in the middle), an optional icon and title. */
function buildRingGaugeForm(block) {
  var cfg = block.config || {};
  var rings = Array.isArray(cfg.rings) && cfg.rings.length ? cfg.rings : [
    { label: 'Production', metric: 'solar', unit: '', min: 0, max: 5000, color: '#f59e0b' }, { label: 'Consumption', metric: 'consumption', unit: '', min: 0, max: 5000, color: '#38bdf8' }];
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Rings</legend>';
  html += buildRowList(RING_SPEC, rings);
  html += '<p data-ui="help">The first ring is the outer one. Each fills from its lowest to its highest value. The first two are read out in the middle; a third is listed below the dial.</p></fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">Look</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-rg-title" value="' + escHtml(cfg.title || '') + '" placeholder="Empty for no title" data-ui="input"></label>';
  html += iconField('modal-rg-icon', 'Icon', cfg.icon || '', 'Above the first reading: an icon name, an emoji or an image address');
  html += formToggle('modal-rg-tracks', 'Show the empty ring behind each one', cfg.showTracks !== false);
  html += '</fieldset>';
  return html;
}

/** Battery: the charge and current metrics, the colour bands, and a row of small readings. */
function buildBatteryCardForm(block) {
  var cfg = block.config || {};
  var metrics = cfg.metrics || {};
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Metrics</legend>';
  html += '<div data-ui="row"><span data-ui="row-label">Charge (%)</span><div data-ui="grow">' + metricSelect(metrics.soc || 'battery_soc', 'modal-bc-soc') + '</div></div>';
  html += '<div data-ui="row"><span data-ui="row-label">Current (A)</span><div data-ui="grow">' + metricSelect(metrics.current || 'battery_current', 'modal-bc-current') + '</div></div>';
  html += formToggle('modal-bc-showcurrent', 'Show the current marker (charging above zero, discharging below)', cfg.showCurrent !== false);
  html += '<label data-ui="field">Marker range (A, either side of zero) <input type="number" id="modal-bc-currentmax" min="1" step="any" value="' + escHtml(cfg.currentMax == null ? 100 : cfg.currentMax) + '" data-ui="input"></label>';
  html += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Look</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-bc-title" value="' + escHtml(cfg.title === undefined ? 'Battery' : cfg.title) + '" placeholder="Empty for no title" data-ui="input"></label>';
  html += '<div data-ui="grid2"><label data-ui="label">Red at or below (%) <input type="number" id="modal-bc-low" min="0" max="100" value="' + escHtml(cfg.lowAt == null ? 20 : cfg.lowAt) + '" data-ui="input"></label>' +
    '<label data-ui="label">Amber at or below (%) <input type="number" id="modal-bc-warn" min="0" max="100" value="' + escHtml(cfg.warnAt == null ? 50 : cfg.warnAt) + '" data-ui="input"></label></div>';
  html += '<label data-ui="field">One fill colour instead (#rrggbb, empty for red, amber and green) <input type="text" id="modal-bc-fill" value="' + escHtml(cfg.fillColor || '') + '" maxlength="7" data-ui="input"></label>';
  html += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Small readings along the bottom</legend>';
  html += buildRowList(CHIP_SPEC, Array.isArray(cfg.chips) ? cfg.chips : []);
  html += '<p data-ui="help">For example the inside and outside temperature. Up to four.</p></fieldset>';
  return html;
}

/** Status list: a row per device, with the metric that says whether it is on. */
function buildStatusListForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Rows</legend>';
  html += buildRowList(STATUS_SPEC, Array.isArray(cfg.rows) ? cfg.rows : []);
  html += '<p data-ui="help">A row is on when its metric says on (or true, yes, active, running) or is above 0. Pick &ldquo;above the limit&rdquo; for a power reading, such as a load above 10 W.</p></fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">Look</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-sl-title" value="' + escHtml(cfg.title || '') + '" placeholder="Empty for no title" data-ui="input"></label>';
  html += formToggle('modal-sl-count', 'Show how many are on', cfg.showCount === true);
  html += formToggle('modal-sl-value', 'Show each row’s value', cfg.showValue === true);
  html += '<label data-ui="field">Dot colour while on (#rrggbb, empty for green) <input type="text" id="modal-sl-onc" value="' + escHtml(cfg.onColor || '') + '" maxlength="7" data-ui="input"></label>';
  html += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Words</legend>';
  html += '<label data-ui="field">Count line (use {on} and {total}) <input type="text" id="modal-sl-counttext" value="' + escHtml(cfg.countText || '') + '" placeholder="{on} of {total} on" maxlength="40" data-ui="input"></label>';
  html += '<div data-ui="grid2"><label data-ui="label">Word for on <input type="text" id="modal-sl-ontext" value="' + escHtml(cfg.onText || '') + '" placeholder="On" maxlength="16" data-ui="input"></label>' +
    '<label data-ui="label">Word for off <input type="text" id="modal-sl-offtext" value="' + escHtml(cfg.offText || '') + '" placeholder="Off" maxlength="16" data-ui="input"></label></div>';
  html += '<p data-ui="help">Used when a row shows only on or off. Leave empty for the English words; write your own for any language.</p></fieldset>';
  return html;
}

var EXTRA_SPEC = { list: 'xr', max: 3, blank: { metric: '', unit: '', signed: 'false' }, fields: [
  { k: 'metric', type: 'metric' }, { k: 'unit', type: 'text', ph: 'Unit (empty: from the metric)', maxlength: 12 },
  { k: 'signed', type: 'select', options: [['false', 'Show as it is'], ['true', 'Put a + before a positive value']] }] };
var HERO_STATE_SPEC = { list: 'hs', max: 8, blank: { metric: '', when: 'on', limit: 0, headline: '', pill: '', color: '' }, fields: [
  { k: 'metric', type: 'metric' },
  { k: 'when', type: 'select', options: [['on', 'When it says on, or is above 0'], ['above', 'When above the limit'], ['below', 'When below the limit']] },
  { k: 'limit', type: 'number', ph: 'Limit' }, { k: 'headline', type: 'text', ph: 'Headline', maxlength: 80 }, { k: 'pill', type: 'text', ph: 'Pill text', maxlength: 40 },
  { k: 'color', type: 'text', ph: 'Pill colour #rrggbb (optional)', maxlength: 7 }] };
var SPEED_STATUS_SPEC = { list: 'ss', max: 4, blank: { rule: 'near-peak', limit: 85, text: '', color: '' }, fields: [
  { k: 'rule', type: 'select', options: [['near-peak', 'Near today\u2019s peak (from this % of the peak)'], ['above', 'At or above this % of the highest'], ['below', 'Below this % of the highest'], ['always', 'Always (the fallback)']] },
  { k: 'limit', type: 'number', ph: '%' }, { k: 'text', type: 'text', ph: 'Words', maxlength: 60 }, { k: 'color', type: 'text', ph: 'Colour #rrggbb (optional)', maxlength: 7 }] };
var FLOWROW_SPEC = { list: 'fr', max: 8, blank: { label: '', metric: '', unit: '', color: '', sign: 'any', max: '' }, fields: [
  { k: 'label', type: 'text', ph: 'Label (e.g. Home)', maxlength: 40 }, { k: 'metric', type: 'metric' },
  { k: 'sign', type: 'select', options: [['any', 'Count both directions'], ['positive', 'Count only positive values'], ['negative', 'Count only negative values']] },
  { k: 'max', type: 'number', ph: 'Highest (empty: compare the rows)' }, { k: 'unit', type: 'text', ph: 'Unit (empty: from the metric)', maxlength: 12 },
  { k: 'color', type: 'text', ph: 'Bar colour #rrggbb (optional)', maxlength: 7 }] };

var DEVICE_STATUS_SPEC = { list: 'dst', max: 6, blank: { metric: '', when: 'on', limit: 0, text: '', color: '' }, fields: [
  { k: 'metric', type: 'metric' },
  { k: 'when', type: 'select', options: [['on', 'When it says on, or is above 0'], ['above', 'When above the limit'], ['below', 'When below the limit']] },
  { k: 'limit', type: 'number', ph: 'Limit' }, { k: 'text', type: 'text', ph: 'Pill text (e.g. Discharging {value})', maxlength: 60 },
  { k: 'color', type: 'text', ph: 'Pill colour #rrggbb (optional)', maxlength: 7 }] };
var DEVICE_STAT_SPEC = { list: 'dsx', max: 3, blank: { label: '', metric: '', unit: '', decimals: '' }, fields: [
  { k: 'label', type: 'text', ph: 'Label (e.g. Volts)', maxlength: 24 }, { k: 'metric', type: 'metric' },
  { k: 'unit', type: 'text', ph: 'Unit (empty: from the metric)', maxlength: 12 }, { k: 'decimals', type: 'number', ph: 'Decimals (empty: automatic)' }] };
var DEVICE_ROW_SPEC = { list: 'drw', max: 6, blank: { label: '', metric: '', unit: '', decimals: '', color: '', signed: 'false' }, fields: [
  { k: 'label', type: 'text', ph: 'Label (e.g. From grid)', maxlength: 40 }, { k: 'metric', type: 'metric' },
  { k: 'unit', type: 'text', ph: 'Unit (empty: from the metric)', maxlength: 12 }, { k: 'decimals', type: 'number', ph: 'Decimals (empty: automatic)' },
  { k: 'color', type: 'text', ph: 'Label colour #rrggbb (optional)', maxlength: 7 },
  { k: 'signed', type: 'select', options: [['false', 'Show as it is'], ['true', 'Put a + before a positive value']] }] };

/** The extra readings {a}, {b}, {c} that a card's words can use. */
function buildExtrasSection(cfg) {
  return '<fieldset data-ui="section"><legend data-ui="legend">Extra readings for the words</legend>' +
    buildRowList(EXTRA_SPEC, Array.isArray(cfg.extras) ? cfg.extras : []) +
    '<p data-ui="help">The first is {a}, the second {b}, the third {c}. Use them in the words above, for example &ldquo;All {a} panels producing&rdquo;. A text metric works too.</p></fieldset>';
}
function textSetting(id, label, value, placeholder, maxlength) {
  return '<label data-ui="field">' + label + ' <input type="text" id="' + id + '" value="' + escHtml(value || '') + '" placeholder="' + escHtml(placeholder || '') + '"' + (maxlength ? ' maxlength="' + maxlength + '"' : '') + ' data-ui="input"></label>';
}
function numberSetting(id, label, value, placeholder) {
  return '<label data-ui="field">' + label + ' <input type="number" step="any" id="' + id + '" value="' + escHtml(value == null ? '' : value) + '" placeholder="' + escHtml(placeholder || '') + '" data-ui="input"></label>';
}
/** System hero: the picture, the title, and the states (a rule, a headline and a pill each; the first true one wins). */
function buildSystemHeroForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section"><legend data-ui="legend">States</legend>';
  html += buildRowList(HERO_STATE_SPEC, Array.isArray(cfg.states) ? cfg.states : []);
  html += '<p data-ui="help">The first row whose rule is true sets the headline and the pill. A row with no metric always applies, so put it last as the fallback.</p></fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">Look</legend>';
  html += textSetting('modal-sh-title', 'Title', cfg.title, 'Empty for no title', 40);
  html += textSetting('modal-sh-image', 'Picture (web address, or a path starting with /)', cfg.image, 'https://... or /uploads/house.png');
  html += '<label data-ui="field">Layout <select id="modal-sh-layout" data-ui="input"><option value="stacked"' + (cfg.layout === 'side' ? '' : ' selected') + '>Picture under the words</option><option value="side"' + (cfg.layout === 'side' ? ' selected' : '') + '>Picture beside the words</option></select></label>';
  html += '</fieldset>';
  return html + buildExtrasSection(cfg);
}

/** Speedometer: the metric, its range, the peak for the tag, and the words. */
function buildSpeedometerForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Reading</legend>';
  html += '<div data-ui="row"><span data-ui="row-label">Metric</span><div data-ui="grow">' + metricSelect(cfg.metric || 'solar', 'modal-sp-metric') + '</div></div>';
  html += textSetting('modal-sp-unit', 'Unit (empty: from the metric)', cfg.unit, '', 12);
  html += numberSetting('modal-sp-decimals', 'Decimals (0 to 3, empty for automatic)', cfg.decimals, 'auto');
  html += '<div data-ui="grid2">' + numberSetting('modal-sp-min', 'Lowest', cfg.min == null ? 0 : cfg.min).replace('data-ui="field"', 'data-ui="label"') +
    numberSetting('modal-sp-max', 'Highest', cfg.max == null ? 5000 : cfg.max).replace('data-ui="field"', 'data-ui="label"') + '</div>';
  html += '<div data-ui="row"><span data-ui="row-label">Highest from a metric (optional)</span><div data-ui="grow">' + metricSelect(cfg.maxMetric || '', 'modal-sp-maxmetric') + '</div></div>';
  html += '<p data-ui="help">A metric for the highest value, such as the system size, replaces the number while it has a reading.</p></fieldset>';
  var statuses = Array.isArray(cfg.statuses) && cfg.statuses.length ? cfg.statuses : (cfg.nearText ? [{ rule: 'near-peak', limit: cfg.nearPct == null ? 85 : cfg.nearPct, text: cfg.nearText, color: '' }] : []);
  html += '<fieldset data-ui="section"><legend data-ui="legend">Status (plain text at the top right)</legend>';
  html += '<div data-ui="row"><span data-ui="row-label">Today&rsquo;s peak (a metric)</span><div data-ui="grow">' + metricSelect(cfg.peakMetric || '', 'modal-sp-peakmetric') + '</div></div>';
  html += buildRowList(SPEED_STATUS_SPEC, statuses);
  html += '<p data-ui="help">The first row whose rule is true is shown, so it can say &ldquo;Near today&rsquo;s peak&rdquo; at that moment and something else the rest of the day. Put an &ldquo;Always&rdquo; row last as the fallback. The words can hold {value}, {max}, {peak}, {pct} and {a}, {b}, {c}. For the peak use a metric that holds today&rsquo;s highest value, such as a &ldquo;Highest today&rdquo; combined metric.</p></fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">Look and words</legend>';
  html += textSetting('modal-sp-title', 'Title', cfg.title, 'Empty for no title', 60);
  html += textSetting('modal-sp-color', 'Dial colour (#rrggbb, empty for solar)', cfg.color, '', 7);
  html += textSetting('modal-sp-of', 'Word between the value and the highest', cfg.ofText, 'of', 16);
  html += textSetting('modal-sp-caption', 'Line under the dial', cfg.caption, 'e.g. Peaks at {a} · {pct}% of system size', 120);
  html += '<p data-ui="help">In the line you can use {value}, {max}, {peak}, {pct} and {a}, {b}, {c}.</p></fieldset>';
  return html + buildExtrasSection(cfg);
}

/** Flow rows: a row per destination with a bar, and the word for a row that is not flowing. */
function buildFlowRowsForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Rows</legend>';
  html += buildRowList(FLOWROW_SPEC, Array.isArray(cfg.rows) ? cfg.rows : []);
  html += '<p data-ui="help">A bar fills against the row&rsquo;s own highest value, or against the largest row when that is empty. Pick &ldquo;only positive&rdquo; or &ldquo;only negative&rdquo; to follow one direction of a reading that goes both ways, such as battery power.</p></fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">Look and words</legend>';
  html += textSetting('modal-fr-title', 'Title', cfg.title, 'Empty for no title', 60);
  html += formToggle('modal-fr-bars', 'Show the bars', cfg.showBars !== false);
  html += numberSetting('modal-fr-decimals', 'Decimals (0 to 3, empty for automatic)', cfg.decimals, 'auto');
  html += numberSetting('modal-fr-idle', 'A row below this shows the idle word (W for power readings)', cfg.idleBelow == null ? 10 : cfg.idleBelow);
  html += textSetting('modal-fr-idletext', 'Idle word', cfg.idleText, 'Idle', 16);
  html += '</fieldset>';
  return html;
}

/** Device card: header, the big value and its pill, an optional bar, up to three small readings, and rows. Every part is optional. */
function buildDeviceCardForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Header</legend>';
  html += textSetting('modal-dv-title', 'Title', cfg.title, 'e.g. MultiPlus-II', 60);
  html += textSetting('modal-dv-subtitle', 'Subtitle', cfg.subtitle, 'e.g. Inverting', 80);
  html += textSetting('modal-dv-icon', 'Picture or icon (web address, a path starting with /, an mdi: name or an emoji)', cfg.icon, 'https://... or /uploads/inverter.png', 500);
  html += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Value</legend>';
  html += '<div data-ui="row"><span data-ui="row-label">Metric (empty for no big value)</span><div data-ui="grow">' + metricSelect(cfg.metric || '', 'modal-dv-metric') + '</div></div>';
  html += '<div data-ui="grid2">' + textSetting('modal-dv-prefix', 'Before the value (e.g. a currency)', cfg.prefix, '', 8).replace('data-ui="field"', 'data-ui="label"') +
    textSetting('modal-dv-unit', 'Unit (empty: from the metric)', cfg.unit, '', 12).replace('data-ui="field"', 'data-ui="label"') + '</div>';
  html += numberSetting('modal-dv-decimals', 'Decimals (0 to 3, empty for automatic)', cfg.decimals, 'auto');
  html += textSetting('modal-dv-note', 'Line under the value', cfg.note, 'e.g. {a} today', 120);
  html += '<p data-ui="help">In words you can use {value}, {max}, {pct} and {a}, {b}, {c}.</p></fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">Status pill</legend>';
  html += buildRowList(DEVICE_STATUS_SPEC, Array.isArray(cfg.statuses) ? cfg.statuses : []);
  html += '<p data-ui="help">The first row whose rule is true sets the pill. A row with no metric always applies, so put it last as the fallback.</p></fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">Bar</legend>';
  html += formToggle('modal-dv-showbar', 'Show a bar', cfg.showBar === true);
  html += '<div data-ui="row"><span data-ui="row-label">Bar follows (empty: the value)</span><div data-ui="grow">' + metricSelect(cfg.barMetric || '', 'modal-dv-barmetric') + '</div></div>';
  html += '<div data-ui="grid2">' + numberSetting('modal-dv-min', 'Empty at', cfg.min == null ? 0 : cfg.min).replace('data-ui="field"', 'data-ui="label"') +
    numberSetting('modal-dv-max', 'Full at', cfg.max == null ? 100 : cfg.max).replace('data-ui="field"', 'data-ui="label"') + '</div>';
  html += '<div data-ui="row"><span data-ui="row-label">Full at a metric (optional)</span><div data-ui="grow">' + metricSelect(cfg.maxMetric || '', 'modal-dv-maxmetric') + '</div></div>';
  html += textSetting('modal-dv-color', 'Bar colour (#rrggbb, empty for solar)', cfg.color, '', 7);
  html += '<div data-ui="grid2">' + numberSetting('modal-dv-low', 'Red at or below (% of the bar)', cfg.lowAt, 'off').replace('data-ui="field"', 'data-ui="label"') +
    numberSetting('modal-dv-warn', 'Amber at or below (%)', cfg.warnAt, 'off').replace('data-ui="field"', 'data-ui="label"') + '</div>';
  html += textSetting('modal-dv-caption', 'Caption under the bar', cfg.barCaption, 'e.g. {pct}% of capacity', 120);
  html += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Small readings (up to three, side by side)</legend>';
  html += buildRowList(DEVICE_STAT_SPEC, Array.isArray(cfg.stats) ? cfg.stats : []);
  html += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Rows (label and value)</legend>';
  html += buildRowList(DEVICE_ROW_SPEC, Array.isArray(cfg.rows) ? cfg.rows : []);
  html += '</fieldset>';
  return html + buildExtrasSection(cfg);
}

/** Meter card: the value, the bar and its target, and two lines of words. */
function buildMeterCardForm(block) {
  var cfg = block.config || {};
  var notes = Array.isArray(cfg.notes) ? cfg.notes : [];
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Value</legend>';
  html += '<div data-ui="row"><span data-ui="row-label">Metric</span><div data-ui="grow">' + metricSelect(cfg.metric || 'daily_solar', 'modal-mt-metric') + '</div></div>';
  html += '<div data-ui="grid2">' + textSetting('modal-mt-prefix', 'Before the value (e.g. a currency)', cfg.prefix, '', 8).replace('data-ui="field"', 'data-ui="label"') +
    textSetting('modal-mt-unit', 'Unit (empty: from the metric)', cfg.unit, '', 12).replace('data-ui="field"', 'data-ui="label"') + '</div>';
  html += numberSetting('modal-mt-decimals', 'Decimals (0 to 3, empty for automatic)', cfg.decimals, 'auto');
  html += textSetting('modal-mt-label', 'Label', cfg.label, 'e.g. Made today', 40);
  html += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Bar</legend>';
  html += '<div data-ui="row"><span data-ui="row-label">Bar follows (empty: the value)</span><div data-ui="grow">' + metricSelect(cfg.barMetric || '', 'modal-mt-barmetric') + '</div></div>';
  html += '<div data-ui="grid2">' + numberSetting('modal-mt-min', 'Empty at', cfg.min == null ? 0 : cfg.min).replace('data-ui="field"', 'data-ui="label"') +
    numberSetting('modal-mt-max', 'Full at', cfg.max == null ? 100 : cfg.max).replace('data-ui="field"', 'data-ui="label"') + '</div>';
  html += '<div data-ui="row"><span data-ui="row-label">Full at a metric (optional)</span><div data-ui="grow">' + metricSelect(cfg.maxMetric || '', 'modal-mt-maxmetric') + '</div></div>';
  html += numberSetting('modal-mt-segments', 'Segments (0 for one continuous bar)', cfg.segments == null ? 12 : cfg.segments);
  html += textSetting('modal-mt-color', 'Bar colour (#rrggbb, empty for solar)', cfg.color, '', 7);
  html += '<div data-ui="grid2">' + numberSetting('modal-mt-low', 'Red at or below (% of the bar)', cfg.lowAt, 'off').replace('data-ui="field"', 'data-ui="label"') +
    numberSetting('modal-mt-warn', 'Amber at or below (%)', cfg.warnAt, 'off').replace('data-ui="field"', 'data-ui="label"') + '</div>';
  html += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Lines under the bar</legend>';
  html += textSetting('modal-mt-note0', 'First line', notes[0], 'e.g. ~{max} expected today', 120);
  html += textSetting('modal-mt-note1', 'Second line', notes[1], '', 120);
  html += '<p data-ui="help">In a line you can use {value}, {max}, {pct} (how full the bar is) and {a}, {b}, {c}.</p></fieldset>';
  return html + buildExtrasSection(cfg);
}

var PREPAID_WORDS = [['left', 'Under the balance', 'kWh left'], ['daysText', 'Days left line (use {days}, {avg}, {date})', '≈ {days} days at {avg} kWh a day · empty about {date}'],
  ['outText', 'When out of units', 'Out of units'], ['startText', 'Before the first balance is entered', 'Enter what the meter shows to start counting.'],
  ['recharge', 'Record recharge button', 'Record recharge'], ['correct', 'Correct balance button', 'Correct balance'], ['undo', 'Undo button', 'Undo last'],
  ['factUsedToday', 'Fact: used today', 'Used today'], ['factAvg', 'Fact: average a day', 'Average a day'], ['factSince', 'Fact: used since recharge', 'Used since recharge'],
  ['factPrice', 'Fact: last recharge price', 'Last recharge price'], ['hiddenText', 'When the balance is private', 'Sign in to see the balance.'],
  ['offText', 'When tracking is off', 'Prepaid meter tracking is off. Switch it on in Settings.']];

/** Prepaid meter card: the look and the words; tracking itself is switched on in Settings. */
function buildPrepaidMeterForm(block) {
  var cfg = block.config || {};
  var words = cfg.words || {};
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Look</legend>';
  html += textSetting('modal-pm-title', 'Title', cfg.title === undefined ? 'Prepaid meter' : cfg.title, 'Empty for no title', 60);
  html += formToggle('modal-pm-facts', 'Show the facts (used today, average, used since recharge, last price)', cfg.showFacts !== false);
  html += formToggle('modal-pm-history', 'Show the latest entries (signed in only)', cfg.showHistory === true);
  html += numberSetting('modal-pm-segments', 'Segments (0 for one continuous bar)', cfg.segments == null ? 12 : cfg.segments);
  html += numberSetting('modal-pm-decimals', 'Decimals (0 to 3, empty for automatic)', cfg.decimals, 'auto');
  html += '<p data-ui="help">Tracking is switched on, and the warning levels and who can see the balance are set, in Settings → Prepaid meter. The card shows a note until then.</p></fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">Words</legend>';
  PREPAID_WORDS.forEach(function(w) { html += textSetting('modal-pm-w-' + w[0], w[1], words[w[0]], w[2], 120); });
  html += '<p data-ui="help">Leave a word empty for the English one; write your own for any language.</p></fieldset>';
  return html;
}

/** Power flow: what feeds each node, and which of the optional sources and destinations may appear (when active). */
function buildPowerFlowForm(block) {
  var cfg = block.config || {};
  var metrics = cfg.metrics || {};
  var slots = ['solar','consumption','battery_charge','battery_discharge','battery_soc','grid_import','grid_export','generator'];
  var labels = {solar:'Solar',consumption:'Home',battery_charge:'Battery Charge',battery_discharge:'Battery Discharge',battery_soc:'Battery SoC',grid_import:'Grid Import',grid_export:'Grid Export',generator:'Generator'};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Metrics Map</legend>';
  for (var i = 0; i < slots.length; i++) {
    var s = slots[i];
    html += '<div data-ui="row">';
    html += '<span data-ui="row-label">' + labels[s] + '</span>';
    html += '<div data-ui="grow">' + metricSelect(metrics[s] || s, 'modal-metric-' + s) + '</div>';
    html += '</div>';
  }
  html += '</fieldset>';
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">What appears</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-pf-title" value="' + escHtml(cfg.title === undefined ? 'Power flow' : cfg.title) + '" placeholder="Empty for no title" data-ui="input"></label>';
  var toggles = [['modal-pf-grid', 'Grid as a source, while it imports', cfg.showGridSource !== false], ['modal-pf-generator', 'Generator as a source, while it runs', cfg.showGenerator !== false],
    ['modal-pf-battery', 'Battery as a source, while it discharges', cfg.showBatterySource !== false], ['modal-pf-export', 'Grid as a destination, while it exports', cfg.showGridExport !== false]];
  for (var t = 0; t < toggles.length; t++) {
    html += '<span class="toggle-wrap" data-ui="span"><label class="toggle-switch"><input type="checkbox" id="' + toggles[t][0] + '"' + (toggles[t][2] ? ' checked' : '') + '><span class="slider"></span></label><label for="' + toggles[t][0] + '">' + toggles[t][1] + '</label></span>';
  }
  html += '<p data-ui="help">Solar and Home are always shown. The others appear only while they are active, and never if their metric is not reported.</p>';
  html += '</fieldset>';
  return html;
}

/** System Topology (flow-card-2) / Flow Card Square / Flow Card Square 2: same metrics shape */
function buildSystemTopologyForm(block) {
  var cfg = block.config || {};
  var metrics = cfg.metrics || {};
  var slots = ['solar','grid_import','battery_charge','battery_soc','consumption','battery_discharge','grid_export'];
  var labels = {solar:'Solar',grid_import:'Grid Import',battery_charge:'Battery Charge',battery_soc:'Battery SoC',consumption:'Consumption',battery_discharge:'Battery Discharge',grid_export:'Grid Export'};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Metrics Map</legend>';
  for (var i = 0; i < slots.length; i++) {
    var s = slots[i];
    html += '<div data-ui="row">';
    html += '<span data-ui="row-label">' + labels[s] + '</span>';
    html += '<div data-ui="grow">' + metricSelect(metrics[s] || s, 'modal-metric-' + s) + '</div>';
    html += '</div>';
  }
  html += '<label data-ui="field">Inverter Image URL <input type="text" id="modal-inverter-image" value="' + escHtml(cfg.inverter_image || '') + '" placeholder="https://..." data-ui="input"></label>';
  if (block.type === 'flow-card-2') html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-daily-energy"' + (cfg.show_daily_energy === false ? '' : ' checked') + '><span class="slider"></span></label><label for="modal-daily-energy">Show today\'s energy (kWh)</label></span>';
  html += buildBreakdownFields(cfg);
  html += '</fieldset>';
  return html;
}

/** Multi-Value Card: metrics array */
function buildMultiValueForm(block) {
  var cfg = block.config || {};
  var metrics = cfg.metrics || [];
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Metrics Array</legend>';
  html += '<div id="mv-rows"></div>';
  html += '<button type="button" id="mv-add-row" data-ui="add">+ Add Row</button>';
  html += '</fieldset>';
  html += '<script id="mv-data" type="application/json">' + JSON.stringify(metrics).replace(/</g, '\\u003c') + '</script>';
  return html;
}

function renderMultiValueRows(container) {
  var dataEl = container.querySelector('#mv-data');
  var rows = [];
  try { rows = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#mv-rows');
  if (!rowsEl) return;
  ensureIconNames();
  var html = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    html += '<div class="mv-row" data-ui="list-row">';
    html += '<input type="text" class="mv-icon" value="' + escHtml(r.icon || '') + '" placeholder="Icon" title="An icon name like mdi:solar-power (pick from the list), an image address or path, or an emoji" list="bc-icon-names" autocomplete="off" data-ui="input unit">';
    html += '<input type="text" class="mv-label" value="' + escHtml(r.label || '') + '" placeholder="Label" data-ui="input grow">';
    html += metricSelect(r.metric || '', 'mv-metric-' + i);
    html += '<input type="text" class="mv-unit" value="' + escHtml(r.unit || '') + '" placeholder="Unit" data-ui="input unit">';
    html += '<button type="button" class="mv-remove row-remove-btn" data-idx="' + i + '" aria-label="Remove row">✕</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  // Add row handler
  var addBtn = container.querySelector('#mv-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ label: '', metric: '', unit: '' });
      dataEl.textContent = JSON.stringify(current);
      renderMultiValueRows(container);
    };
  }
  // Remove handlers
  container.querySelectorAll('.mv-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderMultiValueRows(container);
    };
  });
}

/** Bar Gauge: metrics array with min/max/color/gradient */
/** Orientation and bar ends, shared by the two bar gauge cards (see components/barGaugeLook.js). */
function buildBarGaugeLookFields(cfg) {
  var look = barGaugeLook(cfg);
  return [
    '<fieldset data-ui="section">',
    '<legend data-ui="legend">Bars</legend>',
    '<div data-ui="grid2">',
    '<label data-ui="label">Orientation <select id="modal-bargauge-orientation" data-ui="input">',
    '<option value="horizontal"' + (look.vertical ? '' : ' selected') + '>Horizontal (rows)</option>',
    '<option value="vertical"' + (look.vertical ? ' selected' : '') + '>Vertical (columns)</option>',
    '</select></label>',
    '<label data-ui="label">Bar ends <select id="modal-bargauge-ends" data-ui="input">',
    '<option value=""' + (look.ends ? '' : ' selected') + '>Default</option>',
    '<option value="rounded"' + (look.ends === 'rounded' ? ' selected' : '') + '>Rounded</option>',
    '<option value="square"' + (look.ends === 'square' ? ' selected' : '') + '>Square</option>',
    '</select></label>',
    '</div>',
    '</fieldset>'
  ].join('\n');
}

/** Save them on the card's config; the default (horizontal, default ends) is left out. */
function readBarGaugeLook(config) {
  var vertical = document.getElementById('modal-bargauge-orientation')?.value === 'vertical';
  var ends = document.getElementById('modal-bargauge-ends')?.value;
  if (vertical) config.orientation = 'vertical'; else delete config.orientation;
  if (ends === 'rounded' || ends === 'square') config.barEnds = ends; else delete config.barEnds;
}

function buildBarGaugeForm(block) {
  var cfg = block.config || {};
  var metrics = cfg.metrics || [];
  var html = buildBarGaugeLookFields(cfg);
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Metrics Array</legend>';
  html += '<div id="bg-rows"></div>';
  html += '<button type="button" id="bg-add-row" data-ui="add">+ Add Row</button>';
  html += '</fieldset>';
  html += '<script id="bg-data" type="application/json">' + JSON.stringify(metrics).replace(/</g, '\\u003c') + '</script>';
  return html;
}

function renderBarGaugeRows(container) {
  var dataEl = container.querySelector('#bg-data');
  var rows = [];
  try { rows = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#bg-rows');
  if (!rowsEl) return;
  var html = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    html += '<div class="bg-row" data-ui="card grid2">';
    html += '<input type="text" class="bg-label" value="' + escHtml(r.label || '') + '" placeholder="Label" data-ui="input span">';
    html += '<div data-ui="span flex">';
    html += metricSelect(r.metric || '', 'bg-metric-' + i);
    html += '<input type="text" class="bg-unit" value="' + escHtml(r.unit || '') + '" placeholder="Unit" data-ui="input unit">';
    html += '</div>';
    html += '<input type="number" class="bg-min" value="' + escHtml(r.min ?? 0) + '" placeholder="Min" data-ui="input">';
    html += '<input type="number" class="bg-max" value="' + escHtml(r.max ?? 100) + '" placeholder="Max" data-ui="input">';
    html += '<label data-ui="inline-label">Color <input type="color" class="bg-color" value="' + escHtml(r.color || '') + '" data-ui="swatch"></label>';
    html += '<label data-ui="inline-label">Grad <input type="text" class="bg-gradient" value="' + escHtml(r.gradient || '') + '" placeholder="#f00,#0f0" data-ui="input"></label>';
    html += '<button type="button" class="bg-remove row-remove-btn" data-idx="' + i + '" data-ui="span" aria-label="Remove row">✕ Remove</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#bg-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ label: '', metric: '', unit: '', min: 0, max: 100, color: '', gradient: '' });
      dataEl.textContent = JSON.stringify(current);
      renderBarGaugeRows(container);
    };
  }
  container.querySelectorAll('.bg-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderBarGaugeRows(container);
    };
  });
}

/** Bar Gauge Retro: same as bar gauge + segments */
function buildBarGaugeRetroForm(block) {
  var cfg = block.config || {};
  var metrics = cfg.metrics || [];
  var html = buildBarGaugeLookFields(cfg);
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Metrics Array</legend>';
  html += '<div id="bgr-rows"></div>';
  html += '<button type="button" id="bgr-add-row" data-ui="add">+ Add Row</button>';
  html += '</fieldset>';
  html += '<script id="bgr-data" type="application/json">' + JSON.stringify(metrics).replace(/</g, '\\u003c') + '</script>';
  return html;
}

function renderBarGaugeRetroRows(container) {
  var dataEl = container.querySelector('#bgr-data');
  var rows = [];
  try { rows = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#bgr-rows');
  if (!rowsEl) return;
  var html = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    html += '<div class="bgr-row" data-ui="card grid3">';
    html += '<input type="text" class="bgr-label" value="' + escHtml(r.label || '') + '" placeholder="Label" data-ui="input span">';
    html += '<div data-ui="span flex">';
    html += metricSelect(r.metric || '', 'bgr-metric-' + i);
    html += '<input type="text" class="bgr-unit" value="' + escHtml(r.unit || '') + '" placeholder="Unit" data-ui="input unit">';
    html += '</div>';
    html += '<input type="number" class="bgr-min" value="' + escHtml(r.min ?? 0) + '" placeholder="Min" data-ui="input">';
    html += '<input type="number" class="bgr-max" value="' + escHtml(r.max ?? 100) + '" placeholder="Max" data-ui="input">';
    html += '<input type="number" class="bgr-segments" value="' + escHtml(r.segments || 10) + '" placeholder="Segments" data-ui="input">';
    html += '<label data-ui="inline-label"><span class="ed-visually-hidden">Color</span><input type="color" class="bgr-color" value="' + escHtml(r.color || '') + '" data-ui="swatch"></label>';
    html += '<label data-ui="inline-label">Grad <input type="text" class="bgr-gradient" value="' + escHtml(r.gradient || '') + '" placeholder="#f00,#0f0" data-ui="input"></label>';
    html += '<button type="button" class="bgr-remove row-remove-btn" data-idx="' + i + '" data-ui="span" aria-label="Remove row">✕ Remove</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#bgr-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ label: '', metric: '', unit: '', min: 0, max: 100, color: '', gradient: '', segments: 10 });
      dataEl.textContent = JSON.stringify(current);
      renderBarGaugeRetroRows(container);
    };
  }
  container.querySelectorAll('.bgr-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderBarGaugeRetroRows(container);
    };
  });
}

/** Bar Single: one metric, history-backed vertical bars, banded colors */
var BAR_SINGLE_WARM = ['#a8a29e', '#f59e0b', '#b45309', '#166534'];
function buildBarSingleForm(block) {
  var cfg = block.config || {};
  var range = cfg.range || '24h';
  var bucket = cfg.bucket || '1h';
  // 'auto' resolves to the component default band mode (see normalizeBarConfig in barSingleCard.js).
  var bandMode = cfg.bandMode === 'fixed' ? 'fixed' : 'auto';
  var bands = cfg.bands || [];
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Bar Single</legend>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Metric</span>';
  html += '<div data-ui="grow">' + metricSelect(cfg.metric || '', 'modal-bar-metric') + '</div>';
  html += '</div>';
  html += '<div data-ui="grid3">';
  html += '<label data-ui="label">Range <select id="modal-bar-range" data-ui="input">'
    + '<option value="24h"' + (range === '24h' ? ' selected' : '') + '>24h</option>'
    + '<option value="7d"' + (range === '7d' ? ' selected' : '') + '>7d</option></select></label>';
  html += '<label data-ui="label">Bucket <select id="modal-bar-bucket" data-ui="input">'
    + '<option value="15m"' + (bucket === '15m' ? ' selected' : '') + '>15m</option>'
    + '<option value="1h"' + (bucket === '1h' ? ' selected' : '') + '>1h</option>'
    + '<option value="1d"' + (bucket === '1d' ? ' selected' : '') + '>1d</option></select></label>';
  html += '<label data-ui="label">Bands <select id="modal-bar-bandmode" data-ui="input">'
    + '<option value="auto"' + (bandMode === 'auto' ? ' selected' : '') + '>Auto</option>'
    + '<option value="fixed"' + (bandMode === 'fixed' ? ' selected' : '') + '>Fixed</option></select></label>';
  html += '</div></fieldset>';
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Bands</legend>';
  html += '<div id="bar-bands-rows"></div>';
  html += '<button type="button" id="bar-bands-add-row" data-ui="add">+ Add Band</button>';
  html += '</fieldset>';
  html += '<script id="bar-bands-data" type="application/json">' + JSON.stringify(bands).replace(/</g, '\\u003c') + '</script>';
  return html;
}

function renderBarSingleRows(container) {
  var dataEl = container.querySelector('#bar-bands-data');
  var rows = [];
  try { rows = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#bar-bands-rows');
  if (!rowsEl) return;
  var html = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    html += '<div class="bar-band-row" data-ui="list-row">';
    html += '<input type="number" step="any" class="bar-band-to" value="' + escHtml(r.to ?? '') + '" placeholder="Up to" title="Values at or below this threshold use this color" data-ui="input grow">';
    html += '<label data-ui="inline-label">Color <input type="color" class="bar-band-color" value="' + escHtml(r.color || BAR_SINGLE_WARM[i % BAR_SINGLE_WARM.length]) + '" data-ui="swatch"></label>';
    html += '<button type="button" class="bar-band-remove row-remove-btn" data-idx="' + i + '" aria-label="Remove band">X</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#bar-bands-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ to: '', color: BAR_SINGLE_WARM[current.length % BAR_SINGLE_WARM.length] });
      dataEl.textContent = JSON.stringify(current);
      renderBarSingleRows(container);
    };
  }
  container.querySelectorAll('.bar-band-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderBarSingleRows(container);
    };
  });
}

/** Bar Stacked: N series (label+metric+color), shared range/bucket/agg */
var BAR_STACKED_WARM = ['#a8a29e', '#f59e0b', '#b45309', '#166534'];
function buildBarStackedForm(block) {
  var cfg = block.config || {};
  var range = cfg.range || '24h';
  var bucket = cfg.bucket || '1h';
  var agg = cfg.agg || 'avg';
  var metrics = cfg.metrics || [];
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Bar Stacked</legend>';
  html += '<div data-ui="grid3">';
  html += '<label data-ui="label">Range <select id="modal-bs-range" data-ui="input">'
    + '<option value="24h"' + (range === '24h' ? ' selected' : '') + '>24h</option>'
    + '<option value="7d"' + (range === '7d' ? ' selected' : '') + '>7d</option></select></label>';
  html += '<label data-ui="label">Bucket <select id="modal-bs-bucket" data-ui="input">'
    + '<option value="15m"' + (bucket === '15m' ? ' selected' : '') + '>15m</option>'
    + '<option value="1h"' + (bucket === '1h' ? ' selected' : '') + '>1h</option>'
    + '<option value="1d"' + (bucket === '1d' ? ' selected' : '') + '>1d</option></select></label>';
  html += '<label data-ui="label">Agg <select id="modal-bs-agg" data-ui="input">'
    + '<option value="avg"' + (agg === 'avg' ? ' selected' : '') + '>avg</option>'
    + '<option value="sum"' + (agg === 'sum' ? ' selected' : '') + '>sum</option>'
    + '<option value="min"' + (agg === 'min' ? ' selected' : '') + '>min</option>'
    + '<option value="max"' + (agg === 'max' ? ' selected' : '') + '>max</option>'
    + '<option value="last"' + (agg === 'last' ? ' selected' : '') + '>last</option></select></label>';
  html += '</div></fieldset>';
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Series</legend>';
  html += '<div id="bs-rows"></div>';
  html += '<button type="button" id="bs-add-row" data-ui="add">+ Add Series</button>';
  html += '</fieldset>';
  html += '<script id="bs-data" type="application/json">' + JSON.stringify(metrics).replace(/</g, '\\u003c') + '</script>';
  return html;
}

function renderBarStackedRows(container) {
  var dataEl = container.querySelector('#bs-data');
  var rows = [];
  try { rows = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#bs-rows');
  if (!rowsEl) return;
  var html = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    html += '<div class="bs-row" data-ui="card grid2">';
    html += '<input type="text" class="bs-label" value="' + escHtml(r.label || '') + '" placeholder="Label" data-ui="input span">';
    html += '<div data-ui="span flex">';
    html += metricSelect(r.metric || '', 'bs-metric-' + i);
    html += '<label data-ui="inline-label">Color <input type="color" class="bs-color" value="' + escHtml(r.color || BAR_STACKED_WARM[i % BAR_STACKED_WARM.length]) + '" data-ui="swatch"></label>';
    html += '</div>';
    html += '<button type="button" class="bs-remove row-remove-btn" data-idx="' + i + '" data-ui="span" aria-label="Remove series">X Remove</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#bs-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ label: '', metric: '', color: '' });
      dataEl.textContent = JSON.stringify(current);
      renderBarStackedRows(container);
    };
  }
  container.querySelectorAll('.bs-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderBarStackedRows(container);
    };
  });
}

/** Bar Threshold: single metric, valueAgg, bandMode, bands */
var BAR_THRESHOLD_WARM = ['#a8a29e', '#f59e0b', '#b45309', '#166534'];
function buildBarThresholdForm(block) {
  var cfg = block.config || {};
  var range = cfg.range || '24h';
  var bucket = cfg.bucket || '1h';
  var valueAgg = cfg.valueAgg === 'avg' ? 'avg' : 'last';
  var bandMode = cfg.bandMode === 'fixed' ? 'fixed' : 'auto';
  var bands = cfg.bands || [];
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Bar Threshold</legend>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Metric</span>';
  html += '<div data-ui="grow">' + metricSelect(cfg.metric || '', 'modal-bt-metric') + '</div>';
  html += '</div>';
  html += '<div data-ui="grid4">';
  html += '<label data-ui="label">Range <select id="modal-bt-range" data-ui="input">'
    + '<option value="24h"' + (range === '24h' ? ' selected' : '') + '>24h</option>'
    + '<option value="7d"' + (range === '7d' ? ' selected' : '') + '>7d</option></select></label>';
  html += '<label data-ui="label">Bucket <select id="modal-bt-bucket" data-ui="input">'
    + '<option value="15m"' + (bucket === '15m' ? ' selected' : '') + '>15m</option>'
    + '<option value="1h"' + (bucket === '1h' ? ' selected' : '') + '>1h</option>'
    + '<option value="1d"' + (bucket === '1d' ? ' selected' : '') + '>1d</option></select></label>';
  html += '<label data-ui="label">Value <select id="modal-bt-valueagg" data-ui="input">'
    + '<option value="last"' + (valueAgg === 'last' ? ' selected' : '') + '>last</option>'
    + '<option value="avg"' + (valueAgg === 'avg' ? ' selected' : '') + '>avg</option></select></label>';
  html += '<label data-ui="label">Bands <select id="modal-bt-bandmode" data-ui="input">'
    + '<option value="auto"' + (bandMode === 'auto' ? ' selected' : '') + '>Auto</option>'
    + '<option value="fixed"' + (bandMode === 'fixed' ? ' selected' : '') + '>Fixed</option></select></label>';
  html += '</div></fieldset>';
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Bands</legend>';
  html += '<div id="bt-bands-rows"></div>';
  html += '<button type="button" id="bt-bands-add-row" data-ui="add">+ Add Band</button>';
  html += '</fieldset>';
  html += '<script id="bt-bands-data" type="application/json">' + JSON.stringify(bands).replace(/</g, '\\u003c') + '</script>';
  return html;
}

function renderBarThresholdRows(container) {
  var dataEl = container.querySelector('#bt-bands-data');
  var rows = [];
  try { rows = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#bt-bands-rows');
  if (!rowsEl) return;
  var html = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    html += '<div class="bt-band-row" data-ui="list-row">';
    html += '<input type="number" step="any" class="bt-band-to" value="' + escHtml(r.to ?? '') + '" placeholder="Up to" title="Values at or below this threshold use this color" data-ui="input grow">';
    html += '<label data-ui="inline-label">Color <input type="color" class="bt-band-color" value="' + escHtml(r.color || BAR_THRESHOLD_WARM[i % BAR_THRESHOLD_WARM.length]) + '" data-ui="swatch"></label>';
    html += '<button type="button" class="bt-band-remove row-remove-btn" data-idx="' + i + '" aria-label="Remove band">X</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#bt-bands-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ to: '', color: BAR_THRESHOLD_WARM[current.length % BAR_THRESHOLD_WARM.length] });
      dataEl.textContent = JSON.stringify(current);
      renderBarThresholdRows(container);
    };
  }
  container.querySelectorAll('.bt-band-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderBarThresholdRows(container);
    };
  });
}

/** Gauge / Half Gauge / Half Gauge 2: single metric */
function buildGaugeForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Gauge Config</legend>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Metric</span>';
  html += '<div data-ui="grow">' + metricSelect(cfg.metric || '', 'modal-metric-gauge') + '</div>';
  html += '</div>';
  html += '<label data-ui="field">Title <input type="text" id="modal-gauge-title" value="' + escHtml(cfg.title || '') + '" data-ui="input"></label>';
  html += '<div data-ui="grid2">';
  html += '<label data-ui="label">Min <input type="number" id="modal-gauge-min" value="' + escHtml(cfg.min ?? 0) + '" data-ui="input"></label>';
  html += '<label data-ui="label">Max <input type="number" id="modal-gauge-max" value="' + escHtml(cfg.max ?? 100) + '" data-ui="input"></label>';
  html += '</div>';
  html += '<label data-ui="field">Color <input type="color" id="modal-gauge-color" value="' + escHtml(cfg.color || '#f59e0b') + '" data-ui="color"></label>';
  html += '</fieldset>';
  return html;
}

/** Metric Cards: cards array */
function buildMetricCardsForm(block) {
  var cfg = block.config || {};
  var cards = block.cards || [];
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Metric Cards</legend>';
  html += '<div id="mc-rows"></div>';
  html += '<button type="button" id="mc-add-row" data-ui="add">+ Add Card</button>';
  html += '</fieldset>';
  html += '<script id="mc-data" type="application/json">' + JSON.stringify(cards).replace(/</g, '\\u003c') + '</script>';
  return html;
}

function renderMetricCardsRows(container) {
  var dataEl = container.querySelector('#mc-data');
  var cards = [];
  try { cards = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#mc-rows');
  if (!rowsEl) return;
  ensureIconNames();
  var html = '';
  for (var i = 0; i < cards.length; i++) {
    var c = cards[i] || {};
    html += '<div class="mc-row" data-ui="list-row">';
    html += '<input type="text" class="mc-icon" value="' + escHtml(c.icon || '') + '" placeholder="Icon" title="An icon name like mdi:solar-power (pick from the list), an image address or path, or an emoji" list="bc-icon-names" autocomplete="off" data-ui="input unit">';
    html += '<input type="text" class="mc-title" value="' + escHtml(c.title || '') + '" placeholder="Label" data-ui="input grow">';
    html += metricSelect(c.metric || '', 'mc-metric-' + i);
    html += '<input type="text" class="mc-unit" value="' + escHtml(c.unit || '') + '" placeholder="Unit" data-ui="input unit">';
    html += '<button type="button" class="mc-remove row-remove-btn" data-idx="' + i + '" aria-label="Remove">✕</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#mc-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ title: '', metric: '', unit: '' });
      dataEl.textContent = JSON.stringify(current);
      renderMetricCardsRows(container);
    };
  }
  container.querySelectorAll('.mc-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderMetricCardsRows(container);
    };
  });
}

/** Data Tables: column toggles */
function buildDataTableForm(block) {
  var cfg = block.config || {};
  var columns = cfg.columns || [];
  var allColFields = ['consumption_kwh','solar_kwh','battery_charge_kwh','battery_discharge_kwh','grid_import_kwh','grid_export_kwh','generator_kwh'];
  var colLabels = {consumption_kwh:'Load (kWh)',solar_kwh:'Solar PV (kWh)',battery_charge_kwh:'Battery Charged (kWh)',battery_discharge_kwh:'Battery Discharged (kWh)',grid_import_kwh:'Grid Used (kWh)',grid_export_kwh:'Grid Exported (kWh)',generator_kwh:'Generator (kWh)'};
  var enabledFields = {};
  columns.forEach(function(c) { enabledFields[c.field] = true; });
  // If no columns configured, all are enabled
  if (columns.length === 0) {
    allColFields.forEach(function(f) { enabledFields[f] = true; });
  }
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Columns</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-table-title" value="' + escHtml(cfg.title || '') + '" data-ui="input"></label>';
  html += '<div data-ui="grid2">';
  for (var i = 0; i < allColFields.length; i++) {
    var f = allColFields[i];
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" class="col-toggle" data-field="' + f + '"' + (enabledFields[f] ? ' checked' : '') + '><span class="slider"></span></label><label data-ui="check">' + colLabels[f] + '</label></span>';
  }
  html += '</div></fieldset>';
  return html;
}

/** Text Card: content textarea */
function buildTextCardForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Content</legend>';
  html += '<textarea id="modal-text-content" data-ui="input textarea">' + escHtml(cfg.content || '') + '</textarea>';
  html += '</fieldset>';
  return html;
}

/** Text Metric: metric dropdown + optional friendly label + optional unit suffix */
function buildTextMetricForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Text Metric</legend>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Metric</span>';
  html += '<div data-ui="grow">' + metricSelect(cfg.metric || '', 'modal-metric-textmetric') + '</div>';
  html += '</div>';
  html += '<label data-ui="field">Label <input type="text" id="modal-textmetric-label" value="' + escHtml(cfg.label || '') + '" placeholder="Falls back to the metric key" data-ui="input"></label>';
  html += '<label data-ui="field">Unit suffix <input type="text" id="modal-textmetric-unit" value="' + escHtml(cfg.unit || '') + '" placeholder="Optional; appended to numeric values only" data-ui="input"></label>';
  html += iconField('modal-textmetric-icon', 'Icon', cfg.icon || '', 'mdi:solar-power, an image address or an emoji');
  html += '</fieldset>';
  return html;
}

/** Iframe Card: URL input */
function buildIframeCardForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Embed URL</legend>';
  html += '<label data-ui="label">URL <input type="text" id="modal-iframe-url" value="' + escHtml(cfg.url || '') + '" placeholder="https://..." data-ui="input"></label>';
  html += '</fieldset>';
  return html;
}

/** Battery Block: metrics map */
function buildBatteryBlockForm(block) {
  var cfg = block.config || {};
  var metrics = cfg.metrics || {};
  var slots = ['soc','voltage','current','power','temperature'];
  var labels = {soc:'SoC',voltage:'Voltage',current:'Current',power:'Power',temperature:'Temperature'};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Metrics Map</legend>';
  for (var i = 0; i < slots.length; i++) {
    var s = slots[i];
    html += '<div data-ui="row">';
    html += '<span data-ui="row-label">' + labels[s] + '</span>';
    html += '<div data-ui="grow">' + metricSelect(metrics[s] || '', 'modal-metric-batt-' + s) + '</div>';
    html += '</div>';
  }
  html += '<label data-ui="field">Title <input type="text" id="modal-batt-title" value="' + escHtml(cfg.title || '') + '" data-ui="input"></label>';
  html += '</fieldset>';
  return html;
}

/** Grid Card: grid_status metric, and the optional parts of the card */
// System overview parts that can be renamed: [key, field label, usual name].
var SO_NAMES = [['grid', 'Grid', 'Grid'], ['battery', 'Battery', 'Battery'], ['solar', 'Solar', 'Solar'], ['home', 'Home', 'Home'],
  ['pvi', 'PV inverter', 'PV inverter'], ['pvc', 'PV charger', 'PV charger'], ['weather', 'Weather', 'Weather']];
var GRID_PERIODS = [['day', 'Today'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year'], ['all', 'All time']];
// Savings card periods: [config key, label, off unless chosen].
var SAVINGS_PERIODS = [['showToday', 'Today'], ['showWeek', 'This week'], ['showMonth', 'This month'], ['showYear', 'This year', true], ['showAll', 'All time']];
function buildGridCardForm(block, generator) {
  var cfg = block.config || {};
  var thing = generator ? 'generator' : 'grid';
  var metrics = cfg.metrics || {};
  // Cards saved before the choice existed show the first four.
  var periods = Array.isArray(cfg.periods) ? cfg.periods : ['day', 'week', 'month', 'year'];
  var toggle = function (id, label, on, cls) {
    return '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="' + id + '"' + (cls ? ' class="' + cls + '"' : '') + (on ? ' checked' : '') + '><span class="slider"></span></label><label for="' + id + '">' + label + '</label></span>';
  };
  var range = [7, 14, 30].indexOf(Number(cfg.dailyRange)) >= 0 ? Number(cfg.dailyRange) : 7;
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">' + (generator ? 'Generator Status Config' : 'Grid Status Config') + '</legend>';
  if (generator) {
    html += '<p data-ui="help">Running or off comes from Settings: the generator status metric, or else the generator power metric (running above 20 W). Map one of them there.</p>';
  } else {
    html += '<div data-ui="row">';
    html += '<span data-ui="row-label">Metric</span>';
    html += '<div data-ui="grow">' + metricSelect(metrics.grid_status || '', 'modal-metric-grid-status') + '</div>';
    html += '</div>';
  }
  html += toggle('modal-showtimeline', 'Show timeline', cfg.showTimeline !== false);
  html += '</fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">' + (generator ? 'Run time' : 'Time on grid') + '</legend>';
  html += '<p data-ui="help">The periods to show. All off hides the section.</p>';
  html += '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(9rem,1fr));gap:8px 16px;margin-bottom:8px">';
  GRID_PERIODS.forEach(function (p) {
    html += toggle('modal-grid-period-' + p[0], p[1], periods.indexOf(p[0]) >= 0, 'modal-grid-period');
  });
  html += '</div>';
  html += toggle('modal-grid-showcost', generator ? 'Show generator energy cost under each period' : 'Show grid energy cost under each period', cfg.showCost === true);
  html += '<p data-ui="help">' + (generator
    ? 'Generator energy × the generator price in Settings → Prices and savings. Needs a daily generator energy metric.'
    : 'Grid energy bought × the grid buy price in Settings → Prices and savings. Needs a daily grid import metric.') + '</p>';
  html += '</fieldset>';
  html += '<fieldset data-ui="section"><legend data-ui="legend">' + (generator ? 'Generator' : 'Grid') + ' hours per day</legend>';
  html += toggle('modal-grid-showdays', 'Show ' + thing + ' hours per day', cfg.showDailyHours === true);
  html += '<div data-ui="row"><span data-ui="row-label">Start on</span><div data-ui="grow"><select id="modal-grid-dayrange" data-ui="input">'
    + [7, 14, 30].map(function (n) { return '<option value="' + n + '"' + (n === range ? ' selected' : '') + '>' + n + ' days</option>'; }).join('')
    + '</select></div></div>';
  html += '<p data-ui="help">The card can switch between 7, 14 and 30 days.</p>';
  html += '</fieldset>';
  if (!generator) {
    html += '<fieldset data-ui="section"><legend data-ui="legend">Prepaid meter</legend>';
    html += toggle('modal-grid-prepaid', 'Show the prepaid meter balance on this card', cfg.showPrepaid === true);
    html += textSetting('modal-grid-pp-left', 'Balance words', cfg.prepaidLeft, '{balance} kWh left', 60);
    html += textSetting('modal-grid-pp-days', 'Days left words', cfg.prepaidDays, '\u2248 {days} days at {avg} kWh a day', 80);
    html += textSetting('modal-grid-pp-out', 'Words when out of units', cfg.prepaidOut, 'Out of units', 40);
    html += '<p data-ui="help">Shown only while tracking is switched on in Settings \u2192 Prepaid meter, and once a balance has been entered. Otherwise the card is as it always was.</p>';
    html += '</fieldset>';
  }
  return html;
}

// Power chart statistics: what to show sits up front; table style and number
// format are folded away. Everything here is read back by readSettingsForm.
var PS_STAT_NAMES = { mean: 'Average', max: 'Maximum', min: 'Minimum', last: 'Latest' };
function buildPowerStatsForm(cfg) {
  var s = cfg.stats || {}, columns = Array.isArray(s.columns) ? s.columns : [{key:'mean',visible:true,label:'Mean'},{key:'max',visible:true,label:'Max'},{key:'min',visible:true,label:'Min'},{key:'last',visible:true,label:'Last',showTimestamp:true,staleAfterSeconds:900}];
  var esc = escHtml;
  var toggle = function(id, label, on) { return '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '><span class="slider"></span></label><label for="' + id + '">' + label + '</label></span>'; };
  var number = function(id, label, value, min, max, step) { return '<label data-ui="field">' + label + ' <input type="number" id="' + id + '" value="' + esc(value == null ? '' : value) + '" min="' + min + '" max="' + max + '" step="' + step + '" data-ui="input"></label>'; };
  var select = function(attr, label, value, choices) { return '<label data-ui="field">' + label + ' <select ' + attr + ' data-ui="input">' + choices.map(function(c) { return '<option value="' + c[0] + '"' + (c[0] === value ? ' selected' : '') + '>' + c[1] + '</option>'; }).join('') + '</select></label>'; };
  var f = s.format || {}, st = s.tableStyle || {};
  var align = [['start','Left'],['center','Centre'],['end','Right']];
  var h = '<fieldset data-ui="section" class="power-stats-editor"><legend data-ui="legend">Statistics table</legend>';
  h += toggle('ps-enabled', 'Show statistics', s.enabled === true);
  h += '<div id="ps-details"' + (s.enabled === true ? '' : ' hidden') + '>';
  h += '<label data-ui="field">Table title <input id="ps-title" value="' + esc(s.title || 'Statistics') + '" data-ui="input"></label>';
  h += '<div class="ps-toggles">' + toggle('ps-title-visible', 'Show title', s.titleVisible !== false) + toggle('ps-header-visible', 'Show column headings', s.headerVisible !== false) + toggle('ps-hidden-series', 'List series hidden from the chart', s.includeHiddenSeries === true) + '</div>';
  h += '<p data-ui="help">Pick a series’ statistics label, decimals and unit under “More options” on each series.</p>';
  h += '<h4 class="ps-subhead">Columns</h4><p data-ui="help">Tick to show a column; arrows change the order.</p><div id="ps-columns"></div><button type="button" id="ps-add-column" data-ui="add">Add column</button><script id="ps-columns-data" type="application/json">' + JSON.stringify(columns).replace(/</g,'\\u003c') + '</script>';
  h += '<details class="ps-more"><summary>Table style</summary>';
  h += select('id="ps-density"', 'Density', s.density === 'compact' ? 'compact' : 'comfortable', [['comfortable','Comfortable'],['compact','Compact']]);
  h += '<div data-ui="grid2">';
  // Headings follow the alignment of the column below them.
  h += select('data-ps-style="labelAlign"', 'Series names', st.labelAlign || 'start', align) + select('data-ps-style="valueAlign"', 'Values', st.valueAlign || 'end', align);
  h += select('data-ps-style="fontWeight"', 'Font weight', st.fontWeight || 'normal', [['normal','Normal'],['medium','Medium'],['semibold','Semibold'],['bold','Bold']]) + select('data-ps-style="border"', 'Row lines', st.border || 'subtle', [['none','None'],['subtle','Subtle'],['strong','Strong']]);
  h += number('ps-fontsize', 'Font size (px)', st.fontSizePx == null ? 14 : st.fontSizePx, 10, 24, 1) + number('ps-spacing', 'Row spacing (px)', st.rowSpacingPx == null ? 8 : st.rowSpacingPx, 0, 32, 1);
  h += '</div>';
  h += '<label data-ui="field">Text color ' + optionalColorControl('ps-color', st.textColor && st.textColor !== 'theme' ? st.textColor : '') + '</label>';
  h += '<div class="ps-toggles">' + toggle('ps-swatches', 'Colour dot by each series', st.showSwatches !== false) + toggle('ps-tooltip', 'Data-quality tips on hover', st.tooltip !== false) + '</div>';
  h += '</details><details class="ps-more"><summary>Number format</summary>';
  h += '<label data-ui="field">Locale <input id="ps-locale" value="' + esc(f.locale || 'auto') + '" placeholder="auto, or e.g. en-GB" data-ui="input"></label>';
  h += toggle('ps-grouping', 'Thousands separators', f.grouping !== false);
  h += '<div data-ui="grid2"><label data-ui="field">Show zero as <input id="ps-zero" value="' + esc(f.zeroDisplay == null ? '0' : f.zeroDisplay) + '" data-ui="input"></label><label data-ui="field">Show no data as <input id="ps-nodata" value="' + esc(f.noData == null ? '—' : f.noData) + '" data-ui="input"></label></div>';
  h += '</details></div></fieldset>';
  return h;
}

function renderPowerStatsColumns(root) {
  var data = root.querySelector('#ps-columns-data'), host = root.querySelector('#ps-columns'); if (!data || !host) return;
  var cols = []; try { cols = JSON.parse(data.textContent); } catch (e) {}
  var keys = ['mean','max','min','last'];
  var enabled = root.querySelector('#ps-enabled'), details = root.querySelector('#ps-details');
  if (enabled && details && !enabled.dataset.wired) { enabled.dataset.wired = '1'; enabled.addEventListener('change', function() { details.hidden = !enabled.checked; }); }
  // Keep what was typed before a re-render (add, remove, reorder).
  function sync() {
    host.querySelectorAll('.ps-column-row').forEach(function(row) {
      var c = cols[Number(row.dataset.index)]; if (!c) return;
      c.label = row.querySelector('.ps-label').value; c.visible = row.querySelector('.ps-visible').checked;
      var p = row.querySelector('.ps-precision').value.trim(); if (p === '') delete c.precision; else c.precision = Number(p);
      var ts = row.querySelector('.ps-timestamp'), stale = row.querySelector('.ps-stale');
      if (ts) c.showTimestamp = ts.checked; if (stale) c.staleAfterSeconds = Number(stale.value);
    });
  }
  function commit() { data.textContent = JSON.stringify(cols); renderPowerStatsColumns(root); if (typeof scheduleApply === 'function') scheduleApply(0); }
  host.innerHTML = cols.map(function(c, i) {
    c = c || {};
    var options = keys.map(function(k) { var taken = k !== c.key && cols.some(function(o) { return o && o.key === k; }); return '<option value="' + k + '"' + (c.key === k ? ' selected' : '') + (taken ? ' disabled' : '') + '>' + PS_STAT_NAMES[k] + '</option>'; }).join('');
    var h = '<div class="ps-column-row" data-index="' + i + '" data-ui="card">';
    h += '<div class="ps-column-top"><label class="ps-column-show" title="Show this column"><input class="ps-visible" type="checkbox"' + (c.visible !== false ? ' checked' : '') + '><span class="ed-visually-hidden">Show</span></label>';
    h += '<select class="ps-key" aria-label="Statistic" data-ui="input">' + options + '</select>';
    h += '<button type="button" class="ps-up ps-icon-btn" aria-label="Move column up"' + (i === 0 ? ' disabled' : '') + '>↑</button><button type="button" class="ps-down ps-icon-btn" aria-label="Move column down"' + (i === cols.length - 1 ? ' disabled' : '') + '>↓</button><button type="button" class="ps-remove ps-icon-btn" aria-label="Remove column">✕</button></div>';
    h += '<div data-ui="grid2"><label data-ui="field">Heading <input class="ps-label" value="' + escHtml(c.label == null ? PS_STAT_NAMES[c.key] || '' : c.label) + '" placeholder="' + escHtml(PS_STAT_NAMES[c.key] || 'Heading') + '" data-ui="input"></label>';
    h += '<label data-ui="field">Decimals <input class="ps-precision" type="number" min="0" max="6" step="1" value="' + escHtml(c.precision == null ? '' : c.precision) + '" placeholder="Auto" aria-label="Decimals (blank uses the series setting, else automatic)" data-ui="input"></label></div>';
    if (c.key === 'last') h += '<div data-ui="grid2"><span class="toggle-wrap"><label class="toggle-switch"><input class="ps-timestamp" type="checkbox"' + (c.showTimestamp !== false ? ' checked' : '') + '><span class="slider"></span></label><span>Show time</span></span><label data-ui="field">Stale after (s) <input class="ps-stale" type="number" min="0" max="604800" value="' + escHtml(c.staleAfterSeconds == null ? 900 : c.staleAfterSeconds) + '" data-ui="input"></label></div>';
    return h + '</div>';
  }).join('');
  host.querySelectorAll('.ps-remove').forEach(function(b) { b.onclick = function() { sync(); cols.splice(Number(b.closest('.ps-column-row').dataset.index), 1); commit(); }; });
  host.querySelectorAll('.ps-key').forEach(function(sel) { sel.onchange = function() { sync(); var row = cols[Number(sel.closest('.ps-column-row').dataset.index)], old = row.key; if (!row.label || row.label === PS_STAT_NAMES[old] || row.label.toLowerCase() === old) row.label = PS_STAT_NAMES[sel.value]; row.key = sel.value; commit(); }; });
  host.querySelectorAll('.ps-up,.ps-down').forEach(function(btn) { btn.onclick = function() { sync(); var i = Number(btn.closest('.ps-column-row').dataset.index), j = i + (btn.classList.contains('ps-up') ? -1 : 1); if (j < 0 || j >= cols.length) return; cols.splice(j, 0, cols.splice(i, 1)[0]); commit(); }; });
  var add = root.querySelector('#ps-add-column');
  if (add) { add.hidden = cols.length >= keys.length; add.onclick = function() { if (cols.length >= keys.length) return; sync(); var k = keys.find(function(x) { return !cols.some(function(c) { return c.key === x; }); }); cols.push({ key: k, visible: true, label: PS_STAT_NAMES[k] }); commit(); }; }
}

/** Power chart lines, size and axes: on the inspector's Style tab. */
function buildPowerChartStyleFields(cfg) {
  var a = cfg.appearance || {}, axes = a.axes || {};
  var opt = function(v, label, cur) { return '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + label + '</option>'; };
  var toggle = function(id, label, on) { return '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '><span class="slider"></span></label><label for="' + id + '">' + label + '</label></span>'; };
  var style = a.lineStyle === 'dashed' || a.lineStyle === 'dotted' ? a.lineStyle : 'solid';
  var h = '<fieldset id="modal-chart-power-appearance" data-ui="section"><legend data-ui="legend">Chart lines</legend><div data-ui="grid2">';
  h += '<label data-ui="field">Line style <select id="pca-style" data-ui="input">' + opt('solid','Solid',style) + opt('dashed','Dashed',style) + opt('dotted','Dotted',style) + '</select></label>';
  h += '<label data-ui="field">Line width <input type="number" id="pca-width" min="0.5" max="8" step="0.5" value="' + escHtml(a.lineWidth == null ? '' : a.lineWidth) + '" placeholder="2" data-ui="input"></label>';
  h += '<label data-ui="field">Line opacity <input type="number" id="pca-opacity" min="0" max="1" step="0.05" value="' + escHtml(a.opacity == null ? '' : a.opacity) + '" placeholder="1" data-ui="input"></label>';
  h += '<label data-ui="field">Chart height (px) <input type="number" id="pca-height" min="120" max="1000" step="10" value="' + escHtml(a.height == null ? '' : a.height) + '" placeholder="Fit card" data-ui="input"></label>';
  h += '</div><div class="ps-toggles">' + toggle('pca-markers', 'Point markers', a.markers === true) + toggle('pca-legend', 'Legend', a.legend !== false) + toggle('pca-tooltip', 'Tooltips on hover', a.tooltip !== false) + '</div>';
  h += '<p data-ui="help">Leave height blank to fill the card. Each series can override line settings under “More options”.</p></fieldset>';
  h += '<fieldset data-ui="section"><legend data-ui="legend">Axes</legend>';
  [['left','Left axis',''],['right','Right axis','Shown when a series is set to the right axis.']].forEach(function(x) {
    var side = x[0], ax = axes[side] || {}, unit = ax.unit === 'W' || ax.unit === 'kW' ? ax.unit : (side === 'left' && a.axisUnit === 'W' ? 'W' : 'kW');
    h += '<h4 class="ps-subhead">' + x[1] + '</h4>' + (x[2] ? '<p data-ui="help">' + x[2] + '</p>' : '') + '<div data-ui="grid3">';
    h += '<label data-ui="field">Unit <select id="pca-' + side + '-unit" data-ui="input">' + opt('kW','kW',unit) + opt('W','W',unit) + '</select></label>';
    h += '<label data-ui="field">Min <input type="number" step="any" id="pca-' + side + '-min" placeholder="Auto" value="' + escHtml(ax.min == null ? '' : ax.min) + '" data-ui="input"></label>';
    h += '<label data-ui="field">Max <input type="number" step="any" id="pca-' + side + '-max" placeholder="Auto" value="' + escHtml(ax.max == null ? '' : ax.max) + '" data-ui="input"></label></div>';
  });
  return h + '</fieldset>';
}

/** Chart Power / Chart Energy: datasets */
function buildChartForm(block, showFill) {
  var cfg = block.config || {};
  var datasets = cfg.datasets || [];
  var power = block.type === 'chart-power';
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">' + (power ? 'Chart' : 'Options') + '</legend>';
  if (power) html += '<label data-ui="field">Title <input type="text" id="modal-chart-title" value="' + escHtml(cfg.title || '') + '" placeholder="Power Overview" data-ui="input"></label>';
  html += '<div data-ui="grid2">';
  html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-chart-hidegrid"' + (cfg.hideGrid ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-chart-hidegrid">Hide Grid</label></span>';
  if (showFill) {
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-chart-fill"' + (cfg.fill !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-chart-fill">Fill Gradient</label></span>';
  }
  html += '</div></fieldset>';
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">' + (power ? 'Series' : 'Datasets') + '</legend>';
  html += '<div id="chart-rows"' + (power ? ' class="power-series-rows"' : '') + '></div>';
  html += '<button type="button" id="chart-add-row" data-ui="add">' + (power ? '+ Add series' : '+ Add Dataset') + '</button>';
  if (!power) html += '<label data-ui="field">Title <input type="text" id="modal-chart-title" value="' + escHtml(cfg.title || '') + '" data-ui="input"></label>';
  html += '</fieldset>';
  if (power) html += buildPowerStatsForm(cfg);
  html += '<script id="chart-data" type="application/json">' + JSON.stringify(datasets).replace(/</g, '\\u003c') + '</script>';
  if (power) html += '<script id="ps-series-data" type="application/json">' + JSON.stringify(cfg.stats?.series || {}).replace(/</g,'\\u003c') + '</script>';
  return html;
}

/** One power chart series: colour, name and metric up front, the rest folded. */
function powerSeriesRow(d, i, extraOptions, statSeries) {
  var so = statSeries[d.metric] || {};
  var opt = function(v, label, cur) { return '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + label + '</option>'; };
  var style = d.lineStyle === 'dashed' || d.lineStyle === 'dotted' || d.lineStyle === 'solid' ? d.lineStyle : '';
  var unit = d.unit === 'W' || d.unit === 'kW' ? d.unit : '';
  var h = '<div class="chart-row power-series" data-ui="card">';
  h += '<div data-ui="list-row"><label data-ui="inline-label"><span class="ed-visually-hidden">Color</span><input type="color" class="chart-color" value="' + escHtml(d.color || '#888888') + '" data-ui="swatch"></label>';
  h += '<input type="text" class="chart-label" value="' + escHtml(d.label || '') + '" placeholder="Name" aria-label="Series name" data-ui="input grow">';
  h += '<button type="button" class="chart-remove row-remove-btn" data-idx="' + i + '" aria-label="Remove series">✕</button></div>';
  h += '<label data-ui="field">Metric ' + metricSelect(d.metric || '', 'chart-metric-' + i, extraOptions) + '</label>';
  h += '<details class="ps-more"><summary>More options</summary><div data-ui="grid2">';
  h += '<label data-ui="field">Axis <select class="chart-axis" data-ui="input">' + opt('left','Left',d.axis === 'right' ? '' : 'left') + opt('right','Right',d.axis === 'right' ? 'right' : '') + '</select></label>';
  h += '<label data-ui="field">Line style <select class="chart-series-style" data-ui="input">' + opt('','Chart default',style) + opt('solid','Solid',style) + opt('dashed','Dashed',style) + opt('dotted','Dotted',style) + '</select></label>';
  h += '<label data-ui="field">Line width <input type="number" class="chart-series-width" min="0.5" max="8" step="0.5" value="' + escHtml(d.lineWidth == null ? '' : d.lineWidth) + '" placeholder="Default" data-ui="input"></label>';
  h += '<label data-ui="field">Opacity <input type="number" class="chart-series-opacity" min="0" max="1" step="0.05" value="' + escHtml(d.opacity == null ? '' : d.opacity) + '" placeholder="Default" data-ui="input"></label>';
  h += '</div><span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" class="chart-series-markers"' + (d.markers ? ' checked' : '') + '><span class="slider"></span></label><span>Point markers</span></span>';
  h += '<h4 class="ps-subhead">In the statistics table</h4>';
  h += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" class="chart-stats-visible"' + (so.visible !== false ? ' checked' : '') + '><span class="slider"></span></label><span>Include this series</span></span>';
  h += '<label data-ui="field">Label <input type="text" class="chart-stats-label" value="' + escHtml(so.label || '') + '" placeholder="Same as the name" data-ui="input"></label>';
  h += '<div data-ui="grid2"><label data-ui="field">Decimals <input type="number" class="chart-stats-precision" min="0" max="6" step="1" value="' + escHtml(so.precision == null ? '' : so.precision) + '" placeholder="Auto" data-ui="input"></label>';
  h += '<label data-ui="field">Unit <select class="chart-series-unit" data-ui="input">' + opt('','Auto',unit) + opt('kW','kW',unit) + opt('W','W',unit) + '</select></label></div>';
  return h + '</details></div>';
}

function renderChartRows(container, showUnit, extraOptions) {
  var dataEl = container.querySelector('#chart-data');
  var datasets = [];
  try { datasets = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#chart-rows');
  if (!rowsEl) return;
  var power = !!container.querySelector('#ps-series-data'), statSeries = {};
  if (power) { try { statSeries = JSON.parse(container.querySelector('#ps-series-data').textContent) || {}; } catch(e) {} }
  var html = '';
  for (var i = 0; i < datasets.length; i++) {
    var d = datasets[i] || {};
    if (power) { html += powerSeriesRow(d, i, extraOptions, statSeries); continue; }
    html += '<div class="chart-row" data-ui="list-row">';
    html += '<input type="text" class="chart-label" value="' + escHtml(d.label || '') + '" placeholder="Label" data-ui="input grow">';
    html += metricSelect(d.metric || '', 'chart-metric-' + i, extraOptions);
    if (showUnit) {
      html += '<input type="text" class="chart-unit" value="' + escHtml(d.unit || '') + '" placeholder="Unit" title="Measurement unit" data-ui="input narrow">';
      html += '<input type="number" step="any" class="chart-scale" value="' + (Number.isFinite(Number(d.scale)) && d.scale !== null && d.scale !== '' ? Number(d.scale) : 1) + '" placeholder="Scale" title="Multiply values by this factor" data-ui="input narrow">';
    }
    html += '<label data-ui="inline-label"><span class="ed-visually-hidden">Color</span><input type="color" class="chart-color" value="' + escHtml(d.color || '#888888') + '" data-ui="swatch"></label>';
    html += '<button type="button" class="chart-remove row-remove-btn" data-idx="' + i + '" aria-label="Remove">✕</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#chart-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ label: '', metric: '', color: '#888888' });
      dataEl.textContent = JSON.stringify(current);
      renderChartRows(container, showUnit, extraOptions);
    };
  }
  container.querySelectorAll('.chart-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderChartRows(container, showUnit, extraOptions);
    };
  });
}

/** Forecast blocks / weather / savings: simple title + metric if applicable */

// Card types with a per-card weather/forecast source selector.
var WX_SOURCE_TYPES = ['weather-block', 'forecast-banner', 'forecast-info', 'forecast-sparkline', 'forecast-pvtoday'];
// Alert rule vocab: metric in {temp,wind,precip,cloud}, op in {>,<}, max 4 rules.
var WX_ALERT_METRICS = ['temp', 'wind', 'precip', 'cloud'];
var WX_ALERT_OPS = ['>', '<'];
// REST field vocab for per-card rest_map: keys mirror the resolver
// rest_map (temp,humidity,wind,precip,cloud,ghi,description,pv_estimate); values are strings.
var REST_MAP_KEYS = ['temp', 'humidity', 'wind', 'precip', 'cloud', 'ghi', 'description', 'pv_estimate'];

/** Validate rest_map textarea text. Returns {ok, value, error}. Empty = null (key deleted on save). */
function validateRestMap(text) {
  var t = (text || '').trim();
  if (!t) return { ok: true, value: null };
  var obj = null;
  try { obj = JSON.parse(t); } catch (e) { return { ok: false, error: 'Field map must be a JSON object.' }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'Field map must be a JSON object.' };
  var bad = Object.keys(obj).filter(function(k) { return REST_MAP_KEYS.indexOf(k) === -1; });
  if (bad.length) return { ok: false, error: 'Unknown field(s): ' + bad.join(', ') + '. Allowed: ' + REST_MAP_KEYS.join(', ') + '.' };
  var badVal = Object.keys(obj).filter(function(k) { return typeof obj[k] !== 'string'; });
  if (badVal.length) return { ok: false, error: 'Values must be strings (source field names). Bad key(s): ' + badVal.join(', ') + '.' };
  return { ok: true, value: obj };
}

/** Per-card REST field-map textarea. Shown only when source starts with rest:. */
function buildRestMapForm(cfg) {
  var rm = cfg.rest_map;
  var txt = '';
  if (typeof rm === 'string') txt = rm;
  else if (rm && typeof rm === 'object') txt = JSON.stringify(rm, null, 2);
  if (txt === '{}') txt = '';
  var visible = (cfg.source || '').indexOf('rest:') === 0;
  var html = '<div id="modal-restmap-wrap" style="margin-bottom:0.35rem;' + (visible ? '' : 'display:none;') + '">';
  html += '<label data-ui="field">REST field map (JSON object)';
  html += '<textarea id="modal-restmap" placeholder=\'{"temp": "temperature", "humidity": "humidity"}\' data-ui="input textarea mono">' + escHtml(txt) + '</textarea></label>';
  html += '<div id="modal-restmap-error" data-ui="error" style="display:none;"></div>';
  html += '</div>';
  return html;
}

/** Source dropdown shared by the 5 weather/forecast cards. Selected = cfg.source or auto. */
function weatherSourceSelect(cfg) {
  var sel = cfg.source || 'auto';
  var known = ['auto', 'solcast', 'open-meteo'];
  var isListedRest = sel.indexOf('rest:') === 0 && availableRestSources.indexOf(sel.slice(5)) !== -1;
  if (known.indexOf(sel) === -1 && !isListedRest) sel = 'auto';
  var html = '<div data-ui="row">';
  html += '<span data-ui="row-label">Source</span>';
  html += '<select id="modal-simple-source" data-ui="input grow">';
  html += '<option value="auto"' + (sel === 'auto' ? ' selected' : '') + '>Auto (default)</option>';
  html += '<option value="solcast"' + (sel === 'solcast' ? ' selected' : '') + '>Solcast</option>';
  html += '<option value="open-meteo"' + (sel === 'open-meteo' ? ' selected' : '') + '>Open-Meteo</option>';
  for (var i = 0; i < availableRestSources.length; i++) {
    var n = availableRestSources[i];
    var v = 'rest:' + n;
    html += '<option value="' + escHtml(v) + '"' + (v === sel ? ' selected' : '') + '>' + escHtml(n) + ' (REST)</option>';
  }
  html += '</select>';
  html += '</div>';
  return html;
}

// Weather card display toggles (all default ON: show everything the source provides).
var WX_DISPLAY_FIELDS = [['temp', 'Temperature'], ['feels_like', 'Feels Like'], ['humidity', 'Humidity'], ['wind', 'Wind'], ['desc', 'Description'], ['details', 'Rain / UV / Pressure / Cloud'], ['hourly', 'Hourly Strip'], ['sun', 'Sunrise / Sunset']];

/** Weather card display toggles + day count + mini-chart toggles. */
function buildWeatherDisplayForm(cfg) {
  var disp = cfg.display || {};
  var charts = cfg.charts || {};
  var days = disp.days != null ? parseInt(disp.days, 10) : 6;
  if (!isFinite(days)) days = 6;
  days = Math.max(0, Math.min(6, days));
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Display</legend>';
  html += '<div data-ui="grid2">';
  var fields = WX_DISPLAY_FIELDS;
  for (var i = 0; i < fields.length; i++) {
    var key = fields[i][0], label = fields[i][1], id = 'modal-wx-show-' + key;
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="' + id + '"' + (disp[key] !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="' + id + '">' + label + '</label></span>';
  }
  html += '</div>';
  html += '<label data-ui="field">Forecast Days <input type="number" id="modal-wx-days" min="0" max="6" step="1" value="' + days + '" data-ui="input"></label>';
  html += '</fieldset>';
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Charts</legend>';
  html += '<div data-ui="grid2">';
  html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-wx-chart-ghi"' + (charts.ghi !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-wx-chart-ghi">GHI Curve</label></span>';
  html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-wx-chart-temp"' + (charts.temp === true ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-wx-chart-temp">Temp Curve</label></span>';
  html += '</div></fieldset>';
  return html;
}

/** Weather card alert-rules editor shell. Rows rendered by renderWeatherAlertRows. */
function buildWeatherAlertsForm(cfg) {
  var alerts = Array.isArray(cfg.alerts) ? cfg.alerts : [];
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Alerts (max 4)</legend>';
  html += '<div id="weather-alert-rows"></div>';
  html += '<button type="button" id="weather-alert-add" data-ui="add">+ Add Alert</button>';
  html += '<script id="weather-alert-data" type="application/json">' + JSON.stringify(alerts).replace(/</g, '\\u003c') + '</script>';
  html += '</fieldset>';
  return html;
}

/** Render alert-rule rows (metric/op/value + remove); add capped at 4. */
function renderWeatherAlertRows(container) {
  var dataEl = container.querySelector('#weather-alert-data');
  var rowsEl = container.querySelector('#weather-alert-rows');
  if (!dataEl || !rowsEl) return;
  var alerts = [];
  try { alerts = JSON.parse(dataEl.textContent); } catch(e) {}
  if (!Array.isArray(alerts)) alerts = [];
  var html = '';
  for (var i = 0; i < alerts.length; i++) {
    var a = alerts[i] || {};
    html += '<div class="wx-alert-row" data-ui="list-row">';
    html += '<select class="wx-alert-metric" data-ui="input grow">';
    for (var m = 0; m < WX_ALERT_METRICS.length; m++) {
      html += '<option value="' + WX_ALERT_METRICS[m] + '"' + (a.metric === WX_ALERT_METRICS[m] ? ' selected' : '') + '>' + WX_ALERT_METRICS[m] + '</option>';
    }
    html += '</select>';
    html += '<select class="wx-alert-op" data-ui="input narrow">';
    for (var o = 0; o < WX_ALERT_OPS.length; o++) {
      html += '<option value="' + escHtml(WX_ALERT_OPS[o]) + '"' + (a.op === WX_ALERT_OPS[o] ? ' selected' : '') + '>' + escHtml(WX_ALERT_OPS[o]) + '</option>';
    }
    html += '</select>';
    html += '<input type="number" step="any" class="wx-alert-value" value="' + escHtml(a.value != null ? String(a.value) : '') + '" placeholder="value" data-ui="input grow">';
    html += '<button type="button" class="wx-alert-remove row-remove-btn" data-idx="' + i + '" aria-label="Remove">✕</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;
  var addBtn = container.querySelector('#weather-alert-add');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      if (!Array.isArray(current)) current = [];
      if (current.length >= 4) return;
      current.push({ metric: 'temp', op: '>', value: '' });
      dataEl.textContent = JSON.stringify(current);
      renderWeatherAlertRows(container);
    };
  }
  rowsEl.querySelectorAll('.wx-alert-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      if (!Array.isArray(current)) current = [];
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderWeatherAlertRows(container);
    };
  });
}

/** The Equipment card: its title and two switches. The details themselves are typed on the card, by a signed-in user. */
function buildEquipmentForm(block) {
  var cfg = block.config || {};
  var title = cfg.title === undefined ? 'Equipment' : cfg.title;
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Config</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-equipment-title" value="' + escHtml(title) + '" data-ui="input"></label>';
  [['sources', 'Show where each value came from (from device, you entered, calculated)', cfg.showSources !== false], ['checks', 'Show the Checks tab (signed-in users only)', cfg.showChecks !== false]].forEach(function (t) {
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-equipment-' + t[0] + '"' + (t[2] ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-equipment-' + t[0] + '">' + t[1] + '</label></span>';
  });
  html += '<p data-ui="help">The make, model, dates and battery are entered with Edit details on the card itself. Visitors see the card only when you share it there, and never the serial numbers, dates or checks.</p>';
  return html + '</fieldset>';
}

/** The Sun tracker and Sky map cards: only a title. The place and panels come from Settings > Forecast; sharing is switched on the card itself. */
function buildSunForm(block) {
  var cfg = block.config || {};
  var title = cfg.title === undefined ? (block.type === 'sky-map' ? 'Sky map' : 'Sun tracker') : cfg.title;
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Config</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-sun-title" value="' + escHtml(title) + '" data-ui="input"></label>';
  html += '<p data-ui="help">The location and the panels are the ones in Settings &gt; Forecast. Visitors see the sun cards only when you switch it on at the foot of a card, and then with the location rounded to about 110 km.</p>';
  return html + '</fieldset>';
}

/** The Hardware and software card: only its title. Sharing with visitors is switched on the card itself, by a signed-in user. */
function buildHardwareForm(block) {
  var cfg = block.config || {};
  var title = cfg.title === undefined ? 'System' : cfg.title;
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Config</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-hardware-title" value="' + escHtml(title) + '" data-ui="input"></label>';
  html += '<p data-ui="help">Everything shown is read from the computer itself. Visitors see the card only when you switch it on at the foot of the card, and never its host name, network address, backups or database size.</p>';
  return html + '</fieldset>';
}

function buildSimpleForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Config</legend>';

  if (block.type === 'savings-summary') {
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" data-ui="input"></label>';
    html += '<div data-ui="row">';
    html += '<span data-ui="row-label">Metric</span>';
    html += '<div data-ui="grow">' + metricSelect(cfg.savings_metric || '', 'modal-simple-metric') + '</div>';
    html += '</div>';
    html += '<p data-ui="help">The periods to show.</p>';
    html += '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(9rem,1fr));gap:8px 16px;margin-bottom:8px">';
    SAVINGS_PERIODS.forEach(function (p) {
      // Year is new, so off unless chosen; the rest were always shown.
      var on = p[2] ? cfg[p[0]] === true : cfg[p[0]] !== false;
      html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-savings-' + p[0] + '"' + (on ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-savings-' + p[0] + '">' + p[1] + '</label></span>';
    });
    html += '</div>';
  } else if (block.type === 'forecast-pvtoday') {
    html += '<label data-ui="field">Location Name <input type="text" id="modal-simple-title" value="' + escHtml(cfg.location_name || '') + '" data-ui="input"></label>';
    html += '<div data-ui="row">';
    html += '<span data-ui="row-label">Metric</span>';
    html += '<div data-ui="grow">' + metricSelect((cfg.metrics || {}).generated || '', 'modal-simple-metric') + '</div>';
    html += '</div>';
  } else if (block.type === 'energy-totals') {
    var etPicked = Array.isArray(cfg.show) && cfg.show.length ? cfg.show : ['grid_export', 'grid_import', 'consumption', 'solar'];
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" placeholder="No title" data-ui="input"></label>';
    html += '<p data-ui="help">Show</p><div class="ps-toggles">';
    [['grid_export', 'To grid'], ['grid_import', 'From grid'], ['consumption', 'Consumption (with forecast)'], ['solar', 'Solar (with forecast)'], ['battery_charge', 'Battery in'], ['battery_discharge', 'Battery out']].forEach(function(t) {
      html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" class="et-pick" data-key="' + t[0] + '" id="modal-et-' + t[0] + '"' + (etPicked.indexOf(t[0]) !== -1 ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-et-' + t[0] + '">' + t[1] + '</label></span>';
    });
    html += '</div>';
    html += buildBreakdownFields(cfg);
  } else if (block.type === 'energy-tabs') {
    var etTabs = Array.isArray(cfg.tabs) && cfg.tabs.length ? cfg.tabs : [{ type: 'energy-day' }, { type: 'energy-flows' }, { type: 'energy-costs' }];
    var etTypes = [['', 'No tab'], ['energy-day', 'Energy day'], ['energy-flows', 'Energy flows'], ['energy-costs', 'Costs and earnings'], ['energy-totals', 'Day totals']];
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" placeholder="No title" data-ui="input"></label>';
    html += '<h4 class="ps-subhead">Tabs</h4><p data-ui="help">Up to four, in order. Leave a tab\u2019s name blank to use the card\u2019s name.</p>';
    for (var eti = 0; eti < 4; eti++) {
      var et = etTabs[eti] || {};
      html += '<div data-ui="card"><div data-ui="grid2"><label data-ui="field">Tab ' + (eti + 1) + ' <select id="modal-etab-type-' + eti + '" data-ui="input">' + etTypes.map(function(o) { return '<option value="' + o[0] + '"' + (o[0] === (et.type || '') ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></label>';
      html += '<label data-ui="field">Name <input type="text" id="modal-etab-label-' + eti + '" value="' + escHtml(et.label || '') + '" placeholder="Card name" data-ui="input"></label></div></div>';
    }
    html += buildBreakdownFields(cfg) + '<p data-ui="help">Applies to the Day totals tab.</p>';
  } else if (block.type === 'system-overview') {
    var soExtras = Array.isArray(cfg.extras) ? cfg.extras : [];
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" placeholder="No title" data-ui="input"></label>';
    html += '<label data-ui="field">Inverter image URL <input type="text" id="modal-so-image" value="' + escHtml(cfg.inverter_image || '') + '" placeholder="Optional, https://..." data-ui="input"></label>';
    var soPv = cfg.pv || {};
    html += '<h4 class="ps-subhead">PV split</h4><p data-ui="help">If you have both AC-coupled PV inverters and DC solar chargers (MPPTs), pick a power metric for each to show them separately, with Total solar beside the diagram. Leave both blank for a single Solar value.</p>';
    html += '<div data-ui="grid2"><label data-ui="field">PV inverter ' + metricSelect(soPv.inverter || '', 'modal-so-pvi') + '</label><label data-ui="field">PV charger ' + metricSelect(soPv.charger || '', 'modal-so-pvc') + '</label></div>';
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-so-weather"' + (cfg.showWeather === true ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-so-weather">Weather (from your forecast source)</label></span>';
    var soNames = cfg.names || {};
    html += '<h4 class="ps-subhead">Names</h4><p data-ui="help">Leave a name blank to keep the usual one. With the PV split, Solar names Total solar, and PV inverter and PV charger appear; Weather shows when it is on.</p>';
    html += '<div data-ui="grid2">';
    SO_NAMES.forEach(function (t) {
      html += '<label data-ui="field">' + t[1] + ' <input type="text" id="modal-so-name-' + t[0] + '" value="' + escHtml(soNames[t[0]] || '') + '" placeholder="' + t[2] + '" maxlength="40" data-ui="input"></label>';
    });
    html += '</div>';
    html += buildBreakdownFields(cfg);
    html += '<h4 class="ps-subhead">Extra values</h4><p data-ui="help">Up to three more values beside the diagram, such as a temperature.</p>';
    for (var soi = 0; soi < 3; soi++) {
      var sx = soExtras[soi] || {};
      html += '<div class="so-extra-row" data-ui="card"><label data-ui="field">Metric ' + metricSelect(sx.metric || '', 'modal-so-metric-' + soi) + '</label>';
      html += '<div data-ui="grid2"><label data-ui="field">Label <input type="text" id="modal-so-label-' + soi + '" value="' + escHtml(sx.label || '') + '" placeholder="Metric name" data-ui="input"></label>';
      html += '<label data-ui="field">Unit <input type="text" id="modal-so-unit-' + soi + '" value="' + escHtml(sx.unit || '') + '" placeholder="Auto" data-ui="input"></label></div></div>';
    }
  } else if (block.type === 'energy-costs') {
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" placeholder="Costs and earnings" data-ui="input"></label>';
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-ed-forecast"' + (cfg.showForecast !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-ed-forecast">Show forecast at first</label></span>';
    html += '<p data-ui="help">Uses your prices from Settings \u203a Prices and savings: grid buy and sell price, and battery wear cost. Earlier days are worked out at today\u2019s prices.</p>';
  } else if (block.type === 'energy-flows') {
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" placeholder="Energy flows" data-ui="input"></label>';
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-ed-forecast"' + (cfg.showForecast !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-ed-forecast">Show forecast at first</label></span>';
    html += '<p data-ui="help">Above zero: energy from solar. Below zero: energy from the battery and the grid. The rest of today is forecast from your solar forecast and the battery projection (needs Settings \u203a Prices and savings \u203a Battery capacity).</p>';
  } else if (block.type === 'energy-day') {
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" placeholder="Energy" data-ui="input"></label>';
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-ed-forecast"' + (cfg.showForecast !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-ed-forecast">Show forecast at first</label></span>';
    html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-ed-battery"' + (cfg.showBattery !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-ed-battery">Battery charge panel</label></span>';
    html += '<p data-ui="help">Forecasts use Settings \u203a Prices and savings (battery capacity and lowest charge) and your solar forecast source. The consumption forecast starts after 3 days of history.</p>';
  } else if (block.type === 'peak-bars' || block.type === 'peak-histogram') {
    var pkHist = block.type === 'peak-histogram';
    var pkOpt = function(value, label, current) { return '<option value="' + value + '"' + (String(current) === String(value) ? ' selected' : '') + '>' + label + '</option>'; };
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" placeholder="' + (pkHist ? 'Solar power histogram' : 'Daily peak solar power') + '" data-ui="input"></label>';
    html += '<label data-ui="field">What to chart <select id="modal-pk-source" data-ui="input">' + pkOpt('solar', 'Solar power (from the stored readings)', cfg.source === 'metric' ? 'metric' : 'solar') + pkOpt('metric', 'A metric’s highest value each day', cfg.source === 'metric' ? 'metric' : 'solar') + '</select></label>';
    html += '<label data-ui="field">Metric (when charting a metric) ' + metricSelect(cfg.metric || '', 'modal-pk-metric') + '</label>';
    html += '<div data-ui="grid2"><label data-ui="field">Unit <input type="text" id="modal-pk-unit" value="' + escHtml(cfg.unit || '') + '" placeholder="e.g. W" maxlength="12" data-ui="input"></label>';
    html += '<label data-ui="field">Multiply by <input type="number" id="modal-pk-scale" value="' + escHtml(cfg.scale == null ? '' : String(cfg.scale)) + '" placeholder="1 (0.001 for W to kW)" step="any" data-ui="input"></label></div>';
    html += '<p data-ui="help">Unit and multiply-by apply to a metric; solar power is shown in kW. A “Highest today” combined metric (Settings › Metrics) gives each day’s peak from the day it was saved; solar power has a peak for every day on record.</p>';
    html += '<label data-ui="field">Days shown at first <select id="modal-pk-days" data-ui="input">' + pkOpt(30, '30 days', cfg.days || 30) + pkOpt(90, '90 days', cfg.days) + pkOpt(365, '1 year', cfg.days) + '</select></label>';
    if (pkHist) {
      html += '<label data-ui="field">Count <select id="modal-pk-mode" data-ui="input">' + pkOpt('peaks', 'Days by their peak', cfg.mode === 'time' ? 'time' : 'peaks') + pkOpt('time', 'Hours at each solar power (solar only)', cfg.mode === 'time' ? 'time' : 'peaks') + '</select></label>';
      html += '<label data-ui="field">Bands <input type="number" id="modal-pk-bins" min="4" max="30" step="1" value="' + escHtml(String(cfg.bins || 10)) + '" data-ui="input"></label>';
      html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-pk-night"' + (cfg.includeNight === true ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-pk-night">Count the night (readings under 10 W) in hours at power</label></span>';
    }
    html += '<label data-ui="field">Bar colour <input type="text" id="modal-pk-color" value="' + escHtml(cfg.color || '') + '" placeholder="Solar colour (or a hex like #f59e0b)" data-ui="input"></label>';
  } else if (block.type === 'weather-block') {
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" data-ui="input"></label>';
  } else if (block.type === 'forecast-banner' || block.type === 'forecast-info' || block.type === 'forecast-sparkline') {
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" data-ui="input"></label>';
    if (block.type !== 'forecast-sparkline') {
      var fcDays = parseInt(cfg.days, 10);
      if (!isFinite(fcDays)) fcDays = 3;
      html += '<label data-ui="field">Upcoming days shown <input type="number" id="modal-fc-days" min="1" max="6" step="1" value="' + Math.max(1, Math.min(6, fcDays)) + '" data-ui="input"></label>';
    }
  } else {
    html += '<label data-ui="field">Title <input type="text" id="modal-simple-title" value="' + escHtml(cfg.title || '') + '" data-ui="input"></label>';
  }

  if (WX_SOURCE_TYPES.indexOf(block.type) !== -1) {
    html += weatherSourceSelect(cfg);
    html += buildRestMapForm(cfg);
  }

  html += '</fieldset>';
  if (block.type === 'weather-block') {
    html += buildWeatherDisplayForm(cfg);
    html += buildWeatherAlertsForm(cfg);
  }
  return html;
}

/** Switch Block: entity metric, source, label, action, on/off icons + colors */
function buildSwitchBlockForm(block) {
  var cfg = block.config || {};
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Toggle Switch Config</legend>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Switch</span>';
  html += '<div data-ui="grow">' + switchableSelect(cfg, 'toggle', 'modal-switch') + '</div>';
  html += '</div>';
  if (!switchables.some(function(x) { return switchableFor(x, 'toggle'); })) html += '<p data-ui="help">No switches found. Map a Tuya DP, a Home Assistant switch or an MQTT topic to a metric in Settings → Sources first, or add an inverter or battery that has settings to change (Settings → Sources).</p>';
  html += '<label data-ui="field">Label <input type="text" id="modal-switch-label" value="' + escHtml(cfg.label || '') + '" data-ui="input"></label>';
  html += '<label data-ui="field">Action <input type="text" id="modal-switch-action" value="' + escHtml(cfg.action || 'switch.toggle') + '" placeholder="switch.toggle" data-ui="input"></label>';
  html += '<div data-ui="grid2">';
  html += '<label data-ui="label">On Color <input type="color" id="modal-switch-oncolor" value="' + escHtml(cfg.onColor || '') + '" data-dirty="false" data-ui="color"></label>';
  html += '<label data-ui="label">Off Color <input type="color" id="modal-switch-offcolor" value="' + escHtml(cfg.offColor || '') + '" data-dirty="false" data-ui="color"></label>';
  html += '<label data-ui="label">On Icon <input type="text" id="modal-switch-onicon" value="' + escHtml(cfg.onIcon || '') + '" placeholder="🔆" data-ui="input"></label>';
  html += '<label data-ui="label">Off Icon <input type="text" id="modal-switch-officon" value="' + escHtml(cfg.offIcon || '') + '" placeholder="🔅" data-ui="input"></label>';
  html += '</div>';
  html += '<p data-ui="help">On and off icon are short texts shown beside the switch. For a picture on the card, use the icon below.</p>';
  html += iconField('modal-switch-icon', 'Card icon', cfg.icon || '', 'mdi:lightbulb, an image address or an emoji');
  html += '</fieldset>';
  html += controlStyleFields(cfg, 'switch-block', 'modal-switch');
  return html;
}

/**
 * Picker over /api/switchable-entities for toggle cards (kind 'toggle') and
 * state selectors (kind 'select'): one option per entity, grouped by source
 * and device. `prefix` names the form's fields (modal-switch-*, modal-state-*).
 */
/**
 * Can this entry back a card of this kind? Device settings (inverter and battery) are
 * typed: a switch for the toggle, a list for the state select, a number for slider and knob.
 * The Button card does not offer them: it needs a one-shot action.
 */
function switchableFor(s, kind) {
  if (s.source === 'device') return s.deviceKind === (kind === 'select' ? 'select' : kind === 'set' ? 'number' : kind === 'toggle' ? 'switch' : '');
  return !!(kind === 'select' ? s.selectAction : kind === 'set' ? s.setAction : kind === 'button' ? (s.action || s.pressAction) : s.action);
}

function switchableSelect(cfg, kind, prefix) {
  var current = !!cfg.entity, found = false;
  var groups = {}, order = [];
  switchables.forEach(function(s, i) {
    if (!switchableFor(s, kind)) return;
    if (!groups[s.group]) { groups[s.group] = []; order.push(s.group); }
    groups[s.group].push(i);
  });
  var html = '<select id="' + prefix + '-pick" data-ui="input">';
  html += '<option value="">-- select --</option>';
  order.forEach(function(g) {
    html += '<optgroup label="' + escHtml(g) + '">';
    groups[g].forEach(function(i) {
      var s = switchables[i];
      // Match ignoring a missing device: older cards found it from the entity.
      var on = !found && current && s.source === (cfg.source || 'ha') && s.entity === cfg.entity && (!cfg.device || cfg.device === s.device);
      if (on) found = true;
      html += '<option value="' + i + '"' + (on ? ' selected' : '') + '>' + escHtml(s.label) + '</option>';
    });
    html += '</optgroup>';
  });
  // A saved card whose entity isn't listed (removed from Sources) keeps working.
  if (current && !found) html += '<option value="keep" selected>' + escHtml(cfg.entity) + ' (' + escHtml(cfg.source || 'ha') + ', not in Sources)</option>';
  html += '</select>';
  html += '<input type="hidden" id="' + prefix + '-source" value="' + escHtml(cfg.source || 'ha') + '">';
  html += '<input type="hidden" id="' + prefix + '-device" value="' + escHtml(cfg.device || '') + '">';
  html += '<input type="hidden" id="' + prefix + '-entity" value="' + escHtml(cfg.entity || '') + '">';
  html += '<input type="hidden" id="' + prefix + '-metric" value="' + escHtml(cfg.metric || '') + '">';
  return html;
}

/** Copy the picked entity into the hidden fields, the label and the action. */
function bindSwitchPicker(kind, prefix) {
  var pick = document.getElementById(prefix + '-pick');
  if (!pick) return;
  pick.addEventListener('change', function() {
    var s = switchables[Number(pick.value)];
    if (!s) return;
    // A different control has its own range and unit: the old ones belonged to the one it replaces.
    var before = document.getElementById(prefix + '-entity').value;
    var replaced = !!before && before !== s.entity;
    document.getElementById(prefix + '-source').value = s.source;
    document.getElementById(prefix + '-device').value = s.device || '';
    document.getElementById(prefix + '-entity').value = s.entity;
    document.getElementById(prefix + '-metric').value = s.metric || '';
    var action = document.getElementById(prefix + '-action');
    // A device setting is changed through /api/controls/change, not by an action name.
    if (action) action.value = s.source === 'device' ? '' : kind === 'select' ? s.selectAction : kind === 'set' ? s.setAction : kind === 'button' ? (s.action || s.pressAction) : s.action;
    var label = document.getElementById(prefix + '-label') || document.getElementById(prefix + '-name');
    if (label && !label.value.trim()) label.value = s.source === 'device' ? s.label : (s.metric || s.entity);
    if (kind === 'select' && s.source === 'ha') fillStatesFromHA(s);
    if (kind === 'set' && s.source === 'ha') fillRangeFromHA(s, replaced);
    if (kind === 'select' && s.source === 'device') fillStatesFromDevice(s);
    if (kind === 'set' && s.source === 'device') fillRangeFromDevice(s, replaced);
    if (kind === 'button') onButtonPicked(s, prefix);
  });
}

/** A device setting with a list of choices fills in its own states, unless some were typed. */
function fillStatesFromDevice(s) {
  var dataEl = document.getElementById('state-data');
  if (!dataEl || !Array.isArray(s.options) || !s.options.length) return;
  var current = [];
  try { current = JSON.parse(dataEl.textContent); } catch (e) {}
  var typed = Array.prototype.some.call(document.querySelectorAll('.state-value'), function(el) { return el.value.trim(); });
  if (current.length || typed) return; // never overwrite states someone entered
  dataEl.textContent = JSON.stringify(s.options.map(function(o) { return { value: o.value, label: o.label }; }));
  renderStateSelectRows(document);
}

/** A device setting knows its own range, step and unit: fill in what is still empty. */
function fillRangeFromDevice(s, replace) {
  [['min', s.min], ['max', s.max], ['step', s.step], ['unit', s.unit]].forEach(function(pair) {
    var el = document.getElementById('modal-num-' + pair[0]);
    if (el && pair[1] != null && pair[1] !== '' && (replace || !String(el.value).trim())) el.value = pair[1];
  });
}

/** A selector with no states yet takes the HA entity's own options or modes. */
function fillStatesFromHA(s) {
  var dataEl = document.getElementById('state-data');
  if (!dataEl) return;
  var current = [];
  try { current = JSON.parse(dataEl.textContent); } catch (e) {}
  var typed = Array.prototype.some.call(document.querySelectorAll('.state-value'), function(el) { return el.value.trim(); });
  if (current.length || typed) return; // never overwrite states someone entered
  fetch('/api/ha/entity-actions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({ device: s.device, entityId: s.entity })
  }).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
    var m = (d && d.modes) || {};
    var list = (m.options && m.options.length) ? m.options : (m.hvac_modes && m.hvac_modes.length) ? m.hvac_modes : (m.preset_modes || []);
    if (!list.length || !document.getElementById('state-data')) return;
    dataEl.textContent = JSON.stringify(list.map(function(v) { return { value: String(v), label: String(v).replace(/_/g, ' ').replace(/^./, function(c) { return c.toUpperCase(); }) }; }));
    renderStateSelectRows(document);
  }).catch(function() { /* states stay as they are */ });
}

/** Button card: what it controls, tap action, icons (on / off) and state colours. */
function buildButtonCardForm(block) {
  var cfg = block.config || {};
  var tap = cfg.tapAction || 'toggle';
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Button</legend>';
  html += '<div data-ui="row"><span data-ui="row-label">Control</span><div data-ui="grow">' + switchableSelect(cfg, 'button', 'modal-btn') + '</div></div>';
  if (!switchables.some(function(x) { return x.action || x.pressAction; })) html += '<p data-ui="help">Nothing to control yet. Map a Tuya DP, a Home Assistant switch, light or button, or an MQTT topic to a metric in Settings → Sources first.</p>';
  html += '<input type="hidden" id="modal-btn-action" value="' + escHtml(cfg.action || '') + '">';
  html += '<label data-ui="field">Name <input type="text" id="modal-btn-name" value="' + escHtml(cfg.name || '') + '" placeholder="Living room AC" data-ui="input"></label>';
  html += '<label data-ui="field">On tap <select id="modal-btn-tap" data-ui="input">' +
    [['toggle', 'Toggle'], ['on', 'Turn on'], ['off', 'Turn off'], ['press', 'Press (button, scene, script, momentary)'], ['none', 'Nothing (show the state only)']]
      .map(function(o) { return '<option value="' + o[0] + '"' + (o[0] === tap ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></label>';
  html += '</fieldset>';

  html += '<fieldset data-ui="section"><legend data-ui="legend">Icon</legend>';
  html += iconField('modal-btn-icon', 'Icon', cfg.icon || '', 'mdi:power');
  html += iconField('modal-btn-iconoff', 'Icon when off', cfg.iconOff || '', 'Same as above');
  html += '<p data-ui="help">An icon name like mdi:fan (pick one below), an image address or path (/uploads/ac.png), or an emoji.</p>';
  html += '<div class="bc-icon-grid" id="modal-btn-icongrid" role="listbox" aria-label="Icons"></div>';
  html += '</fieldset>';

  html += '<fieldset data-ui="section"><legend data-ui="legend">Look</legend>';
  html += '<div data-ui="grid2">' + optionalColorField('modal-btn-oncolor', 'Icon colour when on', cfg.onColor || '') + optionalColorField('modal-btn-offcolor', 'Icon colour when off', cfg.offColor || '') + '</div>';
  html += '<p data-ui="help">Theme default: amber when on (' + DEFAULT_ON_COLOR + '), blue-grey when off (' + DEFAULT_OFF_COLOR + '), as in Home Assistant. Images keep their own colours.</p>';
  html += '<div data-ui="grid2">';
  html += '<label data-ui="field">Text when on <input type="text" id="modal-btn-ontext" value="' + escHtml(cfg.onText || '') + '" placeholder="On" data-ui="input"></label>';
  html += '<label data-ui="field">Text when off <input type="text" id="modal-btn-offtext" value="' + escHtml(cfg.offText || '') + '" placeholder="Off" data-ui="input"></label>';
  html += '</div>';
  html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-btn-showname"' + (cfg.showName !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-btn-showname">Show the name</label></span>';
  html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-btn-showstate"' + (cfg.showState !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-btn-showstate">Show the state</label></span>';
  html += '</fieldset>';
  html += controlStyleFields(cfg, 'button-card', 'modal-btn');
  return html;
}

/**
 * Layout, sub-label, pill, fill and group: the look of a control card (components/controlStyle.js).
 * `kind`: 'button-card', 'switch-block', 'numctl' or 'state-select'; `prefix` the form's id prefix.
 */
function controlStyleFields(cfg, kind, prefix) {
  var style = controlStyle(cfg, kind);
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Layout</legend>';
  html += '<label data-ui="field">Layout <select id="' + prefix + '-layout" data-ui="input">' + CONTROL_LAYOUTS[kind].map(function(l) {
    return '<option value="' + l + '"' + (l === style.layout ? ' selected' : '') + '>' + escHtml(layoutLabel(kind, l)) + '</option>';
  }).join('') + '</select></label>';
  html += '<label data-ui="field">Sub-label <input type="text" id="' + prefix + '-sub" value="' + escHtml(style.sublabel) + '" placeholder="e.g. Living room" maxlength="40" data-ui="input"></label>';
  if (kind === 'button-card') html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="' + prefix + '-pill"' + (style.pill ? ' checked' : '') + '><span class="slider"></span></label><label for="' + prefix + '-pill">Show the on/off pill</label></span>';
  if (kind !== 'state-select') html += '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="' + prefix + '-fill"' + (style.fill ? ' checked' : '') + '><span class="slider"></span></label><label for="' + prefix + '-fill">' + (kind === 'numctl' ? 'Tint the card with its accent colour' : 'Fill the card with its on colour while on') + '</label></span>';
  html += '<label data-ui="field">Group <input type="text" id="' + prefix + '-group" value="' + escHtml(style.group) + '" placeholder="e.g. Lights" maxlength="24" data-ui="input"></label>';
  html += '<p data-ui="help">The group becomes a filter chip at the top of the Controls page (All, Lights, Security...). Cards with the same group name share a chip.</p>';
  return html + '</fieldset>';
}
/** Put the layout fields back into `config`; values equal to the defaults are left out. */
function readControlStyle(config, kind, prefix) {
  var el = function(id) { return document.getElementById(prefix + '-' + id); };
  var layout = el('layout') ? el('layout').value : '';
  if (layout && layout !== CONTROL_DEFAULT_LAYOUT[kind] && CONTROL_LAYOUTS[kind].indexOf(layout) !== -1) config.layout = layout; else delete config.layout;
  var sub = el('sub') ? el('sub').value.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
  if (sub) config.sublabel = sub; else delete config.sublabel;
  if (el('pill')) config.pill = el('pill').checked; else delete config.pill;
  if (el('fill') && el('fill').checked) config.fill = true; else delete config.fill;
  var group = el('group') ? el('group').value.replace(/\s+/g, ' ').trim().slice(0, 24) : '';
  if (group) config.group = group; else delete config.group;
}
// Choosing a layout with a pill ticks the pill box (the person can still untick it).
document.addEventListener('change', function(e) {
  var t = e.target;
  if (!t || !/-layout$/.test(t.id || '')) return;
  var pill = document.getElementById(t.id.replace(/-layout$/, '-pill'));
  if (pill) pill.checked = layoutHasPill(t.value);
});
/** Name list and live preview for an icon box that is not on a Button form. */
function ensureIconNames() {
  if (!document.getElementById('bc-icon-names')) {
    var dl = document.createElement('datalist');
    dl.id = 'bc-icon-names';
    dl.innerHTML = Object.keys(MDI_ICONS).map(function(n) { return '<option value="mdi:' + n + '">'; }).join('');
    document.body.appendChild(dl);
  }
}
function bindIconPreview(id) {
  ensureIconNames();
  var input = document.getElementById(id);
  if (input) input.addEventListener('input', function() {
    var prev = document.getElementById(id + '-preview');
    if (prev) prev.innerHTML = input.value.trim() ? iconHtml(input.value.trim()) : '';
  });
}

function iconField(id, label, value, placeholder) {
  return '<div data-ui="row"><span data-ui="row-label">' + label + '</span>' +
    '<span class="bc-icon-preview" id="' + id + '-preview" aria-hidden="true">' + (value ? iconHtml(value) : '') + '</span>' +
    '<input type="text" id="' + id + '" value="' + escHtml(value) + '" placeholder="' + escHtml(placeholder) + '" list="bc-icon-names" autocomplete="off" data-ui="input grow" data-icon-target></div>';
}

/** Icons people are likely to want for a device, from its name. */
var ICON_GUESSES = [[/\b(a\/?c|air ?con|aircon)\b/i, 'mdi:air-conditioner'], [/fan/i, 'mdi:fan'], [/light|lamp|bulb/i, 'mdi:lightbulb'], [/cook|stove|oven|hob|induction/i, 'mdi:stove'],
  [/fridge|freezer/i, 'mdi:fridge'], [/server|nas|computer|pc\b/i, 'mdi:desktop-tower-monitor'], [/tv|television/i, 'mdi:television'], [/buzz|bell|alarm|siren/i, 'mdi:bell'],
  [/pump/i, 'mdi:water-pump'], [/heat|boiler|geyser/i, 'mdi:water-boiler'], [/wash/i, 'mdi:washing-machine'], [/kettle/i, 'mdi:kettle'], [/router|wifi/i, 'mdi:router-wireless'],
  [/gate/i, 'mdi:gate'], [/garage/i, 'mdi:garage'], [/generator|gen\b/i, 'mdi:generator-stationary'], [/charger|ev\b/i, 'mdi:ev-station'], [/socket|plug|outlet/i, 'mdi:power-socket-uk']];
function onButtonPicked(s, prefix) {
  prefix = prefix || 'modal-btn';
  var tap = document.getElementById(prefix + '-tap');
  if (tap && s.pressAction && !s.action) tap.value = 'press';
  var icon = document.getElementById(prefix + '-icon');
  if (icon && !icon.value.trim()) {
    var name = (document.getElementById(prefix + '-name') || {}).value || s.metric || s.entity;
    var hit = ICON_GUESSES.find(function(g) { return g[0].test(name); });
    icon.value = hit ? hit[1] : (s.pressAction && !s.action ? 'mdi:gesture-tap-button' : 'mdi:power');
    icon.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

/** Quick actions card: up to six buttons, each with what it controls, a name, icon, tap action and colours. */
function buildQuickActionsForm(block) {
  var cfg = block.config || {};
  var items = Array.isArray(cfg.items) ? cfg.items : [];
  var html = '<fieldset data-ui="section"><legend data-ui="legend">Quick actions</legend>';
  html += '<label data-ui="field">Title <input type="text" id="modal-qa-title" value="' + escHtml(cfg.title || '') + '" placeholder="Optional" data-ui="input"></label>';
  html += '<label data-ui="field">Group <input type="text" id="modal-qa-group" value="' + escHtml(cfg.group || '') + '" maxlength="24" placeholder="Optional, for the filter chips" data-ui="input"></label>';
  html += '<p data-ui="help">Up to six buttons. Leave a button without a control to skip it.</p>';
  html += '</fieldset>';
  for (var i = 0; i < MAX_QUICK_ACTIONS; i++) {
    var it = items[i] || {}, p = 'modal-qa' + i, tap = it.tapAction || 'toggle';
    html += '<fieldset data-ui="section"><legend data-ui="legend">Button ' + (i + 1) + '</legend>';
    html += '<div data-ui="row"><span data-ui="row-label">Control</span><div data-ui="grow">' + switchableSelect(it, 'button', p) + '</div></div>';
    html += '<input type="hidden" id="' + p + '-action" value="' + escHtml(it.action || '') + '">';
    html += '<div data-ui="grid2"><label data-ui="field">Name <input type="text" id="' + p + '-name" value="' + escHtml(it.name || '') + '" data-ui="input"></label>';
    html += '<label data-ui="field">On tap <select id="' + p + '-tap" data-ui="input">' +
      [['toggle', 'Toggle'], ['on', 'Turn on'], ['off', 'Turn off'], ['press', 'Press'], ['none', 'Nothing']]
        .map(function(o) { return '<option value="' + o[0] + '"' + (o[0] === tap ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></label></div>';
    html += iconField(p + '-icon', 'Icon', it.icon || '', 'mdi:power');
    html += '<div data-ui="grid2">' + optionalColorField(p + '-oncolor', 'Colour when on', it.onColor || '') + optionalColorField(p + '-offcolor', 'Colour when off', it.offColor || '') + '</div>';
    html += '</fieldset>';
  }
  return html;
}

/** Icon previews, the name list for typing, and a filterable grid to click. */
function bindButtonCardForm() {
  bindSwitchPicker('button', 'modal-btn');
  if (!document.getElementById('bc-icon-names')) {
    var dl = document.createElement('datalist');
    dl.id = 'bc-icon-names';
    dl.innerHTML = Object.keys(MDI_ICONS).map(function(n) { return '<option value="mdi:' + n + '">'; }).join('');
    document.body.appendChild(dl);
  }
  var grid = document.getElementById('modal-btn-icongrid');
  var target = document.getElementById('modal-btn-icon');
  function renderGrid(filter) {
    if (!grid) return;
    var f = String(filter || '').replace(/^mdi:/, '').toLowerCase();
    var names = Object.keys(MDI_ICONS).filter(function(n) { return !f || n.indexOf(f) !== -1; });
    if (!names.length) names = Object.keys(MDI_ICONS);
    grid.innerHTML = names.map(function(n) {
      return '<button type="button" class="bc-icon-pick" role="option" data-icon="mdi:' + n + '" title="mdi:' + n + '" aria-label="mdi:' + n + '">' + iconHtml('mdi:' + n) + '</button>';
    }).join('');
  }
  document.querySelectorAll('[data-icon-target]').forEach(function(input) {
    input.addEventListener('focus', function() { target = input; renderGrid(input.value); });
    input.addEventListener('input', function() {
      var prev = document.getElementById(input.id + '-preview');
      if (prev) prev.innerHTML = input.value.trim() ? iconHtml(input.value.trim()) : '';
      if (input === target) renderGrid(input.value);
    });
  });
  if (grid) grid.addEventListener('click', function(e) {
    var b = e.target.closest('.bc-icon-pick');
    if (!b || !target) return;
    target.value = b.dataset.icon;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  });
  renderGrid('');
}

/** State Select Block: entity, source, label, action, display style, state-list editor */
// Slider and rotary cards take the same settings: what to set, and the range it can be set to.
function buildNumericControlForm(block) {
  var cfg = block.config || {};
  var knob = block.type === 'rotary-card';
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">' + (knob ? 'Rotary knob' : 'Slider') + ' Config</legend>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Control</span>';
  html += '<div data-ui="grow">' + switchableSelect(cfg, 'set', 'modal-num') + '</div>';
  html += '</div>';
  if (!switchables.some(function(x) { return switchableFor(x, 'set'); })) html += '<p data-ui="help">Nothing to set yet. Map a Home Assistant number or input_number, a Tuya value or an MQTT topic to a metric in Settings → Sources first, or add an inverter or battery that has settings to change.</p>';
  html += '<label data-ui="field">Label <input type="text" id="modal-num-label" value="' + escHtml(cfg.label || '') + '" data-ui="input"></label>';
  html += '<div data-ui="row"><span data-ui="row-label">Action</span>';
  html += '<input type="text" id="modal-num-action" value="' + escHtml(cfg.action || '') + '" placeholder="number.set_value" data-ui="input grow"></div>';
  html += '</fieldset>';
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">Range</legend>';
  html += '<p data-ui="help">The lowest and highest value the control can send, and the step between values. Home Assistant numbers fill these in for you.</p>';
  html += '<div data-ui="row"><span data-ui="row-label">Lowest</span><input type="number" id="modal-num-min" value="' + escHtml(cfg.min == null ? '' : cfg.min) + '" step="any" data-ui="input grow"></div>';
  html += '<div data-ui="row"><span data-ui="row-label">Highest</span><input type="number" id="modal-num-max" value="' + escHtml(cfg.max == null ? '' : cfg.max) + '" step="any" data-ui="input grow"></div>';
  html += '<div data-ui="row"><span data-ui="row-label">Step</span><input type="number" id="modal-num-step" value="' + escHtml(cfg.step == null ? '' : cfg.step) + '" step="any" min="0" placeholder="1" data-ui="input grow"></div>';
  html += '<div data-ui="row"><span data-ui="row-label">Unit</span><input type="text" id="modal-num-unit" value="' + escHtml(cfg.unit || '') + '" placeholder="A, V, %, °C" data-ui="input grow"></div>';
  html += '<div data-ui="row"><span data-ui="row-label">Colour</span><input type="text" id="modal-num-color" value="' + escHtml(cfg.color || '') + '" placeholder="#f59e0b (optional)" data-ui="input grow"></div>';
  html += '</fieldset>';
  html += controlStyleFields(cfg, 'numctl', 'modal-num');
  return html;
}
// A Home Assistant number knows its own range and unit: fill in what is still empty.
function fillRangeFromHA(s, replace) {
  fetch('/api/ha/entity-actions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({ device: s.device, entityId: s.entity })
  }).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
    var m = (d && d.modes) || {};
    [['min', m.min], ['max', m.max], ['step', m.step], ['unit', m.unit]].forEach(function(pair) {
      var el = document.getElementById('modal-num-' + pair[0]);
      if (el && pair[1] != null && (replace || !String(el.value).trim())) el.value = pair[1];
    });
  }).catch(function() { /* the range stays as typed */ });
}

function buildStateSelectForm(block) {
  var cfg = block.config || {};
  var states = Array.isArray(cfg.states) ? cfg.states : [];
  var html = '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">State Select Config</legend>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Control</span>';
  html += '<div data-ui="grow">' + switchableSelect(cfg, 'select', 'modal-state') + '</div>';
  html += '</div>';
  if (!switchables.some(function(x) { return switchableFor(x, 'select'); })) html += '<p data-ui="help">Nothing to control yet. Map a Tuya DP, a Home Assistant select or climate entity, or an MQTT topic to a metric in Settings → Sources first, or add an inverter or battery that has settings to change.</p>';
  html += '<label data-ui="field">Label <input type="text" id="modal-state-label" value="' + escHtml(cfg.label || '') + '" data-ui="input"></label>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Action</span>';
  html += '<input type="text" id="modal-state-action" value="' + escHtml(cfg.action || 'select.select_option') + '" placeholder="select.select_option" data-ui="input grow">';
  html += '</div>';
  html += '<div data-ui="row">';
  html += '<span data-ui="row-label">Display</span>';
  html += '<select id="modal-state-displaystyle" data-ui="input grow">';
  html += '<option value="buttons"' + (cfg.displayStyle !== 'dropdown' ? ' selected' : '') + '>Button group</option>';
  html += '<option value="dropdown"' + (cfg.displayStyle === 'dropdown' ? ' selected' : '') + '>Dropdown</option>';
  html += '</select>';
  html += '</div>';
  html += '</fieldset>';
  html += '<fieldset data-ui="section">';
  html += '<legend data-ui="legend">States</legend>';
  html += '<div id="state-rows"></div>';
  html += '<button type="button" id="state-add-row" data-ui="add">+ Add State</button>';
  html += '</fieldset>';
  html += '<script id="state-data" type="application/json">' + JSON.stringify(states).replace(/</g, '\\u003c') + '</script>';
  html += controlStyleFields(cfg, 'state-select', 'modal-state');
  return html;
}

function renderStateSelectRows(container) {
  var dataEl = container.querySelector('#state-data');
  var states = [];
  try { states = JSON.parse(dataEl.textContent); } catch(e) {}
  var rowsEl = container.querySelector('#state-rows');
  if (!rowsEl) return;
  var html = '';
  for (var i = 0; i < states.length; i++) {
    var st = states[i];
    var val = (st && typeof st === 'object') ? (st.value ?? '') : (st ?? '');
    var lbl = (st && typeof st === 'object' && st.label != null) ? st.label : val;
    var col = (st && typeof st === 'object' && st.color) ? st.color : '';
    html += '<div class="state-row" data-ui="list-row">';
    html += '<input type="text" class="state-value" value="' + escHtml(String(val)) + '" placeholder="value" data-ui="input grow">';
    html += '<input type="text" class="state-label" value="' + escHtml(String(lbl)) + '" placeholder="label" data-ui="input grow">';
    html += '<label data-ui="inline-label"><span class="ed-visually-hidden">Color</span><input type="color" class="state-color" value="' + escHtml(col || '#888888') + '" data-dirty="false" data-ui="swatch"></label>';
    html += '<button type="button" class="state-remove row-remove-btn" data-idx="' + i + '" aria-label="Remove">✕</button>';
    html += '</div>';
  }
  rowsEl.innerHTML = html;

  // Only persist a color if the user actually changed it
  rowsEl.querySelectorAll('.state-color').forEach(function(c) {
    c.addEventListener('input', function() { this.dataset.dirty = 'true'; }, { once: true });
  });

  rowsEl.querySelectorAll('.state-remove').forEach(function(btn) {
    btn.onclick = function() {
      var idx = parseInt(btn.dataset.idx);
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.splice(idx, 1);
      dataEl.textContent = JSON.stringify(current);
      renderStateSelectRows(container);
    };
  });

  var addBtn = container.querySelector('#state-add-row');
  if (addBtn) {
    addBtn.onclick = function() {
      var current = [];
      try { current = JSON.parse(dataEl.textContent); } catch(e) {}
      current.push({ value: '', label: '' });
      dataEl.textContent = JSON.stringify(current);
      renderStateSelectRows(container);
    };
  }
}

// An optional colour: a picker like the other cards' colour settings, plus a
// "theme default" state. A browser colour input always holds a colour (black
// when unset), so the saved value lives in a hidden input under the field's id
// and stays '' until a colour is picked. wireOptionalColors() keeps them in step.
function hexForPicker(value) {
  var v = String(value || '').trim();
  var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (m) return m[1].length === 3 ? '#' + m[1].replace(/./g, '$&$&').toLowerCase() : v.toLowerCase();
  if (!v || typeof document === 'undefined' || !document.createElement) return '';
  try {
    var ctx = document.createElement('canvas').getContext('2d');
    ctx.fillStyle = '#000000'; ctx.fillStyle = v;
    var out = String(ctx.fillStyle);
    if (/^#[0-9a-f]{6}$/i.test(out)) return out;
    var rgb = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(out);
    if (rgb) return '#' + [rgb[1], rgb[2], rgb[3]].map(function(n) { return ('0' + Number(n).toString(16)).slice(-2); }).join('');
  } catch (e) {}
  return '';
}
function optionalColorControl(id, value, valueClass) {
  var v = value == null ? '' : String(value);
  return '<span class="color-opt' + (v ? '' : ' is-default') + '" data-ui="color-opt">' +
    '<input type="color" class="color-opt-picker" value="' + escHtml(hexForPicker(v) || '#888888') + '" data-ui="color">' +
    '<input type="hidden"' + (id ? ' id="' + id + '"' : '') + (valueClass ? ' class="' + valueClass + '"' : '') + ' value="' + escHtml(v) + '">' +
    '<span class="color-opt-note">Theme default</span>' +
    '<button type="button" class="color-opt-reset" title="Go back to the theme colour">Reset</button></span>';
}
function optionalColorField(id, label, value) {
  return '<label data-ui="field">' + label + ' ' + optionalColorControl(id, value) + '</label>';
}

function buildConfigurableGaugeForm(block) {
  var c = block.config || {}, b = c.band || {}, g = c.graph || {};
  function field(key, label, value, type, attrs) {
    var id = 'cg-' + key.replace(/[^a-z0-9]/gi, '-');
    return '<label data-ui="field">' + label + ' <input id="' + id + '" type="' + (type || 'text') + '" value="' + escHtml(value == null ? '' : value) + '" ' + (attrs || 'data-ui="input"') + '></label>';
  }
  function select(key, label, value, choices) {
    return '<label data-ui="field">' + label + ' <select id="cg-' + key + '" data-ui="input">' + choices.map(function(x) { return '<option value="' + x[0] + '"' + (x[0] === value ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select></label>';
  }
  function optionalColor(key, label, value) { return optionalColorField('cg-' + key.replace(/[^a-z0-9]/gi, '-'), label, value); }
  function check(key, label, value) { return '<label><input id="cg-' + key + '" type="checkbox"' + (value ? ' checked' : '') + '> ' + label + '</label>'; }
  var h = '<fieldset data-ui="section"><legend data-ui="legend">Metric and readout</legend><label data-ui="field">Metric ' + metricSelect(c.metric || '', 'cg-metric') + '</label>';
  h += field('title','Title',c.title) + field('unit','Unit',c.unit) + field('min','Minimum',c.min == null ? 0 : c.min,'number','step="any" data-ui="input"') + field('max','Maximum',c.max == null ? 100 : c.max,'number','step="any" data-ui="input"');
  h += field('precision','Decimals',c.precision,'number','min="0" max="6" placeholder="Auto" data-ui="input"') + check('showReadout','Show readout',c.showReadout !== false) + optionalColor('readoutColor','Readout color',c.readoutColor) + field('readoutSize','Readout size (px)',c.readoutSize,'number','min="8" max="48" placeholder="Auto" data-ui="input"');
  h += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Outer band</legend>' + check('band-show','Show band',b.show) + field('band-thickness','Thickness',b.thickness == null ? 8 : b.thickness,'number') + field('band-spacing','Spacing',b.spacing == null ? 3 : b.spacing,'number') + optionalColor('band-trackColor','Track color',b.trackColor);
  h += '<div id="cg-threshold-rows">' + (Array.isArray(b.thresholds) ? b.thresholds : []).map(function(t,i){return '<div data-ui="row" data-threshold-index="' + i + '"><label>Threshold ' + (i+1) + ' <input class="cg-threshold-value" type="number" step="any" value="' + escHtml(t.value) + '"></label><label>Color ' + optionalColorControl('', t.color || '', 'cg-threshold-color') + '</label></div>';}).join('') + '</div><button type="button" id="cg-threshold-add" data-ui="add">Add threshold</button></fieldset>';
  h += '<fieldset data-ui="section"><legend data-ui="legend">Inner ring</legend>' + select('preset','Preset',c.preset || 'continuous',[['continuous','Continuous'],['segmented','Segmented']]) + select('style','Style',c.style || 'flat',[['flat','Flat'],['gradient','Gradient'],['glow','Glow']]);
  h += field('segmentCount','Segment count',c.segmentCount == null ? 12 : c.segmentCount,'number') + field('segmentGap','Segment gap',c.segmentGap == null ? 2 : c.segmentGap,'number') + field('segmentColors','Segment colors (comma-separated)',Array.isArray(c.segmentColors) ? c.segmentColors.join(', ') : '') + optionalColor('arcColor','Arc color',c.arcColor) + optionalColor('gradientEnd','Gradient end',c.gradientEnd) + field('arcThickness','Arc thickness',c.arcThickness == null ? 12 : c.arcThickness,'number') + optionalColor('trackColor','Track color',c.trackColor) + '</fieldset>';
  h += '<fieldset data-ui="section"><legend data-ui="legend">Geometry</legend>' + field('opening','Opening angle',c.opening == null ? 90 : c.opening,'number') + field('rotation','Rotation',c.rotation == null ? 0 : c.rotation,'number') + field('size','Gauge size',c.size == null ? 200 : c.size,'number') + '</fieldset>';
  h += '<fieldset data-ui="section"><legend data-ui="legend">Mini graph</legend>' + check('graph-show','Show graph',g.show) + '<label data-ui="field">Graph metric ' + metricSelect(g.metric || '', 'cg-graph-metric') + '</label>' + select('graph-window','History window',g.window || '1h',[['1h','1 hour'],['6h','6 hours'],['24h','24 hours'],['7d','7 days']]) + select('graph-mode','Graph style',g.mode || 'line',[['line','Line'],['area','Area']]);
  h += field('graph-thickness','Line thickness',g.thickness == null ? 2 : g.thickness,'number') + optionalColor('graph-color','Graph color',g.color) + field('graph-opacity','Fill opacity',g.opacity == null ? .2 : g.opacity,'number','min="0" max="1" step="0.05" data-ui="input"') + check('graph-marker','Endpoint marker',g.marker) + '</fieldset>';
  h += '<fieldset data-ui="section"><legend data-ui="legend">Card surface</legend>' + optionalColor('background','Background',c.background) + optionalColor('borderColor','Border color',c.borderColor) + field('borderWidth','Border width',c.borderWidth == null ? 0 : c.borderWidth,'number') + field('radius','Corner radius',c.radius == null ? 12 : c.radius,'number') + '</fieldset>';
  return h;
}

function buildDualMetricForm(block) {
  var c = block.config || {}, panes = c.panes || {}, style = c.style || {};
  function field(id, label, value, type, attrs) { return '<label data-ui="field">' + label + ' <input id="dm-' + id + '" type="' + (type || 'text') + '" value="' + escHtml(value == null ? '' : value) + '" ' + (attrs || 'data-ui="input"') + '></label>'; }
  function select(id, label, value, options) { return '<label data-ui="field">' + label + ' <select id="dm-' + id + '" data-ui="input">' + options.map(function(o) { return '<option value="' + escHtml(o[0]) + '"' + (o[0] === value ? ' selected' : '') + '>' + escHtml(o[1]) + '</option>'; }).join('') + '</select></label>'; }
  var h = '<fieldset data-ui="section"><legend data-ui="legend">Dual Metric</legend>';
  h += select('preset','Preset',c.preset || 'neutral',[['neutral','Neutral'],['split-fill','Split-fill']]);
  h += field('title','Title',c.title) + field('icon','Icon ID',c.icon) + '<label data-ui="field">Help text <textarea id="dm-help" data-ui="input textarea">' + escHtml(c.helpText || '') + '</textarea></label></fieldset>';
  ['left','right'].forEach(function(side) { var p = panes[side] || {}, cap = side === 'left' ? 'Left' : 'Right';
    h += '<fieldset data-ui="section"><legend data-ui="legend">' + cap + ' pane</legend><label data-ui="field">Metric ' + metricSelect(p.metric || '', 'dm-' + side + '-metric') + '</label>';
    h += field(side + '-label','Label',p.label) + field(side + '-unit','Unit override',p.unit) + field(side + '-precision','Decimals',p.precision,'number','min="0" max="6" step="1" placeholder="Auto" data-ui="input"');
    h += optionalColorField('dm-' + side + '-value-color','Value color',p.valueColor) + optionalColorField('dm-' + side + '-fill-color','Fill color',p.fillColor) + optionalColorField('dm-' + side + '-label-color','Label color',p.labelColor) + optionalColorField('dm-' + side + '-unit-color','Unit color',p.unitColor);
    h += field(side + '-value-font-size','Value font size (px)',p.valueFontSize,'number','min="12" max="96" step="1" placeholder="Auto" data-ui="input"') + field(side + '-label-font-size','Label font size (px)',p.labelFontSize,'number','min="10" max="32" step="1" placeholder="Auto" data-ui="input"') + field(side + '-unit-font-size','Unit font size (px)',p.unitFontSize,'number','min="10" max="32" step="1" placeholder="Auto" data-ui="input"');
    h += select(side + '-align','Alignment',p.align || 'center',[['left','Left'],['center','Center'],['right','Right']]) + '</fieldset>';
  });
  h += '<fieldset data-ui="section"><legend data-ui="legend">Shared style</legend>';
  [['border-color','Border color',style.borderColor],['divider-color','Divider color',style.dividerColor],['header-color','Header color',style.headerColor],['header-text-color','Header text color',style.headerTextColor]].forEach(function(x) { h += optionalColorField('dm-' + x[0],x[1],x[2]); });
  h += field('border-width','Border width',style.borderWidth == null ? 0 : style.borderWidth,'number','min="0" max="8" step="1" data-ui="input"') + field('radius','Corner radius',style.radius == null ? 12 : style.radius,'number','min="0" max="32" step="1" data-ui="input"') + field('padding','Padding',style.padding == null ? 16 : style.padding,'number','min="0" max="32" step="1" data-ui="input"') + field('pane-gap','Pane gap',style.paneGap == null ? 0 : style.paneGap,'number','min="0" max="16" step="1" data-ui="input"') + field('divider-width','Divider width',style.dividerWidth == null ? 2 : style.dividerWidth,'number','min="0" max="8" step="1" data-ui="input"') + '</fieldset>';
  return h;
}

function buildMetricTrendForm(block) {
  var c = block.config || {}, v = c.value || {}, g = c.graph || {}, d = c.display || {}, s = c.style || {};
  function field(id, label, value, type, attrs) {
    return '<label data-ui="field">' + label + ' <input id="mt-' + id + '" type="' + (type || 'text') + '" value="' + escHtml(value == null ? '' : value) + '" ' + (attrs || 'data-ui="input"') + '></label>';
  }
  function select(id, label, value, options) {
    return '<label data-ui="field">' + label + ' <select id="mt-' + id + '" data-ui="input">' + options.map(function(o) { return '<option value="' + escHtml(o[0]) + '"' + (o[0] === value ? ' selected' : '') + '>' + escHtml(o[1]) + '</option>'; }).join('') + '</select></label>';
  }
  function check(id, label, checked) { return '<label data-ui="field"><input id="mt-' + id + '" type="checkbox"' + (checked ? ' checked' : '') + '> ' + label + '</label>'; }
  function sourceSelect(id, source, restMap) {
    var options = [['default','Default source'],['solcast','Solcast'],['open-meteo','Open-Meteo']];
    availableRestSources.forEach(function(n) { options.push(['rest:' + n, n + ' (REST)']); });
    var selected = source || 'default';
    var known = options.some(function(o) { return o[0] === selected; });
    var h = '<label data-ui="field">Forecast source <select id="mt-' + id + '-source-select" data-ui="input">';
    if (!known) h += '<option value="' + escHtml(selected) + '" selected>' + escHtml(selected) + '</option>';
    h += options.map(function(o) { return '<option value="' + escHtml(o[0]) + '"' + (o[0] === selected ? ' selected' : '') + '>' + escHtml(o[1]) + '</option>'; }).join('') + '</select></label>';
    h += '<label data-ui="field">REST field map (JSON) <textarea id="mt-' + id + '-rest-map" data-ui="input textarea">' + escHtml(restMap && typeof restMap === 'object' ? JSON.stringify(restMap) : (restMap || '')) + '</textarea></label>';
    return h;
  }
  var h = '<fieldset data-ui="section"><legend data-ui="legend">Metric Trend</legend>';
  h += select('preset','Preset',c.preset || 'subtle-area',[['subtle-area','Subtle area'],['filled-body','Filled body']]);
  h += field('title','Title',c.title);
  h += '<label data-ui="field">Icon ID <select id="mt-icon" data-ui="input">';
  var iconIds = ['', 'sun', 'sunLine', 'panel', 'battery', 'plug', 'flow', 'chartLine', 'chartArea', 'metricTrend'];
  iconIds.forEach(function(id) { h += '<option value="' + id + '"' + (id === (c.icon || '') ? ' selected' : '') + '>' + (id || 'Default') + '</option>'; });
  h += '</select></label>';
  h += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Value</legend>';
  h += select('value-source','Value source',v.source || 'metric',[['metric','Metric'],['solar-forecast','Solar forecast']]);
  h += '<label data-ui="field">Metric ' + metricSelect(v.metric || '', 'mt-value-metric') + '</label>';
  h += select('forecast-value','Forecast value',v.forecastValue || 'today-total',[['today-total','Today total'],['today-remaining','Today remaining'],['tomorrow-total','Tomorrow total']]);
  h += field('value-unit','Unit override',v.unit,'text','placeholder="Optional supported conversion only" data-ui="input"');
  h += sourceSelect('value',v.forecastSource,v.restMap);
  h += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Optional graph</legend>';
  h += check('graph-enabled','Show graph',!!g.enabled) + select('graph-source','Graph source',g.source || 'none',[['none','None'],['metric-history','Metric history'],['solar-forecast','Solar forecast']]);
  h += '<label data-ui="field">Graph metric ' + metricSelect(g.metric || v.metric || '', 'mt-graph-metric') + '</label>';
  h += select('graph-window','History window',g.window || '1h',[['1h','1 hour'],['6h','6 hours'],['24h','24 hours'],['7d','7 days']]);
  h += select('graph-period','Forecast period',g.forecastPeriod || 'today',[['today','Today'],['tomorrow','Tomorrow']]) + sourceSelect('graph',g.forecastSource,g.restMap);
  h += select('graph-line-style','Line style',g.lineStyle || 'area',[['area','Area'],['line','Line']]);
  h += field('graph-line-width','Line width',g.lineWidth == null ? 2 : g.lineWidth,'number','min="0.5" max="8" step="0.5" data-ui="input"') + check('graph-marker','Marker',!!g.marker);
  h += select('graph-scale','Scale',g.scale || 'auto',[['auto','Automatic'],['manual','Manual']]);
  h += field('graph-min','Minimum',g.min == null ? 0 : g.min,'number','step="any" data-ui="input"') + field('graph-max','Maximum',g.max == null ? 100 : g.max,'number','step="any" data-ui="input"');
  h += '</fieldset><fieldset data-ui="section"><legend data-ui="legend">Display</legend>';
  h += field('precision','Decimals',d.precision,'number','min="0" max="6" step="1" placeholder="Auto" data-ui="input"') + check('compact','Compact number',!!d.compact);
  h += field('value-font-size','Value font size (px)',d.valueFontSize,'number','min="12" max="96" placeholder="Auto" data-ui="input"') + field('unit-font-size','Unit font size (px)',d.unitFontSize,'number','min="12" max="96" placeholder="Auto" data-ui="input"');
  h += select('align','Readout alignment',d.align || 'center',[['left','Left'],['center','Center'],['right','Right']]) + '</fieldset>';
  h += '<fieldset data-ui="section"><legend data-ui="legend">Independent styling</legend>';
  [['header-color','Header color',s.headerColor],['header-text-color','Header text color',s.headerTextColor],['body-fill','Body fill',s.bodyFill],['body-fill-end','Body fill end',s.bodyFillEnd],['value-color','Value color',s.valueColor],['unit-color','Unit color',s.unitColor],['graph-line-color','Graph line color',s.graphLineColor],['graph-fill-color','Graph fill color',s.graphFillColor],['border-color','Border color',s.borderColor]].forEach(function(x) { h += optionalColorField('mt-' + x[0],x[1],x[2]); });
  h += field('gradient-angle','Gradient angle',s.gradientAngle == null ? 180 : s.gradientAngle,'number','min="0" max="360" data-ui="input"') + field('graph-fill-opacity','Graph fill opacity',s.graphFillOpacity == null ? .2 : s.graphFillOpacity,'number','min="0" max="1" step="0.05" data-ui="input"');
  h += field('border-width','Border width',s.borderWidth == null ? 0 : s.borderWidth,'number','min="0" max="8" data-ui="input"') + field('radius','Corner radius',s.radius == null ? 12 : s.radius,'number','min="0" max="32" data-ui="input"') + field('padding','Padding',s.padding == null ? 16 : s.padding,'number','min="0" max="32" data-ui="input"') + '</fieldset>';
  return h;
}

/** Main entry: build the settings form for a given block type */
function buildSettingsForm(block) {
  var type = block.type;
  var html = '';

  // Appearance fields live on the inspector's Style tab (buildAppearanceFields).

  // Type-specific fields
  switch (type) {
    case 'flow-card':
      html += buildFlowCardForm(block);
      break;
    case 'power-flow':
      html += buildPowerFlowForm(block);
      break;
    case 'ring-gauge':
      html += buildRingGaugeForm(block);
      break;
    case 'battery-card':
      html += buildBatteryCardForm(block);
      break;
    case 'status-list':
      html += buildStatusListForm(block);
      break;
    case 'system-hero':
      html += buildSystemHeroForm(block);
      break;
    case 'speedometer':
      html += buildSpeedometerForm(block);
      break;
    case 'flow-rows':
      html += buildFlowRowsForm(block);
      break;
    case 'equipment':
      html += buildEquipmentForm(block);
      break;
    case 'sun-tracker':
    case 'sky-map':
      html += buildSunForm(block);
      break;
    case 'hardware-software':
      html += buildHardwareForm(block);
      break;
    case 'meter-card':
      html += buildMeterCardForm(block);
      break;
    case 'device-card':
      html += buildDeviceCardForm(block);
      break;
    case 'prepaid-meter':
      html += buildPrepaidMeterForm(block);
      break;
    case 'flow-card-2':
    case 'flow-card-square':
    case 'flow-card-square-2':
      html += buildSystemTopologyForm(block);
      break;
    case 'multi-value':
      html += buildMultiValueForm(block);
      break;
    case 'bar-gauge':
      html += buildBarGaugeForm(block);
      break;
    case 'bar-gauge-retro':
      html += buildBarGaugeRetroForm(block);
      break;
    case 'bar-single':
      html += buildBarSingleForm(block);
      break;
    case 'bar-stacked':
      html += buildBarStackedForm(block);
      break;
    case 'bar-threshold':
      html += buildBarThresholdForm(block);
      break;
    case 'metric-trend':
      html += buildMetricTrendForm(block);
      break;
    case 'dual-metric':
      html += buildDualMetricForm(block);
      break;
    case 'configurable-gauge':
      html += buildConfigurableGaugeForm(block);
      break;
    case 'gauge-card':
    case 'half-gauge':
    case 'half-gauge-2':
      html += buildGaugeForm(block);
      break;
    case 'metric-cards':
      html += buildMetricCardsForm(block);
      break;
    case 'data-table-daily':
    case 'data-table-monthly':
      html += buildDataTableForm(block);
      break;
    case 'text-card':
      html += buildTextCardForm(block);
      break;
    case 'text-metric':
      html += buildTextMetricForm(block);
      break;
    case 'iframe-card':
      html += buildIframeCardForm(block);
      break;
    case 'battery-block':
      html += buildBatteryBlockForm(block);
      break;
    case 'grid-card':
      html += buildGridCardForm(block);
      break;
    case 'generator-card':
      html += buildGridCardForm(block, true);
      break;
    case 'chart-power':
      html += buildChartForm(block, true);
      break;
    case 'chart-metric':
      html += buildChartForm(block, true);
      break;
    case 'chart-energy':
      html += buildChartForm(block, false);
      break;
    case 'switch-block':
      html += buildSwitchBlockForm(block);
      break;
    case 'button-card':
      html += buildButtonCardForm(block);
      break;
    case 'quick-actions':
      html += buildQuickActionsForm(block);
      break;
    case 'state-select':
      html += buildStateSelectForm(block);
      break;
    case 'slider-card':
    case 'rotary-card':
      html += buildNumericControlForm(block);
      break;
    default:
      // forecast-*, weather-block, savings-summary, forecast-pvtoday etc.
      html += buildSimpleForm(block);
      break;
  }
  if (BREAKDOWN_VALUE_TYPES.indexOf(block.type) !== -1) html += '<fieldset data-ui="section">' + buildBreakdownFields(block.config || {}) + '</fieldset>';

  return html;
}

/** Gauges, stat cards and the totals tables that can list the parts of a combined total (flow and energy cards add the fields in their own forms). */
var BREAKDOWN_VALUE_TYPES = ['gauge-card', 'configurable-gauge', 'half-gauge', 'half-gauge-2', 'bar-gauge', 'bar-gauge-retro', 'metric-cards', 'multi-value', 'metric-trend', 'dual-metric', 'data-table-daily', 'data-table-monthly'];

/** Read all form values from the modal and update the block's config */
function readSettingsForm(block) {
  var config = Object.assign({}, block.config || {});
  // Small readers for the forms of the newer cards (kept inside this function: the editor tests run it on its own with only a document).
  var readText = function(cfg, key, id) { var v = (document.getElementById(id)?.value || '').trim(); if (v) cfg[key] = v; else delete cfg[key]; };
  var readNumber = function(cfg, key, id) { var v = parseFloat(document.getElementById(id)?.value); if (!isNaN(v)) cfg[key] = v; else delete cfg[key]; };
  var readExtras = function(cfg) {
    var out = [];
    document.querySelectorAll('#xr-rows .rl-row').forEach(function(row) {
      var o = {};
      row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
      if (o.metric) out.push({ metric: o.metric, unit: (o.unit || '').trim(), signed: o.signed === 'true' });
    });
    if (out.length) cfg.extras = out.slice(0, 3); else delete cfg.extras;
  };
  if (block.type === 'dual-metric') {
    var dmGet = function(id) { return document.getElementById('dm-' + id); };
    var dmRaw = function(id, fallback) { var el = dmGet(id); return el ? String(el.value).trim() : String(fallback == null ? '' : fallback); };
    var dmNum = function(id, fallback, min, max, integer) { var raw = dmRaw(id, fallback), n = raw === '' ? NaN : Number(raw); return Number.isFinite(n) && (!integer || Number.isInteger(n)) && n >= min && n <= max ? n : null; };
    // Optional numbers: blank = Auto (saved as null); otherwise must be in range (undefined = invalid).
    var dmOpt = function(id, prior, min, max, integer) { var raw = dmRaw(id, prior == null ? '' : prior); if (raw === '') return null; var n = Number(raw); return Number.isFinite(n) && (!integer || Number.isInteger(n)) && n >= min && n <= max ? n : undefined; };
    var dmColor = function(value) { if (!value) return true; if (typeof CSS !== 'undefined' && CSS.supports) return CSS.supports('color', value); return /^(#[0-9a-f]{3,8}|[a-z]{1,30})$/i.test(value); };
    var priorPanes = config.panes || {}, priorStyle = config.style || {}, dmPreset = dmRaw('preset',config.preset || 'neutral'), dmTitle = dmRaw('title',config.title || ''), dmIcon = dmRaw('icon',config.icon || '');
    if (dmPreset !== 'neutral' && dmPreset !== 'split-fill') return 'Preset must be Neutral or Split-fill.';
    if (dmIcon && ['sun','sunLine','panel','battery','plug','flow','chartLine','chartArea','metricTrend'].indexOf(dmIcon) < 0) return 'Icon must be selected from the allowed icon list.';
    var nextPanes = Object.assign({}, priorPanes);
    ['left','right'].forEach(function(side) { var prior = priorPanes[side] || {}; nextPanes[side] = Object.assign({}, prior); });
    var nextValues = {}, dmErrors = [];
    ['left','right'].forEach(function(side) {
      var prior = priorPanes[side] || {}, metric = dmRaw(side + '-metric',prior.metric || ''), label = dmRaw(side + '-label',prior.label || ''), unit = dmRaw(side + '-unit',prior.unit || '');
      // A pane can wait for its metric; a saved one that is not reporting right now stays.
      if (metric && availableMetrics.indexOf(metric) < 0 && metric !== prior.metric) dmErrors.push(side + ' pane metric must be selected from the available metrics.');
      var precision = dmOpt(side + '-precision',prior.precision,0,6,true), valueFontSize = dmOpt(side + '-value-font-size',prior.valueFontSize,12,96,false), labelFontSize = dmOpt(side + '-label-font-size',prior.labelFontSize,10,32,false), unitFontSize = dmOpt(side + '-unit-font-size',prior.unitFontSize,10,32,false);
      if (precision === undefined) dmErrors.push('Precision must be an integer from 0 to 6, or blank for Auto.');
      if (valueFontSize === undefined) dmErrors.push('Value font size must be between 12 and 96, or blank for Auto.');
      if (labelFontSize === undefined || unitFontSize === undefined) dmErrors.push('Label and unit font sizes must be between 10 and 32, or blank for Auto.');
      var align = dmRaw(side + '-align',prior.align || 'center'); if (['left','center','right'].indexOf(align) < 0) dmErrors.push('Alignment must be left, center, or right.');
      var pane = {metric:metric,label:label,unit:unit,precision:precision,valueColor:dmRaw(side + '-value-color',prior.valueColor || ''),fillColor:dmRaw(side + '-fill-color',prior.fillColor || ''),labelColor:dmRaw(side + '-label-color',prior.labelColor || ''),unitColor:dmRaw(side + '-unit-color',prior.unitColor || ''),valueFontSize:valueFontSize,labelFontSize:labelFontSize,unitFontSize:unitFontSize,align:align};
      ['valueColor','fillColor','labelColor','unitColor'].forEach(function(k) { if (!dmColor(pane[k])) dmErrors.push('Pane colors must be valid CSS colors.'); });
      nextValues[side] = pane;
    });
    var numericStyle = {}, ranges = [['border-width',0,8],['radius',0,32],['padding',0,32],['pane-gap',0,16],['divider-width',0,8]];
    ranges.forEach(function(r) { var key = r[0].replace(/-([a-z])/g,function(_,c){return c.toUpperCase();}), n = dmNum(r[0],priorStyle[key] == null ? ({'borderWidth':0,'radius':12,'padding':16,'paneGap':0,'dividerWidth':2}[key]) : priorStyle[key],r[1],r[2],false); if (n === null) dmErrors.push(key + ' is out of range or non-finite.'); numericStyle[key] = n; });
    var nextStyle = Object.assign({},priorStyle,numericStyle,{borderColor:dmRaw('border-color',priorStyle.borderColor || ''),dividerColor:dmRaw('divider-color',priorStyle.dividerColor || ''),headerColor:dmRaw('header-color',priorStyle.headerColor || ''),headerTextColor:dmRaw('header-text-color',priorStyle.headerTextColor || '')});
    ['borderColor','dividerColor','headerColor','headerTextColor'].forEach(function(k) { if (!dmColor(nextStyle[k])) dmErrors.push('Style colors must be valid CSS colors.'); });
    if (dmErrors.length) return dmErrors[0];
    config.preset = dmPreset; config.title = dmTitle; config.icon = dmIcon; config.helpText = dmRaw('help',config.helpText || '');
    ['left','right'].forEach(function(side) { nextPanes[side] = Object.assign({},priorPanes[side] || {},nextValues[side]); });
    config.panes = nextPanes; config.style = nextStyle;
  }
  if (block.type === 'metric-trend') {
    var mtGet = function(id) { return document.getElementById('mt-' + id); };
    var mtRaw = function(id, fallback) { var el = mtGet(id); return el ? String(el.value).trim() : String(fallback); };
    var mtNum = function(id, fallback, min, max, integer) {
      var raw = mtRaw(id, fallback), n = raw === '' ? NaN : Number(raw);
      if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || n < min || n > max) return null;
      return n;
    };
    var priorValue = config.value || {}, priorGraph = config.graph || {}, priorDisplay = config.display || {}, priorStyle = config.style || {};
    var mtScale = mtRaw('graph-scale', priorGraph.scale || 'auto');
    var graphMin = mtNum('graph-min', priorGraph.min == null ? 0 : priorGraph.min, -Infinity, Infinity, false);
    var graphMax = mtNum('graph-max', priorGraph.max == null ? 100 : priorGraph.max, -Infinity, Infinity, false);
    // Optional numbers: blank = Auto (null); a typed value must be in range.
    var mtOpt = function(id, prior, min, max, integer) { var raw = mtRaw(id, prior == null ? '' : prior); if (raw === '') return { auto: true }; var n = mtNum(id, raw, min, max, integer); return n === null ? null : n; };
    var numeric = [
      [mtOpt('precision',priorDisplay.precision,0,6,true),'Precision must be an integer from 0 to 6, or blank for Auto.'],
      [mtOpt('value-font-size',priorDisplay.valueFontSize,12,96,false),'Value font size must be between 12 and 96, or blank for Auto.'],
      [mtOpt('unit-font-size',priorDisplay.unitFontSize,12,96,false),'Unit font size must be between 12 and 96, or blank for Auto.'],
      [mtNum('graph-line-width',priorGraph.lineWidth == null ? 2 : priorGraph.lineWidth,.5,8,false),'Graph line width must be between 0.5 and 8.'],
      [mtNum('graph-fill-opacity',priorStyle.graphFillOpacity == null ? .2 : priorStyle.graphFillOpacity,0,1,false),'Graph fill opacity must be between 0 and 1.'],
      [mtNum('gradient-angle',priorStyle.gradientAngle == null ? 180 : priorStyle.gradientAngle,0,360,false),'Gradient angle must be between 0 and 360.'],
      [mtNum('border-width',priorStyle.borderWidth == null ? 0 : priorStyle.borderWidth,0,8,false),'Border width must be between 0 and 8.'],
      [mtNum('radius',priorStyle.radius == null ? 12 : priorStyle.radius,0,32,false),'Corner radius must be between 0 and 32.'],
      [mtNum('padding',priorStyle.padding == null ? 16 : priorStyle.padding,0,32,false),'Padding must be between 0 and 32.']
    ];
    for (var mi = 0; mi < numeric.length; mi++) if (numeric[mi][0] === null) return numeric[mi][1];
    if (mtScale === 'manual' && (graphMin === null || graphMax === null || graphMin >= graphMax)) return 'Manual graph minimum and maximum must be finite numbers, and minimum must be less than maximum.';
    var mtParseMap = function(id, prior) {
      var el = mtGet(id), text = el ? el.value.trim() : '';
      if (!text) return {};
      var result;
      try { result = JSON.parse(text); } catch (e) { return null; }
      if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).some(function(k) { return typeof result[k] !== 'string'; })) return null;
      return result;
    };
    var valueRest = mtParseMap('value-rest-map', priorValue.restMap), graphRest = mtParseMap('graph-rest-map', priorGraph.restMap);
    if (valueRest === null || graphRest === null) return 'Forecast field maps must be JSON objects with string values.';
    var nextValue = Object.assign({}, priorValue, {source:mtRaw('value-source',priorValue.source || 'metric'), metric:mtRaw('value-metric',priorValue.metric || ''), forecastValue:mtRaw('forecast-value',priorValue.forecastValue || 'today-total'), unit:mtRaw('value-unit',priorValue.unit || ''), forecastSource:mtRaw('value-source-select',priorValue.forecastSource || 'default'), restMap:valueRest});
    var nextGraph = Object.assign({}, priorGraph, {enabled:!!(mtGet('graph-enabled') ? mtGet('graph-enabled').checked : priorGraph.enabled), source:mtRaw('graph-source',priorGraph.source || 'none'), metric:mtRaw('graph-metric',priorGraph.metric || nextValue.metric || ''), window:mtRaw('graph-window',priorGraph.window || '1h'), forecastPeriod:mtRaw('graph-period',priorGraph.forecastPeriod || 'today'), forecastSource:mtRaw('graph-source-select',priorGraph.forecastSource || 'default'), restMap:graphRest, lineStyle:mtRaw('graph-line-style',priorGraph.lineStyle || 'area'), lineWidth:numeric[3][0], marker:!!(mtGet('graph-marker') ? mtGet('graph-marker').checked : priorGraph.marker), scale:mtScale});
    if (mtScale === 'manual') { nextGraph.min = graphMin; nextGraph.max = graphMax; }
    var autoOr = function(v) { return v && v.auto ? null : v; };
    var nextDisplay = Object.assign({}, priorDisplay, {precision:autoOr(numeric[0][0]), compact:!!(mtGet('compact') ? mtGet('compact').checked : priorDisplay.compact), valueFontSize:autoOr(numeric[1][0]), unitFontSize:autoOr(numeric[2][0]), align:mtRaw('align',priorDisplay.align || 'center')});
    var nextStyle = Object.assign({}, priorStyle);
    [['headerColor','header-color'],['headerTextColor','header-text-color'],['bodyFill','body-fill'],['bodyFillEnd','body-fill-end'],['valueColor','value-color'],['unitColor','unit-color'],['graphLineColor','graph-line-color'],['graphFillColor','graph-fill-color'],['borderColor','border-color']].forEach(function(pair) { nextStyle[pair[0]] = mtRaw(pair[1],priorStyle[pair[0]] || ''); });
    nextStyle.graphFillOpacity = numeric[4][0]; nextStyle.gradientAngle = numeric[5][0]; nextStyle.borderWidth = numeric[6][0]; nextStyle.radius = numeric[7][0]; nextStyle.padding = numeric[8][0];
    config.preset = mtRaw('preset',config.preset || 'subtle-area'); config.title = mtRaw('title',config.title || ''); config.icon = mtRaw('icon',config.icon || '');
    config.value = nextValue; config.graph = nextGraph; config.display = nextDisplay; config.style = nextStyle;
  }
  if (block.type === 'configurable-gauge') {
    var minField = document.getElementById('cg-min'), maxField = document.getElementById('cg-max');
    var minRaw = minField ? String(minField.value).trim() : String(config.min == null ? 0 : config.min).trim();
    var maxRaw = maxField ? String(maxField.value).trim() : String(config.max == null ? 100 : config.max).trim();
    var minValue = minRaw === '' ? NaN : Number(minRaw);
    var maxValue = maxRaw === '' ? NaN : Number(maxRaw);
    if (!Number.isFinite(minValue) || !Number.isFinite(maxValue) || minValue >= maxValue) return 'Minimum and maximum must be finite numbers, and minimum must be less than maximum.';
  }
  // Common appearance
  config.enabled = document.getElementById('modal-enabled')?.checked !== false;
  config.transparent = document.getElementById('modal-transparent')?.checked || false;
  config.bgColor = document.getElementById('modal-bgcolor')?.value || '';
  if (config.bgColor === '#000000' && document.getElementById('modal-bgcolor')?.dataset.dirty !== 'true') config.bgColor = '';
  config.fontColor = document.getElementById('modal-fontcolor')?.value || '';
  if (config.fontColor === '#000000' && document.getElementById('modal-fontcolor')?.dataset.dirty !== 'true') config.fontColor = '';
  config.fontSize = document.getElementById('modal-fontsize')?.value || '';
  // Glass: on or off for this card (empty = the dashboard's), and its own blur and frost (empty = the dashboard's)
  var glassChoice = document.getElementById('modal-glass')?.value;
  if (glassChoice === 'on' || glassChoice === 'off') config.glass = glassChoice; else delete config.glass;
  [['glassBlur', 'modal-glassblur', 0, 40], ['glassFrost', 'modal-glassfrost', 20, 200]].forEach(function(g) {
    var raw = String(document.getElementById(g[1])?.value ?? '').trim();
    var n = raw === '' ? NaN : Number(raw);
    if (Number.isFinite(n)) config[g[0]] = Math.min(g[3], Math.max(g[2], Math.round(n))); else delete config[g[0]];
  });

  // Apply common fields to block
  block.enabled = config.enabled;
  block.transparent = config.transparent;
  block.bgColor = config.bgColor;
  block.fontColor = config.fontColor;
  block.fontSize = config.fontSize;
  ['glass', 'glassBlur', 'glassFrost'].forEach(function(key) {
    if (config[key] === undefined) delete block[key]; else block[key] = config[key];
  });

  var type = block.type;

  switch (type) {
    case 'flow-card': {
      var slots = ['solar','battery_soc','battery_charge','battery_discharge','consumption','grid_import','grid_export'];
      var metrics = {};
      slots.forEach(function(s) {
        var el = document.getElementById('modal-metric-' + s);
        if (el) metrics[s] = el.value || s;
      });
      block.metrics = metrics;
      config.metrics = metrics;
      config.showGauge = document.getElementById('modal-showgauge')?.checked !== false;
      readBreakdownFields(config);
      break;
    }
    case 'ring-gauge': {
      var rgRows = [];
      document.querySelectorAll('#rg-rows .rl-row').forEach(function(row) {
        var o = {};
        row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
        var rmin = parseFloat(o.min), rmax = parseFloat(o.max);
        rgRows.push({ label: (o.label || '').trim(), metric: o.metric || '', unit: (o.unit || '').trim(), min: isNaN(rmin) ? 0 : rmin, max: isNaN(rmax) ? 100 : rmax, color: o.color || '' });
      });
      config.rings = rgRows.slice(0, 3);
      block.metrics = config.rings;
      config.title = (document.getElementById('modal-rg-title')?.value || '').trim();
      var rgIcon = (document.getElementById('modal-rg-icon')?.value || '').trim();
      if (rgIcon) config.icon = rgIcon; else delete config.icon;
      if (document.getElementById('modal-rg-tracks') && !document.getElementById('modal-rg-tracks').checked) config.showTracks = false; else delete config.showTracks;
      break;
    }
    case 'battery-card': {
      var bcMetrics = { soc: document.getElementById('modal-bc-soc')?.value || 'battery_soc', current: document.getElementById('modal-bc-current')?.value || 'battery_current' };
      config.metrics = bcMetrics;
      block.metrics = bcMetrics;
      config.title = (document.getElementById('modal-bc-title')?.value || '').trim();
      if (document.getElementById('modal-bc-showcurrent') && !document.getElementById('modal-bc-showcurrent').checked) config.showCurrent = false; else delete config.showCurrent;
      var bcMax = parseFloat(document.getElementById('modal-bc-currentmax')?.value);
      if (bcMax > 0 && bcMax !== 100) config.currentMax = bcMax; else delete config.currentMax;
      var bcLow = parseFloat(document.getElementById('modal-bc-low')?.value), bcWarn = parseFloat(document.getElementById('modal-bc-warn')?.value);
      if (!isNaN(bcLow) && bcLow !== 20) config.lowAt = bcLow; else delete config.lowAt;
      if (!isNaN(bcWarn) && bcWarn !== 50) config.warnAt = bcWarn; else delete config.warnAt;
      var bcFill = (document.getElementById('modal-bc-fill')?.value || '').trim();
      if (bcFill) config.fillColor = bcFill; else delete config.fillColor;
      var bcChips = [];
      document.querySelectorAll('#bc-rows .rl-row').forEach(function(row) {
        var o = {};
        row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
        if (o.metric) bcChips.push({ label: (o.label || '').trim(), metric: o.metric, unit: (o.unit || '').trim(), color: (o.color || '').trim() });
      });
      config.chips = bcChips.slice(0, 4);
      break;
    }
    case 'status-list': {
      var slRows = [];
      document.querySelectorAll('#sl-rows .rl-row').forEach(function(row) {
        var o = {};
        row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
        var lim = parseFloat(o.limit);
        if (o.metric || o.label) slRows.push({ label: (o.label || '').trim(), metric: o.metric || '', unit: (o.unit || '').trim(), when: o.when || 'on', limit: isNaN(lim) ? 0 : lim, color: (o.color || '').trim() });
      });
      config.rows = slRows.slice(0, 12);
      block.metrics = config.rows;
      config.title = (document.getElementById('modal-sl-title')?.value || '').trim();
      if (document.getElementById('modal-sl-count')?.checked) config.showCount = true; else delete config.showCount;
      if (document.getElementById('modal-sl-value')?.checked) config.showValue = true; else delete config.showValue;
      var slOn = (document.getElementById('modal-sl-onc')?.value || '').trim();
      if (slOn) config.onColor = slOn; else delete config.onColor;
      [['modal-sl-counttext', 'countText'], ['modal-sl-ontext', 'onText'], ['modal-sl-offtext', 'offText']].forEach(function(w) {
        var wv = (document.getElementById(w[0])?.value || '').trim();
        if (wv) config[w[1]] = wv; else delete config[w[1]];
      });
      break;
    }
    case 'system-hero': {
      var shStates = [];
      document.querySelectorAll('#hs-rows .rl-row').forEach(function(row) {
        var o = {};
        row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
        var lim = parseFloat(o.limit);
        if ((o.headline || '').trim() || (o.pill || '').trim()) shStates.push({ metric: o.metric || '', when: o.when || 'on', limit: isNaN(lim) ? 0 : lim, headline: (o.headline || '').trim(), pill: (o.pill || '').trim(), color: (o.color || '').trim() });
      });
      config.states = shStates.slice(0, 8);
      block.metrics = config.states;
      var shImg = (document.getElementById('modal-sh-image')?.value || '').trim();
      if (shImg && !/^(https?:)?\/\//i.test(shImg) && (shImg.charAt(0) !== '/' || shImg.charAt(1) === '/')) return 'The picture must be a web address (https://...) or a path starting with /.';
      if (shImg) config.image = shImg; else delete config.image;
      readText(config, 'title', 'modal-sh-title');
      if (document.getElementById('modal-sh-layout')?.value === 'side') config.layout = 'side'; else delete config.layout;
      readExtras(config);
      break;
    }
    case 'speedometer': {
      var spMetric = document.getElementById('modal-sp-metric')?.value || 'solar';
      config.metric = spMetric;
      block.metrics = [{ metric: spMetric }];
      readText(config, 'unit', 'modal-sp-unit'); readText(config, 'title', 'modal-sp-title'); readText(config, 'color', 'modal-sp-color');
      readText(config, 'ofText', 'modal-sp-of'); readText(config, 'caption', 'modal-sp-caption');
      readNumber(config, 'decimals', 'modal-sp-decimals'); readNumber(config, 'min', 'modal-sp-min'); readNumber(config, 'max', 'modal-sp-max');
      readText(config, 'maxMetric', 'modal-sp-maxmetric'); readText(config, 'peakMetric', 'modal-sp-peakmetric');
      var spStatuses = [];
      document.querySelectorAll('#ss-rows .rl-row').forEach(function(row) {
        var o = {};
        row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
        var slim = parseFloat(o.limit);
        if ((o.text || '').trim()) spStatuses.push({ rule: o.rule || 'near-peak', limit: isNaN(slim) ? 85 : slim, text: (o.text || '').trim(), color: (o.color || '').trim() });
      });
      if (spStatuses.length) config.statuses = spStatuses.slice(0, 4); else delete config.statuses;
      delete config.nearText; delete config.nearPct;   // folded into the statuses
      readExtras(config);
      break;
    }
    case 'flow-rows': {
      var frRows = [];
      document.querySelectorAll('#fr-rows .rl-row').forEach(function(row) {
        var o = {};
        row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
        var fmax = parseFloat(o.max);
        if (o.metric) frRows.push({ label: (o.label || '').trim(), metric: o.metric, unit: (o.unit || '').trim(), color: (o.color || '').trim(), sign: o.sign || 'any', max: isNaN(fmax) ? 0 : fmax });
      });
      config.rows = frRows.slice(0, 8);
      block.metrics = config.rows;
      readText(config, 'title', 'modal-fr-title'); readText(config, 'idleText', 'modal-fr-idletext'); readNumber(config, 'idleBelow', 'modal-fr-idle'); readNumber(config, 'decimals', 'modal-fr-decimals');
      if (document.getElementById('modal-fr-bars') && !document.getElementById('modal-fr-bars').checked) config.showBars = false; else delete config.showBars;
      break;
    }
    case 'prepaid-meter': {
      var pmTitleEl = document.getElementById('modal-pm-title');
      config.title = (pmTitleEl && pmTitleEl.value || '').trim();
      if (document.getElementById('modal-pm-facts') && !document.getElementById('modal-pm-facts').checked) config.showFacts = false; else delete config.showFacts;
      if (document.getElementById('modal-pm-history')?.checked) config.showHistory = true; else delete config.showHistory;
      readNumber(config, 'segments', 'modal-pm-segments'); readNumber(config, 'decimals', 'modal-pm-decimals');
      var pmWords = {};
      ['left', 'daysText', 'outText', 'startText', 'recharge', 'correct', 'undo', 'factUsedToday', 'factAvg', 'factSince', 'factPrice', 'hiddenText', 'offText'].forEach(function(k) {
        var v = (document.getElementById('modal-pm-w-' + k)?.value || '').trim();
        if (v) pmWords[k] = v;
      });
      if (Object.keys(pmWords).length) config.words = pmWords; else delete config.words;
      break;
    }
    case 'meter-card': {
      var mtMetric = document.getElementById('modal-mt-metric')?.value || 'daily_solar';
      config.metric = mtMetric;
      block.metrics = [{ metric: mtMetric }];
      readText(config, 'label', 'modal-mt-label'); readText(config, 'prefix', 'modal-mt-prefix'); readText(config, 'unit', 'modal-mt-unit'); readText(config, 'color', 'modal-mt-color');
      readText(config, 'barMetric', 'modal-mt-barmetric'); readText(config, 'maxMetric', 'modal-mt-maxmetric');
      readNumber(config, 'decimals', 'modal-mt-decimals'); readNumber(config, 'min', 'modal-mt-min'); readNumber(config, 'max', 'modal-mt-max'); readNumber(config, 'segments', 'modal-mt-segments');
      readNumber(config, 'lowAt', 'modal-mt-low'); readNumber(config, 'warnAt', 'modal-mt-warn');
      var mtNotes = [(document.getElementById('modal-mt-note0')?.value || '').trim(), (document.getElementById('modal-mt-note1')?.value || '').trim()];
      if (mtNotes[0] || mtNotes[1]) config.notes = mtNotes; else delete config.notes;
      readExtras(config);
      break;
    }
    case 'device-card': {
      var rowsOf = function(sel) {
        var out = [];
        document.querySelectorAll(sel + ' .rl-row').forEach(function(row) {
          var o = {};
          row.querySelectorAll('[data-k]').forEach(function(el) { o[el.dataset.k] = el.value; });
          out.push(o);
        });
        return out;
      };
      var dvIcon = (document.getElementById('modal-dv-icon')?.value || '').trim();
      if (dvIcon) config.icon = dvIcon; else delete config.icon;
      readText(config, 'title', 'modal-dv-title'); readText(config, 'subtitle', 'modal-dv-subtitle'); readText(config, 'metric', 'modal-dv-metric');
      readText(config, 'prefix', 'modal-dv-prefix'); readText(config, 'unit', 'modal-dv-unit'); readText(config, 'note', 'modal-dv-note');
      readText(config, 'color', 'modal-dv-color'); readText(config, 'barMetric', 'modal-dv-barmetric'); readText(config, 'maxMetric', 'modal-dv-maxmetric'); readText(config, 'barCaption', 'modal-dv-caption');
      readNumber(config, 'decimals', 'modal-dv-decimals'); readNumber(config, 'min', 'modal-dv-min'); readNumber(config, 'max', 'modal-dv-max');
      readNumber(config, 'lowAt', 'modal-dv-low'); readNumber(config, 'warnAt', 'modal-dv-warn');
      if (document.getElementById('modal-dv-showbar')?.checked) config.showBar = true; else delete config.showBar;
      config.statuses = rowsOf('#dst-rows').filter(function(o) { return (o.text || '').trim(); }).map(function(o) {
        var lim = parseFloat(o.limit);
        return { metric: o.metric || '', when: o.when || 'on', limit: isNaN(lim) ? 0 : lim, text: (o.text || '').trim(), color: (o.color || '').trim() };
      }).slice(0, 6);
      config.stats = rowsOf('#dsx-rows').filter(function(o) { return o.metric; }).map(function(o) {
        var d = parseFloat(o.decimals);
        return { label: (o.label || '').trim(), metric: o.metric, unit: (o.unit || '').trim(), decimals: isNaN(d) ? '' : d };
      }).slice(0, 3);
      config.rows = rowsOf('#drw-rows').filter(function(o) { return o.metric; }).map(function(o) {
        var d = parseFloat(o.decimals);
        return { label: (o.label || '').trim(), metric: o.metric, unit: (o.unit || '').trim(), decimals: isNaN(d) ? '' : d, color: (o.color || '').trim(), signed: o.signed === 'true' };
      }).slice(0, 6);
      ['statuses', 'stats', 'rows'].forEach(function(k) { if (!config[k].length) delete config[k]; });
      var dvMetrics = [];
      [{ metric: config.metric }].concat(config.statuses || [], config.stats || [], config.rows || []).forEach(function(m) { if (m && m.metric) dvMetrics.push({ metric: m.metric }); });
      block.metrics = dvMetrics;
      readExtras(config);
      break;
    }
    case 'power-flow': {
      var pslots = ['solar','consumption','battery_charge','battery_discharge','battery_soc','grid_import','grid_export','generator'];
      var pmetrics = {};
      pslots.forEach(function(s) {
        var el = document.getElementById('modal-metric-' + s);
        if (el) pmetrics[s] = el.value || s;
      });
      block.metrics = pmetrics;
      config.metrics = pmetrics;
      config.title = (document.getElementById('modal-pf-title')?.value || '').trim();
      [['modal-pf-grid', 'showGridSource'], ['modal-pf-generator', 'showGenerator'], ['modal-pf-battery', 'showBatterySource'], ['modal-pf-export', 'showGridExport']].forEach(function(o) {
        var box = document.getElementById(o[0]);
        if (box && !box.checked) config[o[1]] = false; else delete config[o[1]];
      });
      break;
    }
    case 'flow-card-2':
    case 'flow-card-square':
    case 'flow-card-square-2': {
      var fslots = ['solar','grid_import','battery_charge','battery_soc','consumption','battery_discharge','grid_export'];
      var fmetrics = {};
      fslots.forEach(function(s) {
        var el = document.getElementById('modal-metric-' + s);
        if (el) fmetrics[s] = el.value || s;
      });
      block.metrics = fmetrics;
      config.metrics = fmetrics;
      config.inverter_image = document.getElementById('modal-inverter-image')?.value || '';
      var dailyBox = document.getElementById('modal-daily-energy');
      if (dailyBox && !dailyBox.checked) config.show_daily_energy = false; else delete config.show_daily_energy;
      readBreakdownFields(config);
      break;
    }
    case 'multi-value': {
      var mvData = document.getElementById('mv-data');
      var mvRows = [];
      try { mvRows = JSON.parse(mvData.textContent); } catch(e) {}
      // Read live inputs to update labels/units before saving
      var labelEls = document.querySelectorAll('.mv-label');
      var unitEls = document.querySelectorAll('.mv-unit');
      var iconEls = document.querySelectorAll('.mv-icon');
      for (var i = 0; i < mvRows.length; i++) {
        if (labelEls[i]) mvRows[i].label = labelEls[i].value;
        var msel = document.getElementById('mv-metric-' + i);
        if (msel) mvRows[i].metric = msel.value;
        if (unitEls[i]) mvRows[i].unit = unitEls[i].value;
        if (iconEls[i]) { if (iconEls[i].value.trim()) mvRows[i].icon = iconEls[i].value.trim(); else delete mvRows[i].icon; }
      }
      block.metrics = mvRows;
      config.metrics = mvRows;
      break;
    }
    case 'bar-gauge': {
      readBarGaugeLook(config);
      var bgData = document.getElementById('bg-data');
      var bgRows = [];
      try { bgRows = JSON.parse(bgData.textContent); } catch(e) {}
      var allLabels = document.querySelectorAll('.bg-label');
      var allUnits = document.querySelectorAll('.bg-unit');
      var allMins = document.querySelectorAll('.bg-min');
      var allMaxs = document.querySelectorAll('.bg-max');
      var allColors = document.querySelectorAll('.bg-color');
      var allGrads = document.querySelectorAll('.bg-gradient');
      for (var j = 0; j < bgRows.length; j++) {
        var labelEl = allLabels[j];
        if (labelEl) bgRows[j].label = labelEl.value;
        var msel2 = document.getElementById('bg-metric-' + j);
        if (msel2) bgRows[j].metric = msel2.value;
        var uel = allUnits[j];
        if (uel) bgRows[j].unit = uel.value;
        var minel = allMins[j];
        if (minel) bgRows[j].min = parseFloat(minel.value) || 0;
        var maxel = allMaxs[j];
        if (maxel) bgRows[j].max = parseFloat(maxel.value) || 100;
        var cel = allColors[j];
        if (cel) bgRows[j].color = cel.value;
        var gel = allGrads[j];
        if (gel) bgRows[j].gradient = gel.value;
      }
      block.metrics = bgRows;
      config.metrics = bgRows;
      break;
    }
    case 'bar-gauge-retro': {
      readBarGaugeLook(config);
      var bgrData = document.getElementById('bgr-data');
      var bgrRows = [];
      try { bgrRows = JSON.parse(bgrData.textContent); } catch(e) {}
      var allBgrLabels = document.querySelectorAll('.bgr-label');
      var allBgrUnits = document.querySelectorAll('.bgr-unit');
      var allBgrMins = document.querySelectorAll('.bgr-min');
      var allBgrMaxs = document.querySelectorAll('.bgr-max');
      var allBgrSegs = document.querySelectorAll('.bgr-segments');
      var allBgrColors = document.querySelectorAll('.bgr-color');
      var allBgrGrads = document.querySelectorAll('.bgr-gradient');
      for (var k = 0; k < bgrRows.length; k++) {
        var labelEl2 = allBgrLabels[k];
        if (labelEl2) bgrRows[k].label = labelEl2.value;
        var msel3 = document.getElementById('bgr-metric-' + k);
        if (msel3) bgrRows[k].metric = msel3.value;
        var uel2 = allBgrUnits[k];
        if (uel2) bgrRows[k].unit = uel2.value;
        var minel2 = allBgrMins[k];
        if (minel2) bgrRows[k].min = parseFloat(minel2.value) || 0;
        var maxel2 = allBgrMaxs[k];
        if (maxel2) bgrRows[k].max = parseFloat(maxel2.value) || 100;
        var selEl = allBgrSegs[k];
        if (selEl) bgrRows[k].segments = parseInt(selEl.value) || 10;
        var cel2 = allBgrColors[k];
        if (cel2) bgrRows[k].color = cel2.value;
        var gel2 = allBgrGrads[k];
        if (gel2) bgrRows[k].gradient = gel2.value;
      }
      block.metrics = bgrRows;
      config.metrics = bgrRows;
      break;
    }
    case 'bar-single': {
      config.metric = document.getElementById('modal-bar-metric')?.value || '';
      var barRangeEl = document.getElementById('modal-bar-range');
      var barRangeVal = barRangeEl ? barRangeEl.value : '';
      config.range = (barRangeVal === '24h' || barRangeVal === '7d') ? barRangeVal : '24h';
      var barBucketEl = document.getElementById('modal-bar-bucket');
      var barBucketVal = barBucketEl ? barBucketEl.value : '';
      config.bucket = (barBucketVal === '15m' || barBucketVal === '1h' || barBucketVal === '1d') ? barBucketVal : '1h';
      var barModeEl = document.getElementById('modal-bar-bandmode');
      config.bandMode = (barModeEl && barModeEl.value === 'fixed') ? 'fixed' : 'auto';
      var barBandsData = document.getElementById('bar-bands-data');
      var barBandsRows = [];
      try { barBandsRows = JSON.parse(barBandsData.textContent); } catch(e) {}
      var allBandTos = document.querySelectorAll('.bar-band-to');
      var allBandColors = document.querySelectorAll('.bar-band-color');
      var bandsOut = [];
      for (var bi = 0; bi < barBandsRows.length; bi++) {
        var toVal = allBandTos[bi] ? parseFloat(allBandTos[bi].value) : NaN;
        if (!isFinite(toVal)) continue;
        var colVal = allBandColors[bi] ? allBandColors[bi].value : '';
        bandsOut.push({ to: toVal, color: colVal || BAR_SINGLE_WARM[bi % BAR_SINGLE_WARM.length] });
      }
      if (!bandsOut.length) {
        bandsOut = BAR_SINGLE_WARM.map(function(c, i) { return { to: (i + 1) * 25, color: c }; });
      }
      config.bands = bandsOut;
      break;
    }
    case 'bar-stacked': {
      var bsRangeEl = document.getElementById('modal-bs-range');
      var bsRangeVal = bsRangeEl ? bsRangeEl.value : '';
      config.range = (bsRangeVal === '24h' || bsRangeVal === '7d') ? bsRangeVal : '24h';
      var bsBucketEl = document.getElementById('modal-bs-bucket');
      var bsBucketVal = bsBucketEl ? bsBucketEl.value : '';
      config.bucket = (bsBucketVal === '15m' || bsBucketVal === '1h' || bsBucketVal === '1d') ? bsBucketVal : '1h';
      var bsAggEl = document.getElementById('modal-bs-agg');
      var bsAggVal = bsAggEl ? bsAggEl.value : '';
      config.agg = (['avg', 'sum', 'min', 'max', 'last'].indexOf(bsAggVal) !== -1) ? bsAggVal : 'avg';
      var bsData = document.getElementById('bs-data');
      var bsRows = [];
      try { bsRows = JSON.parse(bsData.textContent); } catch(e) {}
      var bsLabels = document.querySelectorAll('.bs-label');
      var bsColors = document.querySelectorAll('.bs-color');
      var bsOut = [];
      for (var bsi = 0; bsi < bsRows.length; bsi++) {
        var bsMetricEl = document.getElementById('bs-metric-' + bsi);
        var bsMetric = bsMetricEl ? bsMetricEl.value : '';
        if (!bsMetric) continue;
        var bsLabel = bsLabels[bsi] ? bsLabels[bsi].value : '';
        var bsColor = bsColors[bsi] ? bsColors[bsi].value : '';
        bsOut.push({ label: bsLabel || bsMetric, metric: bsMetric, color: bsColor || BAR_STACKED_WARM[bsOut.length % BAR_STACKED_WARM.length] });
      }
      block.metrics = bsOut;
      config.metrics = bsOut;
      break;
    }
    case 'bar-threshold': {
      config.metric = document.getElementById('modal-bt-metric')?.value || '';
      var btRangeEl = document.getElementById('modal-bt-range');
      var btRangeVal = btRangeEl ? btRangeEl.value : '';
      config.range = (btRangeVal === '24h' || btRangeVal === '7d') ? btRangeVal : '24h';
      var btBucketEl = document.getElementById('modal-bt-bucket');
      var btBucketVal = btBucketEl ? btBucketEl.value : '';
      config.bucket = (btBucketVal === '15m' || btBucketVal === '1h' || btBucketVal === '1d') ? btBucketVal : '1h';
      var btAggEl = document.getElementById('modal-bt-valueagg');
      var btAggVal = btAggEl ? btAggEl.value : '';
      config.valueAgg = (btAggVal === 'avg') ? 'avg' : 'last';
      var btModeEl = document.getElementById('modal-bt-bandmode');
      config.bandMode = (btModeEl && btModeEl.value === 'fixed') ? 'fixed' : 'auto';
      var btBandsData = document.getElementById('bt-bands-data');
      var btBandsRows = [];
      try { btBandsRows = JSON.parse(btBandsData.textContent); } catch(e) {}
      var allBtTos = document.querySelectorAll('.bt-band-to');
      var allBtColors = document.querySelectorAll('.bt-band-color');
      var btBandsOut = [];
      for (var bti = 0; bti < btBandsRows.length; bti++) {
        var btToVal = allBtTos[bti] ? parseFloat(allBtTos[bti].value) : NaN;
        if (!isFinite(btToVal)) continue;
        var btColVal = allBtColors[bti] ? allBtColors[bti].value : '';
        btBandsOut.push({ to: btToVal, color: btColVal || BAR_THRESHOLD_WARM[bti % BAR_THRESHOLD_WARM.length] });
      }
      if (!btBandsOut.length) btBandsOut = BAR_THRESHOLD_WARM.map(function(c, i) { return { to: (i + 1) * 25, color: c }; });
      config.bands = btBandsOut;
      break;
    }
    case 'configurable-gauge': {
      function val(key) { var el = document.getElementById('cg-' + key); return el ? el.value : ''; }
      // A blank field keeps its default; Number('') would otherwise save 0.
      function num(key, fallback) { var raw = String(val(key)).trim(); if (raw === '') return fallback; var n = Number(raw); return Number.isFinite(n) ? n : fallback; }
      function checked(key) { var el = document.getElementById('cg-' + key); return !!(el && el.checked); }
      config.metric = val('metric'); config.title = val('title'); config.unit = val('unit'); config.min = num('min', 0); config.max = num('max', 100);
      config.precision = num('precision', null); config.showReadout = checked('showReadout'); config.readoutColor = val('readoutColor'); config.readoutSize = num('readoutSize', null);
      var thresholdRows = document.querySelectorAll('#cg-threshold-rows [data-ui="row"]');
      config.band = Object.assign({}, config.band || {}, { show: checked('band-show'), thickness: num('band-thickness', 8), spacing: num('band-spacing', 3), trackColor: val('band-trackColor'), thresholds: Array.from(thresholdRows).map(function(row) { var index = row.getAttribute('data-threshold-index'); var prior = index == null ? {} : ((config.band && config.band.thresholds || [])[Number(index)] || {}); var rawValue = row.querySelector('.cg-threshold-value').value; return Object.assign({}, prior, { value: rawValue.trim() === '' ? NaN : Number(rawValue), color: row.querySelector('.cg-threshold-color').value }); }).filter(function(t) { return Number.isFinite(t.value); }) });
      config.preset = val('preset'); config.segmentCount = num('segmentCount', 12); config.segmentGap = num('segmentGap', 2); config.segmentColors = val('segmentColors').split(',').map(function(x) { return x.trim(); }).filter(Boolean);
      config.style = val('style'); config.arcColor = val('arcColor'); config.gradientEnd = val('gradientEnd'); config.arcThickness = num('arcThickness', 12); config.trackColor = val('trackColor');
      config.opening = num('opening', 90); config.rotation = num('rotation', 0); config.size = num('size', 400);
      config.graph = Object.assign({}, config.graph || {}, { show: checked('graph-show'), metric: val('graph-metric'), window: val('graph-window'), mode: val('graph-mode'), thickness: num('graph-thickness', 2), color: val('graph-color'), opacity: num('graph-opacity', .2), marker: checked('graph-marker') });
      config.background = val('background'); config.borderColor = val('borderColor'); config.borderWidth = num('borderWidth', 0); config.radius = num('radius', 12);
      break;
    }
    case 'gauge-card':
    case 'half-gauge':
    case 'half-gauge-2': {
      config.metric = document.getElementById('modal-metric-gauge')?.value || '';
      config.title = document.getElementById('modal-gauge-title')?.value || '';
      config.min = parseFloat(document.getElementById('modal-gauge-min')?.value) || 0;
      config.max = parseFloat(document.getElementById('modal-gauge-max')?.value) || 100;
      config.color = document.getElementById('modal-gauge-color')?.value || '#f59e0b';
      break;
    }
    case 'metric-cards': {
      var mcData = document.getElementById('mc-data');
      var mcRows = [];
      try { mcRows = JSON.parse(mcData.textContent); } catch(e) {}
      var allMcTitles = document.querySelectorAll('.mc-title');
      var allMcUnits = document.querySelectorAll('.mc-unit');
      var allMcIcons = document.querySelectorAll('.mc-icon');
      for (var m = 0; m < mcRows.length; m++) {
        var tEl = allMcTitles[m];
        if (tEl) mcRows[m].title = tEl.value;
        var mmel = document.getElementById('mc-metric-' + m);
        if (mmel) mcRows[m].metric = mmel.value;
        var uel3 = allMcUnits[m];
        if (uel3) mcRows[m].unit = uel3.value;
        var iconEl = allMcIcons[m];
        if (iconEl) { if (iconEl.value.trim()) mcRows[m].icon = iconEl.value.trim(); else delete mcRows[m].icon; }
      }
      block.cards = mcRows;
      break;
    }
    case 'data-table-daily':
    case 'data-table-monthly': {
      var toggles = document.querySelectorAll('.col-toggle');
      var cols = [];
      toggles.forEach(function(t) {
        if (t.checked) {
          var f = t.dataset.field;
          var labels = {consumption_kwh:'Load (kWh)',solar_kwh:'Solar PV (kWh)',battery_charge_kwh:'Battery Charged (kWh)',battery_discharge_kwh:'Battery Discharged (kWh)',grid_import_kwh:'Grid Used (kWh)',grid_export_kwh:'Grid Exported (kWh)',generator_kwh:'Generator (kWh)'};
          cols.push({ field: f, label: labels[f] || f });
        }
      });
      block.columns = cols;
      config.columns = cols;
      config.title = document.getElementById('modal-table-title')?.value || '';
      break;
    }
    case 'text-card': {
      config.content = document.getElementById('modal-text-content')?.value || '';
      break;
    }
    case 'sun-tracker':
    case 'sky-map': {
      config.title = (document.getElementById('modal-sun-title')?.value || '').trim();
      break;
    }
    case 'hardware-software': {
      config.title = (document.getElementById('modal-hardware-title')?.value || '').trim();
      break;
    }
    case 'equipment': {
      config.title = (document.getElementById('modal-equipment-title')?.value || '').trim();
      config.showSources = document.getElementById('modal-equipment-sources')?.checked !== false;
      config.showChecks = document.getElementById('modal-equipment-checks')?.checked !== false;
      break;
    }
    case 'text-metric': {
      config.metric = document.getElementById('modal-metric-textmetric')?.value || '';
      config.label = document.getElementById('modal-textmetric-label')?.value || '';
      config.unit = document.getElementById('modal-textmetric-unit')?.value || '';
      var textIcon = (document.getElementById('modal-textmetric-icon')?.value || '').trim();
      if (textIcon) config.icon = textIcon; else delete config.icon;
      break;
    }
    case 'iframe-card': {
      config.url = document.getElementById('modal-iframe-url')?.value || '';
      break;
    }
    case 'battery-block': {
      var bslots = ['soc','voltage','current','power','temperature'];
      var bmetrics = {};
      bslots.forEach(function(s) {
        var el = document.getElementById('modal-metric-batt-' + s);
        if (el) bmetrics[s] = el.value || '';
      });
      block.metrics = bmetrics;
      config.metrics = bmetrics;
      config.title = document.getElementById('modal-batt-title')?.value || '';
      break;
    }
    case 'grid-card':
    case 'generator-card': {
      // The generator card has no metric of its own: Settings says what "running" is.
      if (block.type === 'grid-card') {
        config.metrics = config.metrics || {};
        config.metrics.grid_status = document.getElementById('modal-metric-grid-status')?.value || '';
      }
      config.showTimeline = document.getElementById('modal-showtimeline')?.checked !== false;
      config.periods = GRID_PERIODS.map(function (p) { return p[0]; }).filter(function (k) { return document.getElementById('modal-grid-period-' + k)?.checked; });
      config.showCost = document.getElementById('modal-grid-showcost')?.checked === true;
      config.showDailyHours = document.getElementById('modal-grid-showdays')?.checked === true;
      config.dailyRange = Number(document.getElementById('modal-grid-dayrange')?.value) || 7;
      if (block.type === 'grid-card') {
        if (document.getElementById('modal-grid-prepaid')?.checked) config.showPrepaid = true; else delete config.showPrepaid;
        readText(config, 'prepaidLeft', 'modal-grid-pp-left'); readText(config, 'prepaidDays', 'modal-grid-pp-days'); readText(config, 'prepaidOut', 'modal-grid-pp-out');
      }
      break;
    }
    case 'chart-power':
    case 'chart-energy':
    case 'chart-metric': {
      if (block.type === 'chart-power') {
        var stat = Object.assign({}, config.stats || {}), numField = function(id, fallback, min, max) { var el=document.getElementById(id), raw=el?String(el.value).trim():String(fallback), n=raw===''?null:Number(raw); return n===null || !Number.isFinite(n) || n<min || n>max ? null : n; };
        // Blank means the default: fit the card, 2px lines, fully opaque.
        var optField = function(id, min, max) { var el=document.getElementById(id), raw=el?String(el.value).trim():''; if (raw==='') return { blank: true }; var n=Number(raw); return Number.isFinite(n) && n>=min && n<=max ? { value: n } : null; };
        var height=optField('pca-height',120,1000), width=optField('pca-width',.5,8), opacity=optField('pca-opacity',0,1);
        if (height===null || width===null || opacity===null) return 'Chart height must be 120\u20131000 px, line width 0.5\u20138 and opacity 0\u20131 (or leave them blank).';
        var nextAppearance=Object.assign({},config.appearance||{}), oldAxes=nextAppearance.axes||{}, nextAxes=Object.assign({},oldAxes), axisError='';
        ['left','right'].forEach(function(side){var prior=oldAxes[side]||{}, unitEl=document.getElementById('pca-'+side+'-unit'), scaleEl=document.getElementById('pca-'+side+'-scale'), axisUnit=unitEl?unitEl.value:(prior.unit||'kW'), axisScale=scaleEl?scaleEl.value:(prior.scale||'linear'), minEl=document.getElementById('pca-'+side+'-min'), maxEl=document.getElementById('pca-'+side+'-max'), minRaw=minEl?minEl.value.trim():'', maxRaw=maxEl?maxEl.value.trim():'', min=minRaw===''?null:Number(minRaw), max=maxRaw===''?null:Number(maxRaw); if(!['W','kW'].includes(axisUnit)||!['linear','logarithmic'].includes(axisScale)||(min!==null&&!Number.isFinite(min))||(max!==null&&!Number.isFinite(max))||(min!==null&&max!==null&&min>=max)){axisError=(side==='left'?'Left':'Right')+' axis: the minimum must be less than the maximum.';return;} nextAxes[side]=Object.assign({},prior,{unit:axisUnit,scale:axisScale,min:min,max:max});});
        if(axisError)return axisError;
        var styleEl=document.getElementById('pca-style'), unitDefaultEl=document.getElementById('pca-unit'), globalLineStyle=styleEl?styleEl.value:(nextAppearance.lineStyle||'solid'), defaultUnit=unitDefaultEl?unitDefaultEl.value:nextAxes.left.unit;
        if(!['solid','dashed','dotted'].includes(globalLineStyle)||!['W','kW'].includes(defaultUnit))return 'Line style or power unit is invalid.';
        var colsEl=document.getElementById('ps-columns-data'), cols=[]; try{cols=JSON.parse(colsEl?.textContent||'[]');}catch(e){}
        var rows=Array.from(document.querySelectorAll('#ps-columns .ps-column-row')), nextCols=[], used=new Set(), validKeys=['mean','max','min','last'];
        for(var pi=0;pi<rows.length;pi++){var row=rows[pi], priorCol=cols[pi]||{}, key=row.querySelector('.ps-key').value, precisionRaw=String(row.querySelector('.ps-precision').value).trim(), precision=precisionRaw===''?null:Number(precisionRaw); if(!validKeys.includes(key)||used.has(key)||(precision!==null&&(!Number.isInteger(precision)||precision<0||precision>6)))return 'Statistics columns need unique keys and precision from 0 to 6.';used.add(key);var col=Object.assign({},priorCol,{key:key,label:row.querySelector('.ps-label').value.slice(0,80),visible:row.querySelector('.ps-visible').checked});if(precision===null)delete col.precision;else col.precision=precision;if(key==='last'){col.showTimestamp=!!row.querySelector('.ps-timestamp')?.checked;var stale=Number(row.querySelector('.ps-stale')?.value);if(!Number.isInteger(stale)||stale<0||stale>604800)return 'Stale time must be between 0 and 604800 seconds.';col.staleAfterSeconds=stale;}nextCols.push(col);}
        var locale=document.getElementById('ps-locale').value.trim()||'auto';if(locale!=='auto'){try{new Intl.NumberFormat(locale);}catch(e){return 'Enter a valid formatting locale.';}}
        var fontSize=numField('ps-fontsize',14,10,24), spacing=numField('ps-spacing',8,0,32);if(fontSize===null||spacing===null)return 'Statistics font size or row spacing is out of range.';
        var textColor=(document.getElementById('ps-color')?.value||'').trim();if(textColor&&textColor!=='theme'&&!/^#[0-9a-f]{6}$/i.test(textColor))return 'Text color must be theme or a six-digit hex color.';
        var oldStyle=stat.tableStyle||{}, tableStyle=Object.assign({},oldStyle,{headerAlign:document.querySelector('[data-ps-style="headerAlign"]')?.value||oldStyle.headerAlign||'start',labelAlign:document.querySelector('[data-ps-style="labelAlign"]').value,valueAlign:document.querySelector('[data-ps-style="valueAlign"]').value,fontWeight:document.querySelector('[data-ps-style="fontWeight"]').value,border:document.querySelector('[data-ps-style="border"]').value,fontSizePx:fontSize,rowSpacingPx:spacing,textColor:textColor||'theme',showSwatches:document.getElementById('ps-swatches').checked,tooltip:document.getElementById('ps-tooltip').checked});
        stat=Object.assign(stat,{enabled:document.getElementById('ps-enabled').checked,titleVisible:document.getElementById('ps-title-visible').checked,headerVisible:document.getElementById('ps-header-visible').checked,includeHiddenSeries:document.getElementById('ps-hidden-series').checked,title:document.getElementById('ps-title').value.slice(0,80),density:document.getElementById('ps-density').value,columns:nextCols,format:Object.assign({},stat.format||{},{locale:locale,grouping:document.getElementById('ps-grouping').checked,zeroDisplay:document.getElementById('ps-zero').value,noData:document.getElementById('ps-nodata').value}),tableStyle:tableStyle});
        var checkedOr=function(id,fallback){var el=document.getElementById(id);return el?el.checked:fallback;};
        nextAppearance=Object.assign(nextAppearance,{lineStyle:globalLineStyle,markers:checkedOr('pca-markers',nextAppearance.markers===true),axisUnit:defaultUnit,legend:checkedOr('pca-legend',nextAppearance.legend!==false),tooltip:checkedOr('pca-tooltip',nextAppearance.tooltip!==false),axes:nextAxes});
        [['height',height],['lineWidth',width],['opacity',opacity]].forEach(function(x){if(x[1].blank)delete nextAppearance[x[0]];else nextAppearance[x[0]]=x[1].value;});
        config.stats=stat;config.appearance=nextAppearance;
      }
      config.hideGrid = document.getElementById('modal-chart-hidegrid')?.checked || false;
      config.fill = document.getElementById('modal-chart-fill')?.checked !== false;
      var chData = document.getElementById('chart-data');
      var chRows = [];
      try { chRows = JSON.parse(chData.textContent); } catch(e) {}
      var allChartLabels = document.querySelectorAll('.chart-label');
      var allChartColors = document.querySelectorAll('.chart-color');
      for (var c = 0; c < chRows.length; c++) {
        var lEl = allChartLabels[c];
        if (lEl) chRows[c].label = lEl.value;
        var cmel = document.getElementById('chart-metric-' + c);
        if (cmel) chRows[c].metric = cmel.value;
        var ccel = allChartColors[c];
        if (ccel) chRows[c].color = ccel.value;
        var uels = document.querySelectorAll('.chart-unit'); if (uels[c]) chRows[c].unit = uels[c].value;
        var sels = document.querySelectorAll('.chart-scale'); if (sels[c]) chRows[c].scale = parseFloat(sels[c].value);
        if (block.type === 'chart-power') {
          var axis=document.querySelectorAll('.chart-axis')[c], unit=document.querySelectorAll('.chart-series-unit')[c], sw=document.querySelectorAll('.chart-series-width')[c], ls=document.querySelectorAll('.chart-series-style')[c], so=document.querySelectorAll('.chart-series-opacity')[c], sm=document.querySelectorAll('.chart-series-markers')[c];
          if((axis&&!['left','right'].includes(axis.value))||(unit&&!['','W','kW'].includes(unit.value))||(ls&&!['','solid','dashed','dotted'].includes(ls.value)))return 'Series axis, unit, or line style is invalid.';
          if(axis)chRows[c].axis=axis.value;if(unit){if(unit.value)chRows[c].unit=unit.value;else delete chRows[c].unit;}
          if(sw){var wraw=sw.value.trim(), wnum=wraw===''?null:Number(wraw);if(wnum!==null&&(!Number.isFinite(wnum)||wnum<.5||wnum>8))return 'Series line width must be from 0.5 to 8.';if(wnum===null)delete chRows[c].lineWidth;else chRows[c].lineWidth=wnum;}
          if(ls){if(ls.value)chRows[c].lineStyle=ls.value;else delete chRows[c].lineStyle;}
          if(so){var oraw=so.value.trim(), onum=oraw===''?null:Number(oraw);if(onum!==null&&(!Number.isFinite(onum)||onum<0||onum>1))return 'Series opacity must be from 0 to 1.';if(onum===null)delete chRows[c].opacity;else chRows[c].opacity=onum;}
          if(sm)chRows[c].markers=sm.checked;
        }
      }
      if (block.type === 'chart-power') {
        var priorSeries = Object.assign({}, config.stats.series || {});
        for (var sc = 0; sc < chRows.length; sc++) {
          var metricKey=String(chRows[sc].metric||''), controls={visible:document.querySelectorAll('.chart-stats-visible')[sc],label:document.querySelectorAll('.chart-stats-label')[sc],precision:document.querySelectorAll('.chart-stats-precision')[sc]};
          if(!metricKey)continue; var oldSeries=priorSeries[metricKey]&&typeof priorSeries[metricKey]==='object'?priorSeries[metricKey]:{};
          var precisionRaw=controls.precision?controls.precision.value.trim():''; if(precisionRaw!==''){var sp=Number(precisionRaw);if(!Number.isInteger(sp)||sp<0||sp>6)return 'Series statistics precision must be an integer from 0 to 6.';oldSeries=Object.assign({},oldSeries,{precision:sp});}else{oldSeries=Object.assign({},oldSeries);delete oldSeries.precision;}
          oldSeries.visible=controls.visible?controls.visible.checked:oldSeries.visible!==false;
          if(controls.label){var override=controls.label.value.trim();if(override)oldSeries.label=override.slice(0,80);else delete oldSeries.label;}
          priorSeries[metricKey]=oldSeries;
        }
        config.stats.series=priorSeries;
      }
      config.datasets = chRows;
      config.title = document.getElementById('modal-chart-title')?.value || '';
      break;
    }
    case 'switch-block': {
      config.entity = document.getElementById('modal-switch-entity')?.value || '';
      config.source = document.getElementById('modal-switch-source')?.value || 'ha';
      config.device = document.getElementById('modal-switch-device')?.value || '';
      config.metric = document.getElementById('modal-switch-metric')?.value || '';
      if (!config.entity) return 'Pick the switch this card controls.';
      config.label = document.getElementById('modal-switch-label')?.value || '';
      config.action = document.getElementById('modal-switch-action')?.value || 'switch.toggle';
      var ocEl = document.getElementById('modal-switch-oncolor');
      config.onColor = ocEl?.value || '';
      if (config.onColor === '#000000' && ocEl?.dataset.dirty !== 'true') config.onColor = '';
      var ofEl = document.getElementById('modal-switch-offcolor');
      config.offColor = ofEl?.value || '';
      if (config.offColor === '#000000' && ofEl?.dataset.dirty !== 'true') config.offColor = '';
      config.onIcon = document.getElementById('modal-switch-onicon')?.value || '';
      config.offIcon = document.getElementById('modal-switch-officon')?.value || '';
      var swIcon = (document.getElementById('modal-switch-icon')?.value || '').trim();
      if (swIcon) config.icon = swIcon; else delete config.icon;
      readControlStyle(config, 'switch-block', 'modal-switch');
      break;
    }
    case 'button-card': {
      var bv = function(id) { var el = document.getElementById('modal-btn-' + id); return el ? String(el.value).trim() : ''; };
      config.source = bv('source') || 'ha';
      config.device = bv('device');
      config.entity = bv('entity');
      config.metric = bv('metric');
      config.action = bv('action');
      config.name = bv('name');
      config.tapAction = bv('tap') || 'toggle';
      config.icon = bv('icon');
      config.iconOff = bv('iconoff');
      config.onColor = bv('oncolor');
      config.offColor = bv('offcolor');
      config.onText = bv('ontext');
      config.offText = bv('offtext');
      config.showName = document.getElementById('modal-btn-showname')?.checked !== false;
      config.showState = document.getElementById('modal-btn-showstate')?.checked !== false;
      readControlStyle(config, 'button-card', 'modal-btn');
      if (!config.entity) return 'Pick what this button controls.';
      break;
    }
    case 'quick-actions': {
      var qv = function(i, id) { var el = document.getElementById('modal-qa' + i + '-' + id); return el ? String(el.value).trim() : ''; };
      var qt = document.getElementById('modal-qa-title'), qg = document.getElementById('modal-qa-group');
      config.title = qt ? qt.value.trim() : '';
      config.group = qg ? qg.value.replace(/\s+/g, ' ').trim().slice(0, 24) : '';
      var qitems = [];
      for (var qi = 0; qi < MAX_QUICK_ACTIONS; qi++) {
        if (!qv(qi, 'entity')) continue;
        qitems.push({
          source: qv(qi, 'source') || 'ha', device: qv(qi, 'device'), entity: qv(qi, 'entity'), metric: qv(qi, 'metric'), action: qv(qi, 'action'),
          name: qv(qi, 'name'), tapAction: qv(qi, 'tap') || 'toggle', icon: qv(qi, 'icon'), onColor: qv(qi, 'oncolor'), offColor: qv(qi, 'offcolor')
        });
      }
      if (!qitems.length) return 'Pick what at least one button controls.';
      config.items = qitems;
      break;
    }
    case 'slider-card':
    case 'rotary-card': {
      var nv = function(id) { var el = document.getElementById('modal-num-' + id); return el ? String(el.value).trim() : ''; };
      var what = type === 'rotary-card' ? 'knob' : 'slider';
      config.entity = nv('entity');
      config.source = nv('source') || 'ha';
      config.device = nv('device');
      config.metric = nv('metric');
      if (!config.entity) return 'Pick what this ' + what + ' controls.';
      config.label = nv('label');
      config.action = nv('action');
      // An inverter or battery setting is changed through its own route, not by an action name.
      if (!config.action && config.source !== 'device') return 'Set the action this ' + what + ' sends (for a Home Assistant number: number.set_value).';
      config.unit = nv('unit');
      if (nv('min') === '' || nv('max') === '') return 'Set the lowest and highest value this ' + what + ' can send.';
      config.min = Number(nv('min')); config.max = Number(nv('max'));
      if (!isFinite(config.min) || !isFinite(config.max)) return 'The lowest and highest values must be numbers.';
      if (config.max <= config.min) return 'The highest value must be above the lowest.';
      if (nv('step') === '') { config.step = 1; }
      else {
        config.step = Number(nv('step'));
        if (!isFinite(config.step) || config.step <= 0) return 'The step must be a number above zero.';
        if (config.step > config.max - config.min) return 'The step is larger than the range.';
      }
      config.color = nv('color');
      if (config.color && !/^#[0-9a-f]{3,8}$/i.test(config.color)) return 'The colour must be a hex colour such as #f59e0b, or empty.';
      readControlStyle(config, 'numctl', 'modal-num');
      break;
    }
    case 'state-select': {
      config.entity = document.getElementById('modal-state-entity')?.value || '';
      config.source = document.getElementById('modal-state-source')?.value || 'ha';
      config.device = document.getElementById('modal-state-device')?.value || '';
      config.metric = document.getElementById('modal-state-metric')?.value || '';
      if (!config.entity) return 'Pick what this selector controls.';
      config.label = document.getElementById('modal-state-label')?.value || '';
      config.action = document.getElementById('modal-state-action')?.value || '';
      config.displayStyle = document.getElementById('modal-state-displaystyle')?.value || 'buttons';
      var stData = document.getElementById('state-data');
      var stRows = [];
      try { stRows = JSON.parse(stData.textContent); } catch(e) {}
      var allVals = document.querySelectorAll('.state-value');
      var allLbls = document.querySelectorAll('.state-label');
      var allCols = document.querySelectorAll('.state-color');
      var outStates = [];
      for (var s = 0; s < stRows.length; s++) {
        var vEl = allVals[s];
        if (!vEl) continue;
        var rowVal = vEl.value;
        var rowLbl = allLbls[s] ? allLbls[s].value : rowVal;
        if (!rowVal && !rowLbl) continue;
        var out = { value: rowVal, label: rowLbl };
        var colEl = allCols[s];
        if (colEl && colEl.dataset.dirty === 'true' && colEl.value) out.color = colEl.value;
        outStates.push(out);
      }
      config.states = outStates;
      readControlStyle(config, 'state-select', 'modal-state');
      break;
    }
    default: {
      // Simple blocks: forecast, savings, weather, pv today
      var titleEl = document.getElementById('modal-simple-title');
      if (titleEl) {
        if (type === 'forecast-pvtoday') config.location_name = titleEl.value;
        else config.title = titleEl.value;
      }
      if (type === 'energy-totals') {
        var etKeys = Array.from(document.querySelectorAll('.et-pick')).filter(function(el) { return el.checked; }).map(function(el) { return el.dataset.key; });
        if (!etKeys.length) return 'Pick at least one value to show.';
        config.show = etKeys;
        readBreakdownFields(config);
      }
      if (type === 'energy-tabs') {
        var etOut = [], etPrior = Array.isArray(config.tabs) ? config.tabs : [];
        for (var etj = 0; etj < 4; etj++) {
          var tEl = document.getElementById('modal-etab-type-' + etj);
          if (!tEl || !tEl.value) continue;
          if (['energy-day', 'energy-flows', 'energy-costs', 'energy-totals'].indexOf(tEl.value) === -1) return 'Pick a card for each tab from the list.';
          var prior = etPrior.find(function(p) { return p && p.type === tEl.value; }) || {};
          etOut.push(Object.assign({}, prior, { type: tEl.value, label: ((document.getElementById('modal-etab-label-' + etj) || {}).value || '').trim().slice(0, 40) }));
        }
        if (!etOut.length) return 'Pick at least one tab.';
        config.tabs = etOut;
        readBreakdownFields(config);
      }
      if (type === 'system-overview') {
        readBreakdownFields(config);
        var soImg = document.getElementById('modal-so-image');
        if (soImg) { var url = soImg.value.trim(); if (url && !/^(https?:)?\/\//i.test(url) && url.charAt(0) !== '/') return 'Inverter image must be a web address (https://...) or a path starting with /.'; if (url) config.inverter_image = url; else delete config.inverter_image; }
        var soOut = [];
        for (var soj = 0; soj < 3; soj++) {
          var sm = document.getElementById('modal-so-metric-' + soj);
          if (sm && sm.value) soOut.push({ metric: sm.value, label: (document.getElementById('modal-so-label-' + soj) || {}).value || '', unit: (document.getElementById('modal-so-unit-' + soj) || {}).value || '' });
        }
        config.extras = soOut;
        var pvi = document.getElementById('modal-so-pvi'), pvc = document.getElementById('modal-so-pvc');
        if (pvi && pvc) {
          if (!!pvi.value !== !!pvc.value) return 'For the PV split, pick both a PV inverter and a PV charger metric, or neither.';
          if (pvi.value && pvi.value === pvc.value) return 'PV inverter and PV charger need different metrics.';
          if (pvi.value) config.pv = { inverter: pvi.value, charger: pvc.value }; else delete config.pv;
        }
        var wx = document.getElementById('modal-so-weather'); if (wx) config.showWeather = wx.checked;
        var soNames = {};
        SO_NAMES.forEach(function (t) {
          var el = document.getElementById('modal-so-name-' + t[0]);
          var v = el ? el.value.trim().slice(0, 40) : '';
          if (v) soNames[t[0]] = v;
        });
        if (Object.keys(soNames).length) config.names = soNames; else delete config.names;
      }
      if (type === 'energy-day' || type === 'energy-flows' || type === 'energy-costs') {
        var edF = document.getElementById('modal-ed-forecast'), edB = type === 'energy-day' ? document.getElementById('modal-ed-battery') : null;
        if (edF) config.showForecast = edF.checked;
        if (edB) config.showBattery = edB.checked;
      }
      if (type === 'peak-bars' || type === 'peak-histogram') {
        var pkSrc = document.getElementById('modal-pk-source').value === 'metric' ? 'metric' : 'solar';
        var pkMetric = document.getElementById('modal-pk-metric').value;
        if (pkSrc === 'metric' && !pkMetric) return 'Pick the metric to chart, or choose solar power.';
        config.source = pkSrc;
        if (pkSrc === 'metric') {
          config.metric = pkMetric;
          var pkUnit = document.getElementById('modal-pk-unit').value.trim().slice(0, 12);
          if (pkUnit) config.unit = pkUnit; else delete config.unit;
          var pkScale = document.getElementById('modal-pk-scale').value.trim();
          if (pkScale !== '') {
            if (!isFinite(Number(pkScale)) || Number(pkScale) === 0) return 'Multiply by must be a number other than zero, or empty.';
            config.scale = Number(pkScale);
          } else delete config.scale;
        } else { delete config.metric; delete config.unit; delete config.scale; }
        config.days = Number(document.getElementById('modal-pk-days').value) || 30;
        var pkColor = document.getElementById('modal-pk-color').value.trim();
        if (pkColor && !/^#[0-9a-f]{6}$/i.test(pkColor)) return 'The bar colour must be a hex colour such as #f59e0b, or empty.';
        if (pkColor) config.color = pkColor; else delete config.color;
        if (type === 'peak-histogram') {
          config.mode = pkSrc === 'solar' && document.getElementById('modal-pk-mode').value === 'time' ? 'time' : 'peaks';
          var pkBins = parseInt(document.getElementById('modal-pk-bins').value, 10);
          if (!isFinite(pkBins) || pkBins < 4 || pkBins > 30) return 'Bands: a whole number from 4 to 30.';
          config.bins = pkBins;
          config.includeNight = document.getElementById('modal-pk-night').checked;
        }
      }
      if (type === 'savings-summary') {
        SAVINGS_PERIODS.forEach(function (p) {
          var el = document.getElementById('modal-savings-' + p[0]);
          if (el) config[p[0]] = el.checked;
        });
      }
      var metEl = document.getElementById('modal-simple-metric');
      if (metEl) {
        if (type === 'savings-summary') config.savings_metric = metEl.value;
        else if (type === 'forecast-pvtoday') {
          config.metrics = config.metrics || {};
          config.metrics.generated = metEl.value;
        }
      }
      // Per-card weather/forecast source. auto = unset (delete key);
      // explicit valid pick persisted; deleted rest: source preserved (T7).
      var srcEl = document.getElementById('modal-simple-source');
      if (srcEl && WX_SOURCE_TYPES.indexOf(type) !== -1) {
        var priorSource = config.source;
        var sv = srcEl.value || 'auto';
        var okRest = sv.indexOf('rest:') === 0 && availableRestSources.indexOf(sv.slice(5)) !== -1;
        if (sv === 'auto') {
          if (priorSource && priorSource.indexOf('rest:') === 0 && availableRestSources.indexOf(priorSource.slice(5)) === -1) config.source = priorSource;
          else delete config.source;
        } else if (sv === 'solcast' || sv === 'open-meteo' || okRest) {
          config.source = sv;
        }
      }
      // Per-card rest_map for rest: sources. Stored as an object on
      // config.rest_map (same shape as S3 alerts/charts); empty textarea or
      // non-rest source deletes the key. Invalid blocks save with inline error.
      if (WX_SOURCE_TYPES.indexOf(type) !== -1) {
        var curSrc = config.source || '';
        if (curSrc.indexOf('rest:') === 0) {
          var rmEl = document.getElementById('modal-restmap');
          var rmRes = validateRestMap(rmEl ? rmEl.value : '');
          if (!rmRes.ok) {
            var rmErrEl = document.getElementById('modal-restmap-error');
            if (rmErrEl) { rmErrEl.textContent = rmRes.error; rmErrEl.style.display = 'block'; }
            return rmRes.error;
          }
          if (rmRes.value && Object.keys(rmRes.value).length) config.rest_map = rmRes.value;
          else delete config.rest_map;
        } else {
          delete config.rest_map;
        }
      }
      var fcDaysEl = document.getElementById('modal-fc-days');
      if (fcDaysEl && (type === 'forecast-banner' || type === 'forecast-info')) {
        var fd = parseInt(fcDaysEl.value, 10);
        config.days = isFinite(fd) ? Math.max(1, Math.min(6, fd)) : 3;
      }
      // Weather-block display/charts/alerts, validated.
      if (type === 'weather-block') {
        var disp = {};
        for (var di = 0; di < WX_DISPLAY_FIELDS.length; di++) {
          var dk = WX_DISPLAY_FIELDS[di][0];
          var dcb = document.getElementById('modal-wx-show-' + dk);
          disp[dk] = dcb ? !!dcb.checked : true;
        }
        var daysEl = document.getElementById('modal-wx-days');
        var wdays = daysEl ? parseInt(daysEl.value, 10) : 6;
        if (!isFinite(wdays)) wdays = 6;
        disp.days = Math.max(0, Math.min(6, wdays));
        config.display = disp;
        var ghiEl = document.getElementById('modal-wx-chart-ghi');
        var tmpEl = document.getElementById('modal-wx-chart-temp');
        config.charts = { ghi: ghiEl ? !!ghiEl.checked : true, temp: tmpEl ? !!tmpEl.checked : false };
        var mEls = document.querySelectorAll('.wx-alert-metric');
        var oEls = document.querySelectorAll('.wx-alert-op');
        var vEls = document.querySelectorAll('.wx-alert-value');
        var alertsOut = [];
        for (var ai = 0; ai < mEls.length && alertsOut.length < 4; ai++) {
          var am = mEls[ai] ? mEls[ai].value : '';
          var ao = oEls[ai] ? oEls[ai].value : '';
          var av = vEls[ai] ? parseFloat(vEls[ai].value) : NaN;
          if (WX_ALERT_METRICS.indexOf(am) === -1) continue;
          if (WX_ALERT_OPS.indexOf(ao) === -1) continue;
          if (!isFinite(av)) continue;
          alertsOut.push({ metric: am, op: ao, value: av });
        }
        config.alerts = alertsOut;
      }
      break;
    }
  }

  if (BREAKDOWN_VALUE_TYPES.indexOf(block.type) !== -1) readBreakdownFields(config);
  block.config = config;
  return null;
}

// ── Block content on the grid ────────────────────────────────────────────

var FORECAST_TYPES = ['forecast-banner', 'forecast-info', 'forecast-sparkline', 'weather-block'];

/** Apply a block's saved styling to its rendered content (shared with the dashboard). */
function applyBlockStyling(content, block) { applyBlockStyle(content, block); }

/** Render a block's component, or null when its type is unknown. */
function buildBlockContent(block) {
  var builder = BLOCK_BUILDERS.get(block.type);
  if (typeof builder !== 'function') return null;
  var content;
  try {
    content = builder(block);
  } catch (e) {
    console.error('Block render failed:', block.type, block.id, e);
    content = document.createElement('div');
    content.className = 'blk-placeholder';
    content.textContent = "This block couldn't be drawn in the editor.";
    return content;
  }
  if (!content) return null;
  // Forecast blocks start hidden (display:none) while waiting for data. In the
  // editor, show them (or a labelled stub) so people can see where they sit.
  if (FORECAST_TYPES.indexOf(block.type) !== -1) {
    content.style.display = '';
    if (!content.querySelector('.fc-body, .wx-body, canvas')) {
      content.innerHTML = '';
      var stub = document.createElement('div');
      stub.className = 'blk-placeholder';
      stub.textContent = blockInfo(block.type).name;
      content.appendChild(stub);
    }
  }
  applyBlockStyling(content, block);
  return content;
}

function fillGridItemContent(inner, block) {
  var info = blockInfo(block.type);
  var known = BLOCK_BUILDERS.has(block.type);
  var hidden = block.enabled === false;

  inner.querySelectorAll('.blk-body, .blk-label, .blk-badge').forEach(function(el) { el.remove(); });
  inner.classList.toggle('is-hidden-block', hidden);
  inner.classList.toggle('is-unknown-block', !known);
  inner.setAttribute('aria-label', info.name + (hidden ? ', hidden on dashboard' : '') + (block.id === selectedBlockId ? ', selected' : ''));

  var label = document.createElement('span');
  label.className = 'blk-label';
  label.textContent = info.name;
  inner.insertBefore(label, inner.firstChild);

  var body = document.createElement('div');
  body.className = 'blk-body';
  var content = known ? buildBlockContent(block) : null;
  if (!content) {
    content = document.createElement('div');
    content.className = 'blk-placeholder';
    content.textContent = known ? info.name : 'Unknown block type "' + block.type + '". It isn\'t shown on the dashboard.';
  }
  // Lay the card out at its dashboard size, then shrink it to fit (see
  // applyPreviewScale), so it looks the way it will on the dashboard.
  var frame = document.createElement('div');
  frame.className = 'dashboard-block blk-scale';
  frame.dataset.blockId = block.id;
  frame.appendChild(content);
  body.appendChild(frame);
  inner.appendChild(body);

  if (hidden) {
    var badge = document.createElement('span');
    badge.className = 'blk-badge';
    badge.innerHTML = icon('eyeOff', 14) + '<span>Hidden on dashboard</span>';
    inner.appendChild(badge);
  }
}

/**
 * Build a single grid-stack-item DOM element for a block definition.
 * @param {object} block - block config {id, type, gridX, gridY, gridW, gridH, ...}
 * @returns {HTMLElement} the grid-stack-item element
 */
function buildGridItem(block) {
  if (!block.id) block.id = newBlockId();
  var info = blockInfo(block.type);
  var item = document.createElement('div');
  item.className = 'grid-stack-item';
  item.dataset.blockId = block.id;
  item.dataset.blockType = block.type;
  item.setAttribute('gs-x', block.gridX ?? 0);
  item.setAttribute('gs-y', block.gridY ?? 0);
  item.setAttribute('gs-w', block.gridW ?? block.colSpan ?? sizeOnGrid(info, editorGrid).w);
  item.setAttribute('gs-h', block.gridH ?? Math.max(1, Math.round((block.rowSpan ?? 200) / CELL_HEIGHT)));
  item.setAttribute('gs-min-w', 1);
  item.setAttribute('gs-min-h', 1);

  var inner = document.createElement('div');
  inner.className = 'grid-stack-item-content';
  inner.tabIndex = 0;
  inner.setAttribute('role', 'group');
  fillGridItemContent(inner, block);
  item.appendChild(inner);
  return item;
}

/** Redraw a block on the grid after its settings change. */
function refreshGridItem(block) {
  var el = gridItemEl(block.id);
  if (!el) return;
  var inner = el.querySelector('.grid-stack-item-content');
  if (inner) fillGridItemContent(inner, block);
  schedulePreview();
}

function updateEmptyState() {
  var tab = currentTab();
  var empty = $('empty-state');
  empty.hidden = !!(tab && tab.layout.length);
  var h = empty.querySelector('h2'), p = empty.querySelector('p');
  if (h && p && !empty.dataset.failed) {
    h.textContent = onControlsTab() ? 'No controls yet' : 'This dashboard is empty';
    p.textContent = onControlsTab()
      ? 'Add a Toggle switch, Button, State select, Slider or Rotary knob from the library. They show on the Controls page, where changes need your password.'
      : 'Add a block from the library to get started.';
  }
}

// ── Preview scale ────────────────────────────────────────────────────────
// The canvas is narrower than the dashboard, and cards are laid out for the
// dashboard's width. Rather than squeezing them, the whole layout is drawn as
// a scaled-down dashboard: rows and gaps shrink by the same factor as the
// columns, and each card is laid out at full size and scaled with CSS.

// GRID_MARGIN applies to each side of a block, so blocks sit 2 × GRID_MARGIN apart,
// the same as the dashboard (GAP in dashboard.js).
// DASHBOARD_MIN_WIDTH: below 768 px the dashboard stacks blocks one per row,
// so the 12-column layout only exists on wider screens; on a phone the editor
// shows it as a miniature of a 1024 px screen instead of squeezing the cards.
var DASHBOARD_MAX_WIDTH = 1400, DASHBOARD_MIN_WIDTH = 1024, DASHBOARD_PAGE_PADDING = 32, GRID_MARGIN = 1;
var previewScale = 1;

/** Width the dashboard's block area has in this browser window (12-column layouts). */
function dashboardWidth() {
  return Math.min(DASHBOARD_MAX_WIDTH, Math.max(DASHBOARD_MIN_WIDTH, window.innerWidth - DASHBOARD_PAGE_PADDING));
}

function applyPreviewScale() {
  var el = $('grid');
  if (!el || !el.clientWidth) return;
  // A dashboard that scales to the screen width is a fixed picture shrunk to fit; one that does not is shown at the
  // width the dashboard has in this window.
  var k = editorGrid.scale ? el.clientWidth / SCALE_REFERENCE_WIDTH : Math.min(1, el.clientWidth / dashboardWidth());
  k = Math.round(k * 1000) / 1000;
  el.style.setProperty('--pv-scale', String(k));
  if (k === previewScale && grid && grid.getCellHeight() === CELL_HEIGHT * k) return;
  previewScale = k;
  if (grid) {
    grid.batchUpdate();
    grid.margin(GRID_MARGIN * k);
    grid.cellHeight(CELL_HEIGHT * k);
    grid.batchUpdate(false);
  }
}

// ── Live previews ────────────────────────────────────────────────────────
// Blocks on the grid show real data: the same dashboard state and the same
// card updaters the dashboard uses, refreshed every 30 seconds and right
// after a block is added or its settings change.

var previewState = null;
var previewTimer = null;
var CHART_TYPES = ['chart-power', 'chart-energy', 'chart-metric'];

function previewTypes() {
  var tab = currentTab();
  return new Set(tab ? tab.layout.map(function(b) { return b.type; }) : []);
}

function applyPreviews() {
  if (!previewState || !grid) return;
  var types = previewTypes();
  var run = function() {
    try { updateCards(previewState, types); } catch (e) { console.warn('Preview update failed:', e); }
  };
  if (CHART_TYPES.some(function(t) { return types.has(t); })) {
    ensureChartJS().then(function() {
      initPowerChart(); initEnergyChart(); initMetricChart();
      run();
    }).catch(function() { run(); });
  } else {
    run();
  }
  if (types.has('data-table-daily')) updateDailyTable().catch(function() {});
  if (types.has('data-table-monthly')) updateMonthlyTable().catch(function() {});
}

async function refreshPreviews() {
  try {
    previewState = await fetchDashboardState();
    applyPreviews();
  } catch (e) {
    // Without data the blocks keep their empty "—" state.
    console.warn('Could not load preview data:', e);
  }
}

/** Re-apply data soon (after a block was added, changed or redrawn). */
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(applyPreviews, 250);
}

// ── Selection and the block toolbar ──────────────────────────────────────

var toolbar = null;

function buildToolbar() {
  toolbar = document.createElement('div');
  toolbar.className = 'blk-toolbar';
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Block actions');
  [
    ['settings', 'settings', 'Edit settings'],
    ['duplicate', 'copy', 'Duplicate'],
    ['copy', 'clipboard', 'Copy, to paste here or on another dashboard'],
    ['visibility', 'eyeOff', 'Hide on dashboard'],
    ['remove', 'trash', 'Remove block']
  ].forEach(function(def) {
    var b = document.createElement('button');
    b.type = 'button';
    b.dataset.act = def[0];
    b.className = 'blk-tool' + (def[0] === 'remove' ? ' is-danger' : '');
    b.setAttribute('aria-label', def[2]);
    b.title = def[2];
    b.innerHTML = icon(def[1], 18);
    toolbar.appendChild(b);
  });
  // Keep GridStack from starting a drag when a toolbar button is pressed.
  ['mousedown', 'pointerdown', 'touchstart'].forEach(function(t) {
    toolbar.addEventListener(t, function(e) { e.stopPropagation(); }, { passive: true });
  });
  toolbar.addEventListener('click', function(e) {
    var b = e.target.closest('button');
    if (!b || !selectedBlockId) return;
    e.stopPropagation();
    var id = selectedBlockId;
    if (b.dataset.act === 'settings') openSettings();
    else if (b.dataset.act === 'duplicate') duplicateBlock(id);
    else if (b.dataset.act === 'copy') copyBlock(id);
    else if (b.dataset.act === 'visibility') toggleBlockHidden(id);
    else if (b.dataset.act === 'remove') removeBlock(id);
  });
}

function updateToolbar() {
  var block = selectedBlockId && findBlock(selectedBlockId);
  if (!toolbar || !block) return;
  var vis = toolbar.querySelector('[data-act="visibility"]');
  var hidden = block.enabled === false;
  var label = hidden ? 'Show on dashboard' : 'Hide on dashboard';
  vis.setAttribute('aria-label', label);
  vis.title = label;
  vis.innerHTML = icon(hidden ? 'eye' : 'eyeOff', 18);
}

var settingsSnapshotTaken = false;

function selectBlock(id, opts) {
  opts = opts || {};
  if (id && !findBlock(id)) id = null;
  var changed = id !== selectedBlockId;
  if (!changed && !opts.force) return;
  selectedBlockId = id;
  settingsSnapshotTaken = false;
  document.querySelectorAll('.grid-stack-item.is-selected').forEach(function(el) {
    el.classList.remove('is-selected');
    var inner = el.querySelector('.grid-stack-item-content');
    var b = findBlock(el.dataset.blockId);
    if (inner && b) inner.setAttribute('aria-label', blockInfo(b.type).name + (b.enabled === false ? ', hidden on dashboard' : ''));
  });
  var el = id ? gridItemEl(id) : null;
  if (el) {
    el.classList.add('is-selected');
    var inner = el.querySelector('.grid-stack-item-content');
    if (!readOnly) inner.appendChild(toolbar);
    var b = findBlock(id);
    inner.setAttribute('aria-label', blockInfo(b.type).name + (b.enabled === false ? ', hidden on dashboard' : '') + ', selected');
    updateToolbar();
  } else if (toolbar) {
    toolbar.remove();
  }
  renderInspector();
  if (!id && document.body.dataset.sheet === 'inspector') closeSheets();
}

function openSettings() {
  if (!selectedBlockId) return;
  if (isNarrow()) { openSheet('inspector'); return; }
  var tab = $('ins-tab-' + inspectorTab);
  if (tab) tab.focus();
}

// ── Block actions ────────────────────────────────────────────────────────

function cellFromPoint(clientX, clientY, w) {
  var rect = $('grid').getBoundingClientRect();
  var colW = rect.width / GRID_COLUMNS;
  var x = Math.floor((clientX - rect.left) / colW);
  var y = Math.floor((clientY - rect.top) / (CELL_HEIGHT * previewScale));
  return { x: Math.max(0, Math.min(GRID_COLUMNS - w, x)), y: Math.max(0, y) };
}

function placeNewItem(block) {
  var item = buildGridItem(block);
  schedulePreview();
  grid.makeWidget(item);  // GridStack v11+ requires makeWidget() for HTMLElements
  syncLayoutFromGrid();
  updateEmptyState();
  selectBlock(block.id, { force: true });
  item.classList.add('is-new');
  setTimeout(function() { item.classList.remove('is-new'); }, 1200);
  item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  return item;
}

/**
 * Add a block to the active dashboard. With `at` ({x, y}) it goes there;
 * otherwise below the selected block, or at the bottom.
 */
function addBlock(type, at) {
  if (readOnly || !BLOCK_BUILDERS.has(type) || !typeFitsTab(type)) return;
  var tab = currentTab();
  if (!tab) return;
  var info = blockInfo(type);
  pushUndo();
  var size = sizeOnGrid(info, editorGrid);
  var w = size.w;
  var x = 0, y;
  var sel = selectedBlockId && findBlock(selectedBlockId);
  if (at) { x = at.x; y = at.y; }
  else if (sel) { x = Math.min(sel.gridX || 0, GRID_COLUMNS - w); y = (sel.gridY || 0) + (sel.gridH || 1); }
  else { y = grid.getRow(); }
  var block = { id: newBlockId(), type: type, enabled: true, gridX: x, gridY: y, gridW: w, gridH: size.h, config: {} };
  tab.layout.push(block);
  placeNewItem(block);
  closeSheets();
  scheduleSave(0);
  toast(info.name + ' added', { actionLabel: 'Undo', onAction: undo, timeout: 4000 });
}

function duplicateBlock(id) {
  var tab = currentTab();
  var block = findBlock(id);
  if (readOnly || !tab || !block) return;
  pushUndo();
  syncLayoutFromGrid();
  var copy = JSON.parse(JSON.stringify(block));
  copy.id = newBlockId();
  copy.gridY = (block.gridY || 0) + (block.gridH || 1);
  tab.layout.push(copy);
  placeNewItem(copy);
  scheduleSave(0);
  toast(blockInfo(block.type).name + ' duplicated', { actionLabel: 'Undo', onAction: undo, timeout: 4000 });
}

// ── Copy and paste ───────────────────────────────────────────────────────
// The copied card lives in this browser's storage, so it can be pasted into
// another dashboard, or another editor tab, on the same device.

var CLIPBOARD_KEY = 'epilykos-editor-clipboard';

function readClipboard() {
  try {
    var c = JSON.parse(localStorage.getItem(CLIPBOARD_KEY) || 'null');
    return c && typeof c.type === 'string' && BLOCK_BUILDERS.has(c.type) ? c : null;
  } catch (e) { return null; }
}

function copyBlock(id) {
  var block = findBlock(id);
  if (!block) return;
  syncLayoutFromGrid();
  var copy = { type: block.type, gridW: block.gridW, gridH: block.gridH, columns: GRID_COLUMNS, enabled: block.enabled !== false, config: JSON.parse(JSON.stringify(block.config || {})) };
  try { localStorage.setItem(CLIPBOARD_KEY, JSON.stringify(copy)); } catch (e) { toast('Could not copy: this browser is not keeping data for the site'); return; }
  if ($('library-list')) renderLibrary($('library-search') ? $('library-search').value : '');
  toast(blockInfo(block.type).name + ' copied. Paste with ' + (/Mac|iPhone|iPad/.test(navigator.platform) ? '\u2318V' : 'Ctrl+V') + ' or from Add block', { timeout: 4000 });
}

/** Paste the copied card below the selected block, or at the bottom, with a new id. */
function pasteBlock() {
  var clip = readClipboard();
  var tab = currentTab();
  if (readOnly || !tab) return;
  if (!clip) { toast('Nothing copied yet. Select a block and press Copy'); return; }
  var info = blockInfo(clip.type);
  if (!typeFitsTab(clip.type)) {
    toast(onControlsTab() ? info.name + ' blocks go on dashboards, not the Controls page' : info.name + ' blocks go on the Controls page');
    return;
  }
  pushUndo();
  syncLayoutFromGrid();
  // A block copied from a dashboard on another precision keeps its size on the page, not its cell count.
  var ratio = GRID_COLUMNS / (Number(clip.columns) || 12);
  var size = sizeOnGrid(info, editorGrid);
  var w = Math.min(GRID_COLUMNS, Math.max(1, clip.gridW ? Math.round(Number(clip.gridW) * ratio) : size.w));
  var sel = selectedBlockId && findBlock(selectedBlockId);
  var x = sel ? Math.min(sel.gridX || 0, GRID_COLUMNS - w) : 0;
  var y = sel ? (sel.gridY || 0) + (sel.gridH || 1) : grid.getRow();
  var block = { id: newBlockId(), type: clip.type, enabled: clip.enabled !== false, gridX: x, gridY: y, gridW: w, gridH: clip.gridH ? Math.max(1, Math.round(Number(clip.gridH) * ratio)) : size.h, config: JSON.parse(JSON.stringify(clip.config || {})) };
  tab.layout.push(block);
  placeNewItem(block);
  closeSheets();
  scheduleSave(0);
  toast(info.name + ' pasted', { actionLabel: 'Undo', onAction: undo, timeout: 4000 });
}

function removeBlock(id) {
  var tab = currentTab();
  var block = findBlock(id);
  if (readOnly || !tab || !block) return;
  pushUndo();
  var name = blockInfo(block.type).name;
  tab.layout = tab.layout.filter(function(b) { return b.id !== id; });
  if (id === selectedBlockId) selectBlock(null);
  var el = gridItemEl(id);
  if (el) grid.removeWidget(el);
  syncLayoutFromGrid();
  updateEmptyState();
  scheduleSave(0);
  toast(name + ' removed', { actionLabel: 'Undo', onAction: undo });
  $('ed-canvas').focus();
}

function toggleBlockHidden(id) {
  var block = findBlock(id);
  if (readOnly || !block) return;
  pushUndo();
  var hide = block.enabled !== false;
  block.enabled = !hide;
  if (block.config) block.config.enabled = !hide;
  refreshGridItem(block);
  updateToolbar();
  if (id === selectedBlockId) renderInspector();
  scheduleSave(0);
  toast(blockInfo(block.type).name + (hide ? ' hidden on the dashboard' : ' shown on the dashboard'), { actionLabel: 'Undo', onAction: undo, timeout: 4000 });
}

/** Move (or with resize: true, resize) the selected block by whole cells. */
function nudgeBlock(id, dx, dy, resize) {
  var el = gridItemEl(id);
  if (readOnly || !el) return;
  var n = el.gridstackNode;
  pushUndo();
  if (resize) grid.update(el, { w: Math.max(1, Math.min(GRID_COLUMNS - n.x, n.w + dx)), h: Math.max(1, n.h + dy) });
  else grid.update(el, { x: Math.max(0, Math.min(GRID_COLUMNS - n.w, n.x + dx)), y: Math.max(0, n.y + dy) });
  syncLayoutFromGrid();
  refreshInspectorLayout();
  scheduleSave();
}

// ── Inspector ────────────────────────────────────────────────────────────

var INSPECTOR_TABS = [['data', 'Data'], ['style', 'Style'], ['layout', 'Layout']];

function sizeText(block) {
  return (block.gridW || 1) + ' columns × ' + (block.gridH || 1) + ' rows';
}

function buildLayoutFields(block) {
  return [
    '<fieldset data-ui="section">',
    '<legend data-ui="legend">Size</legend>',
    '<div data-ui="grid2">',
    '<label data-ui="field">Width (columns)<input type="number" id="ins-w" data-ui="input" min="1" max="' + GRID_COLUMNS + '" step="1" value="' + escHtml(block.gridW || 1) + '"></label>',
    '<label data-ui="field">Height (rows)<input type="number" id="ins-h" data-ui="input" min="1" max="60" step="1" value="' + escHtml(block.gridH || 1) + '"></label>',
    '</div>',
    '<p data-ui="help">The layout is ' + GRID_COLUMNS + ' columns wide and each row is ' + CELL_HEIGHT + ' px tall. With a block selected, arrow keys move it and Shift + arrow keys resize it.</p>',
    '</fieldset>',
    '<fieldset data-ui="section">',
    '<legend data-ui="legend">Visibility</legend>',
    '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="modal-enabled"' + (block.enabled !== false ? ' checked' : '') + '><span class="slider"></span></label><label for="modal-enabled">Show on dashboard</label></span>',
    '<p data-ui="help">Hidden blocks stay here, dimmed, so you can show them again later.</p>',
    '</fieldset>'
  ].join('\n');
}

// ── Dashboard style ──────────────────────────────────────────────────────
// A dashboard's own background, blocks and glass (its `appearance`, see appearance.js). Anything left on
// "Default" follows Settings → Appearance. The canvas shows the result as it is edited.

var defaultLook = globalAppearance({});   // Settings → Appearance; replaced when the settings arrive
var STYLE_COLORS = [['bgLight', 'Background, light mode'], ['bgDark', 'Background, dark mode']];
var STYLE_SWITCHES = [['transparentBlocks', 'Transparent blocks'], ['squareCorners', 'Square corners'], ['glassCards', 'Glass cards']];
var styleUndoTaken = false;

/** What the canvas shows: this dashboard's look, or the editor's own background on the Controls page. */
function applyEditorLook() {
  var canvas = $('ed-canvas');
  if (!canvas) return;
  var tab = currentTab();
  if (!tab || onControlsTab()) { clearAppearance({ backgroundEl: canvas }); return; }
  // Scaled to the screen width: the picture sits on the layout area itself, as on the dashboard, not on the canvas.
  var anchored = editorGrid.scale && $('grid') ? { el: $('grid'), fallback: false } : null;
  applyAppearance(effectiveAppearance(defaultLook, tab.appearance), { backgroundEl: canvas, fixed: false, anchored: anchored });
}

function onOff(v) { return v ? 'On' : 'Off'; }

function buildDashboardStyle(tab) {
  var own = cleanOverrides(tab.appearance);
  var look = effectiveAppearance(defaultLook, own);
  // .ins-body carries the inspector's field styles; ds-wrap lets it sit in the empty inspector without its own scroll.
  var html = '<div class="ins-body ds-wrap">' + buildLayoutGrid(tab) + '<fieldset data-ui="section" class="ds-panel" id="dash-style">' +
    '<legend data-ui="legend">Dashboard style</legend>' +
    '<p data-ui="help">The look of this dashboard only. What you leave on Default follows Settings → Appearance, so other dashboards can look very different. Title, logo and favicon are the same everywhere.</p>';
  STYLE_COLORS.forEach(function(c) {
    var key = c[0];
    html += '<div class="ds-row" data-key="' + key + '">' +
      '<label data-ui="label" for="ds-' + key + '">' + c[1] + '</label>' +
      '<input type="color" id="ds-' + key + '" value="' + escHtml(look[key]) + '" data-dirty="false" data-ui="color">' +
      '<span class="ds-state" id="ds-' + key + '-state"></span>' +
      '<button type="button" class="ed-btn-text ds-reset" data-reset="' + key + '">Use default</button>' +
    '</div>';
  });
  html += '<div class="ds-row ds-row-stack" data-key="bgImage">' +
    '<label data-ui="field" for="ds-bgImage">Background image address<input type="url" id="ds-bgImage" data-ui="input" placeholder="' + escHtml(defaultLook.bgImage || 'https://…') + '" value="' + escHtml(own.bgImage || '') + '"></label>' +
    '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="ds-noImage"' + (own.bgImage === '' ? ' checked' : '') + '><span class="slider"></span></label><label for="ds-noImage">No image on this dashboard</label></span>' +
    '<span class="ds-state" id="ds-bgImage-state"></span>' +
    '<button type="button" class="ed-btn-text ds-reset" data-reset="bgImage">Default</button>' +
  '</div>';
  STYLE_SWITCHES.forEach(function(sw) {
    var key = sw[0];
    html += '<div class="ds-row" data-key="' + key + '">' +
      '<label data-ui="label" for="ds-' + key + '">' + sw[1] + '</label>' +
      '<select id="ds-' + key + '" data-ui="input">' +
        '<option value="">Default (' + onOff(defaultLook[key]) + ')</option><option value="on">On</option><option value="off">Off</option>' +
      '</select>' +
    '</div>';
  });
  html += '<div id="ds-glass" ' + (look.glassCards ? '' : 'hidden') + '>';
  [['glassBlur', 'Glass blur', 0, 40, 1, ' px'], ['glassFrost', 'Glass frost', 20, 200, 5, '%']].forEach(function(r) {
    var key = r[0];
    html += '<div class="ds-row" data-key="' + key + '">' +
      '<label data-ui="label" for="ds-' + key + '">' + r[1] + ': <output id="ds-' + key + '-out">' + escHtml(look[key]) + '</output>' + r[5] + '</label>' +
      '<input type="range" id="ds-' + key + '" min="' + r[2] + '" max="' + r[3] + '" step="' + r[4] + '" value="' + escHtml(look[key]) + '" data-no-reveal>' +
      '<span class="ds-state" id="ds-' + key + '-state"></span>' +
      '<button type="button" class="ed-btn-text ds-reset" data-reset="' + key + '">Use default</button>' +
    '</div>';
  });
  html += '</div>' +
    '<button type="button" class="ed-btn-text" id="ds-reset-all">Reset the style to the defaults</button>' +
  '</fieldset></div>';
  return html;
}

/** One field of the panel: set or clear (undefined) this dashboard's override, preview it, and save. */
function setStyleOverride(key, value) {
  var tab = currentTab();
  if (!tab || readOnly || tab.controls) return;
  if (!styleUndoTaken) { pushUndo(); styleUndoTaken = true; }
  var own = Object.assign({}, cleanOverrides(tab.appearance));
  if (value === undefined) delete own[key]; else own[key] = value;
  own = cleanOverrides(own);
  if (Object.keys(own).length) tab.appearance = own; else delete tab.appearance;
  applyEditorLook();
  refreshDashboardStyle();
  scheduleSave();
}

/** Bring the panel's labels in step with the overrides, without rebuilding it (a slider is being dragged). */
function refreshDashboardStyle() {
  var tab = currentTab();
  if (!tab || !$('dash-style')) return;
  var own = cleanOverrides(tab.appearance);
  var look = effectiveAppearance(defaultLook, own);
  ['bgLight', 'bgDark', 'bgImage', 'glassBlur', 'glassFrost'].forEach(function(key) {
    var state = $('ds-' + key + '-state');
    if (state) state.textContent = key in own ? 'Custom' : 'Default';
    var reset = document.querySelector('#dash-style [data-reset="' + key + '"]');
    if (reset) reset.hidden = !(key in own);
  });
  ['bgLight', 'bgDark'].forEach(function(key) { var el = $('ds-' + key); if (el && el !== document.activeElement) el.value = look[key]; });
  STYLE_SWITCHES.forEach(function(sw) {
    var el = $('ds-' + sw[0]);
    if (!el) return;
    var want = sw[0] in own ? (own[sw[0]] ? 'on' : 'off') : '';
    if (el.value !== want) el.value = want;
  });
  var glass = $('ds-glass');
  if (glass) glass.hidden = !look.glassCards;
  ['glassBlur', 'glassFrost'].forEach(function(key) {
    var out = $('ds-' + key + '-out');
    if (out) out.textContent = String(look[key]);
  });
  var img = $('ds-bgImage'), none = $('ds-noImage');
  if (none) none.checked = own.bgImage === '';
  if (img) { img.disabled = own.bgImage === ''; if (img !== document.activeElement) img.value = own.bgImage || ''; }
}

function wireDashboardStyle(root) {
  var panel = root.querySelector('#dash-style');
  if (!panel) return;
  refreshDashboardStyle();
  panel.addEventListener('change', function() { styleUndoTaken = false; });
  STYLE_COLORS.forEach(function(c) {
    var el = $('ds-' + c[0]);
    if (el) el.addEventListener('input', function() { setStyleOverride(c[0], el.value); });
  });
  var img = $('ds-bgImage'), none = $('ds-noImage');
  if (img) img.addEventListener('input', function() { setStyleOverride('bgImage', img.value.trim() === '' ? undefined : img.value.trim()); });
  if (none) none.addEventListener('change', function() { setStyleOverride('bgImage', none.checked ? '' : undefined); });
  STYLE_SWITCHES.forEach(function(sw) {
    var el = $('ds-' + sw[0]);
    if (el) el.addEventListener('change', function() { setStyleOverride(sw[0], el.value === '' ? undefined : el.value === 'on'); });
  });
  ['glassBlur', 'glassFrost'].forEach(function(key) {
    var el = $('ds-' + key);
    if (el) el.addEventListener('input', function() { setStyleOverride(key, Number(el.value)); });
  });
  panel.querySelectorAll('[data-reset]').forEach(function(btn) {
    btn.addEventListener('click', function() { styleUndoTaken = false; setStyleOverride(btn.dataset.reset, undefined); styleUndoTaken = false; });
  });
  var all = $('ds-reset-all');
  if (all) all.addEventListener('click', function() {
    var tab = currentTab();
    if (!tab || !tab.appearance) return;
    pushUndo();
    delete tab.appearance;
    applyEditorLook();
    refreshDashboardStyle();
    scheduleSave();
    toast('The style follows the defaults again', { actionLabel: 'Undo', onAction: undo, timeout: 8000 });
  });
}

// ── Layout grid ──────────────────────────────────────────────────────────
// How finely this dashboard's cards are placed (public/js/layoutGrid.js): precision, the space between
// cards, free placement (cards stay where they are dropped instead of packing upward) and overlap.

function buildLayoutGrid(tab) {
  var g = gridOf(tab), own = cleanGrid(tab.grid), p = precisionOf(g);
  var opts = PRECISIONS.map(function(q) {
    return '<option value="' + q.columns + '"' + (q.columns === p.columns ? ' selected' : '') + '>' + q.label + ': ' + q.columns + ' columns, ' + q.rowHeight + ' px rows</option>';
  }).join('');
  var toggle = function(id, label, on, disabled) {
    return '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + (disabled ? ' disabled' : '') + '><span class="slider"></span></label><label for="' + id + '">' + label + '</label></span>';
  };
  return '<fieldset data-ui="section" class="ds-panel" id="dash-grid">' +
    '<legend data-ui="legend">Layout grid</legend>' +
    '<p data-ui="help">A finer grid lets you place and size cards more exactly. Changing it keeps every card where it is on the page.</p>' +
    '<div class="ds-row ds-row-stack"><label data-ui="field" for="dg-precision">Precision<select id="dg-precision" data-ui="input">' + opts + '</select></label></div>' +
    '<div class="ds-row" data-key="gap">' +
      '<label data-ui="label" for="dg-gap">Space between cards: <output id="dg-gap-out">' + escHtml(g.gap) + '</output> px</label>' +
      '<input type="range" id="dg-gap" min="0" max="' + MAX_GAP + '" step="1" value="' + escHtml(g.gap) + '" data-no-reveal>' +
      '<span class="ds-state" id="dg-gap-state">' + ('gap' in own ? 'Custom' : 'Default') + '</span>' +
      '<button type="button" class="ed-btn-text ds-reset" id="dg-gap-reset"' + ('gap' in own ? '' : ' hidden') + '>Use default</button>' +
    '</div>' +
    '<div class="ds-row ds-row-stack">' + toggle('dg-free', 'Free placement', gridIsFreeFor(g), !!g.overlap) +
      '<p data-ui="help">Cards stay where you drop them. Without it, they move up to fill empty space.</p>' +
      (!gridIsFreeFor(g) && looseBlocks(tab.layout) ? '<p data-ui="help" id="dg-loose">Some cards have empty space above them. They move up to fill it as soon as you move a card; turn on Free placement to keep them where they are.</p>' : '') + '</div>' +
    '<div class="ds-row ds-row-stack">' + toggle('dg-overlap', 'Allow overlap', !!g.overlap, false) +
      '<p data-ui="help">Cards can sit on top of each other, for example over a picture. It needs free placement, so that turns on with it. On the dashboard the card lower down is on top.</p></div>' +
    '<div class="ds-row ds-row-stack">' + toggle('dg-scale', 'Scale to screen width', !!g.scale, false) +
      '<p data-ui="help">The rows, the space between cards and the background picture shrink with the screen, so cards stay on the same part of the picture on any screen. The picture then sits behind the cards, as wide as they are, and starts where they start. Phones are not affected.</p></div>' +
  '</fieldset>';
}
function gridIsFreeFor(g) { return !!(g.free || g.overlap); }

/** Change this dashboard's grid. A change of precision rescales the cards; the canvas is rebuilt on the new grid. */
function setGrid(patch, opts) {
  opts = opts || {};
  var tab = currentTab();
  if (!tab || readOnly || tab.controls) return;
  var before = gridOf(tab);
  pushUndo();
  syncLayoutFromGrid();
  var own = cleanGrid(Object.assign({}, cleanGrid(tab.grid), patch));
  var moved = 0;
  if (own.columns !== undefined && own.columns !== before.columns) moved = rescaleLayout(tab.layout, before.columns, own.columns);
  if (Object.keys(own).length) tab.grid = own; else delete tab.grid;
  var scroller = document.querySelector('#inspector .ins-empty');
  var scrollTop = scroller ? scroller.scrollTop : 0;
  loadTab(tab.id, { skipSync: true, keepSelection: selectedBlockId });
  var again = document.querySelector('#inspector .ins-empty');
  if (again) again.scrollTop = scrollTop;
  scheduleSave();
  if (moved) toast(moved + (moved === 1 ? ' card was' : ' cards were') + ' moved to the nearest cell of the coarser grid', { actionLabel: 'Undo', onAction: undo, timeout: 10000 });
}

var gridUndoTaken = false;
/** The gap changes while a slider is dragged: no rebuild, one undo step. */
function setGridGap(value) {
  var tab = currentTab();
  if (!tab || readOnly || tab.controls) return;
  if (!gridUndoTaken) { pushUndo(); gridUndoTaken = true; }
  var own = cleanGrid(Object.assign({}, cleanGrid(tab.grid), { gap: value }));
  tab.grid = own;
  setEditorGrid(tab);
  if (grid) grid.margin(GRID_MARGIN * previewScale);
  var out = $('dg-gap-out'), state = $('dg-gap-state'), reset = $('dg-gap-reset');
  if (out) out.textContent = String(own.gap);
  if (state) state.textContent = 'Custom';
  if (reset) reset.hidden = false;
  scheduleSave();
}

function wireLayoutGrid(root) {
  var panel = root.querySelector('#dash-grid');
  if (!panel) return;
  panel.addEventListener('change', function() { gridUndoTaken = false; });
  var precision = $('dg-precision');
  if (precision) precision.addEventListener('change', function() { setGrid({ columns: Number(precision.value) }); });
  var gap = $('dg-gap');
  if (gap) gap.addEventListener('input', function() { setGridGap(Number(gap.value)); });
  var gapReset = $('dg-gap-reset');
  if (gapReset) gapReset.addEventListener('click', function() {
    var tab = currentTab(); if (!tab) return;
    var own = cleanGrid(tab.grid); delete own.gap;
    pushUndo(); if (Object.keys(own).length) tab.grid = own; else delete tab.grid;
    setEditorGrid(tab); if (grid) grid.margin(GRID_MARGIN * previewScale);
    scheduleSave(); selectBlock(null, { force: true });
  });
  var scale = $('dg-scale');
  if (scale) scale.addEventListener('change', function() { setGrid({ scale: scale.checked }); });
  var free = $('dg-free'), overlap = $('dg-overlap');
  if (free) free.addEventListener('change', function() { setGrid({ free: free.checked }); });
  if (overlap) overlap.addEventListener('change', function() { setGrid(overlap.checked ? { overlap: true, free: true } : { overlap: false }); });
}

/** "Dashboard style…" in the dashboard menu: nothing selected, so the inspector shows it. */
function showDashboardStyle(focusId) {
  if (onControlsTab() || readOnly) return;
  selectBlock(null, { force: true });
  if (isNarrow()) openSheet('inspector');
  var first = $(typeof focusId === 'string' ? focusId : 'ds-bgLight');
  if (first) { first.scrollIntoView({ block: 'nearest' }); first.focus(); }
}

function renderDashboardSummary(aside) {
  var tab = currentTab();
  var total = tab ? tab.layout.length : 0;
  var hidden = tab ? tab.layout.filter(function(b) { return b.enabled === false; }).length : 0;
  aside.innerHTML =
    '<div class="ins-empty">' +
      '<span class="ins-empty-icon">' + icon('layers', 22) + '</span>' +
      '<h2 class="ed-panel-title">' + escHtml(tab ? tab.name || 'Dashboard' : 'Dashboard') + '</h2>' +
      '<p class="ins-empty-meta">' + total + (total === 1 ? ' block' : ' blocks') + (hidden ? ' · ' + hidden + ' hidden' : '') + '</p>' +
      '<p class="ins-empty-hint">Select a block on the layout to change its data, style and size.</p>' +
      (tab && !onControlsTab() && !readOnly ? buildDashboardStyle(tab) : '') +
      '<ul class="ins-keys">' +
        '<li><span><kbd>Ctrl</kbd> <kbd>Z</kbd></span>Undo</li>' +
        '<li><span><kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>Z</kbd></span>Redo</li>' +
        '<li><span><kbd>Delete</kbd></span>Remove selected block</li>' +
        '<li><span><kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd></span>Move selected block</li>' +
        '<li><span><kbd>Shift</kbd> + arrows</span>Resize selected block</li>' +
      '</ul>' +
    '</div>';
  wireDashboardStyle(aside);
  wireLayoutGrid(aside);
}

function renderInspector() {
  var aside = $('inspector');
  var block = selectedBlockId && findBlock(selectedBlockId);
  if (!block) { renderDashboardSummary(aside); return; }
  var info = blockInfo(block.type);
  var known = BLOCK_BUILDERS.has(block.type);

  var tabs = INSPECTOR_TABS.map(function(t) {
    var on = t[0] === inspectorTab;
    return '<button type="button" role="tab" class="ins-tab" id="ins-tab-' + t[0] + '" data-tab="' + t[0] + '" aria-controls="ins-panel-' + t[0] + '" aria-selected="' + on + '" tabindex="' + (on ? 0 : -1) + '">' + t[1] + '</button>';
  }).join('');
  var dataPanel = known
    ? buildSettingsForm(block)
    : '<p data-ui="help">This block type isn\'t available in this version of Epilykos, so it has no settings here. You can still move, resize or remove it.</p>';

  aside.innerHTML =
    '<div class="ed-sheet-handle" aria-hidden="true"></div>' +
    '<div class="ins-head">' +
      '<span class="ins-icon">' + icon(info.icon, 20) + '</span>' +
      '<div class="ins-titles"><h2 class="ed-panel-title" id="ins-title">' + escHtml(info.name) + '</h2>' +
      '<p class="ins-sub" id="ins-sub">' + escHtml(sizeText(block)) + '</p></div>' +
      '<button type="button" class="ed-icon-btn" id="ins-close" aria-label="Close settings">' + icon('close', 18) + '</button>' +
    '</div>' +
    '<div class="ins-tabs" role="tablist" aria-labelledby="ins-title">' + tabs + '</div>' +
    '<form class="ins-body" id="ins-body" autocomplete="off" novalidate>' +
      '<fieldset class="ins-fieldset"' + (readOnly ? ' disabled' : '') + '>' +
        '<div role="tabpanel" class="ins-panel" id="ins-panel-data" aria-labelledby="ins-tab-data">' + dataPanel + '</div>' +
        '<div role="tabpanel" class="ins-panel" id="ins-panel-style" aria-labelledby="ins-tab-style">' + (block.type === 'chart-power' ? buildPowerChartStyleFields(block.config || {}) : '') + buildAppearanceFields(block) + '</div>' +
        '<div role="tabpanel" class="ins-panel" id="ins-panel-layout" aria-labelledby="ins-tab-layout">' + buildLayoutFields(block) + '</div>' +
      '</fieldset>' +
    '</form>' +
    '<div class="ins-foot">' +
      '<p class="ins-msg" id="ins-msg" role="status">' + (readOnly ? 'Read-only' : 'Changes apply as you edit') + '</p>' +
      (readOnly ? '' : '<button type="button" class="ed-btn-text is-danger" id="ins-remove">Remove block</button>') +
    '</div>';

  showInspectorTab(inspectorTab, false);
  wireInspector(aside, block);
}

function showInspectorTab(name, focus) {
  inspectorTab = name;
  INSPECTOR_TABS.forEach(function(t) {
    var tab = $('ins-tab-' + t[0]);
    var panel = $('ins-panel-' + t[0]);
    if (!tab || !panel) return;
    var on = t[0] === name;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    panel.hidden = !on;
  });
  if (focus) $('ins-tab-' + name).focus();
}

function refreshInspectorLayout() {
  var block = selectedBlockId && findBlock(selectedBlockId);
  if (!block) return;
  var sub = $('ins-sub');
  if (sub) sub.textContent = sizeText(block);
  var w = $('ins-w'), h = $('ins-h');
  if (w && document.activeElement !== w) w.value = block.gridW || 1;
  if (h && document.activeElement !== h) h.value = block.gridH || 1;
}

var applyTimer = null;

function applySettings() {
  clearTimeout(applyTimer);
  var block = selectedBlockId && findBlock(selectedBlockId);
  if (!block || readOnly) return;
  var msg = $('ins-msg');
  if (BLOCK_BUILDERS.has(block.type)) {
    var err = readSettingsForm(block);
    if (err) {
      if (msg) { msg.textContent = err; msg.classList.add('is-error'); }
      return;  // keep the last valid settings; nothing is saved
    }
  } else {
    var en = $('modal-enabled');
    if (en) block.enabled = en.checked;
  }
  if (msg) { msg.textContent = 'Changes apply as you edit'; msg.classList.remove('is-error'); }
  refreshGridItem(block);
  updateToolbar();
  scheduleSave();
}

function scheduleApply(delay) {
  if (!settingsSnapshotTaken) { pushUndo(); settingsSnapshotTaken = true; }
  clearTimeout(applyTimer);
  applyTimer = setTimeout(applySettings, delay);
}

/** Values of every control in each row of a row list, by row index. */
function captureRows(rowsEl) {
  return Array.from(rowsEl.children).map(function(row) {
    return Array.from(row.querySelectorAll('input, select, textarea')).map(function(c) {
      return { value: c.value, checked: c.checked, dirty: c.dataset.dirty };
    });
  });
}
function restoreRows(rowsEl, saved, removedIdx) {
  Array.from(rowsEl.children).forEach(function(row, i) {
    var src = removedIdx == null ? saved[i] : saved[i < removedIdx ? i : i + 1];
    if (!src) return;
    Array.from(row.querySelectorAll('input, select, textarea')).forEach(function(c, j) {
      var v = src[j];
      if (!v) return;
      if (c.type === 'checkbox' || c.type === 'radio') c.checked = v.checked;
      else c.value = v.value;
      if (v.dirty) c.dataset.dirty = v.dirty;
    });
  });
}

function wireInspector(aside, block) {
  $('ins-close').addEventListener('click', function() {
    if (isNarrow()) { closeSheets(); return; }
    var el = gridItemEl(block.id);
    selectBlock(null);
    if (el) el.querySelector('.grid-stack-item-content').focus();
  });
  var remove = $('ins-remove');
  if (remove) remove.addEventListener('click', function() { removeBlock(block.id); });

  var tablist = aside.querySelector('.ins-tabs');
  tablist.addEventListener('click', function(e) {
    var t = e.target.closest('[role="tab"]');
    if (t) showInspectorTab(t.dataset.tab, false);
  });
  tablist.addEventListener('keydown', function(e) {
    var i = INSPECTOR_TABS.findIndex(function(t) { return t[0] === inspectorTab; });
    var next = null;
    if (e.key === 'ArrowRight') next = (i + 1) % INSPECTOR_TABS.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + INSPECTOR_TABS.length) % INSPECTOR_TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = INSPECTOR_TABS.length - 1;
    if (next === null) return;
    e.preventDefault();
    showInspectorTab(INSPECTOR_TABS[next][0], true);
  });

  var body = $('ins-body');
  body.addEventListener('submit', function(e) { e.preventDefault(); });
  wireSettingsForm(body, block);
  var cgAddThreshold = body.querySelector('#cg-threshold-add');
  if (cgAddThreshold) cgAddThreshold.addEventListener('click', function() {
    var rows = body.querySelector('#cg-threshold-rows');
    var row = document.createElement('div'); row.setAttribute('data-ui', 'row');
    row.innerHTML = '<label>Threshold <input class="cg-threshold-value" type="number" step="any" value=""></label><label>Color ' + optionalColorControl('', '', 'cg-threshold-color') + '</label><button type="button" aria-label="Remove threshold">Remove</button>';
    row.querySelector('button').addEventListener('click', function() { row.remove(); scheduleApply(0); });
    rows.appendChild(row); scheduleApply(0);
  });
  wireOptionalColors(body, function() { scheduleApply(0); });
  body.querySelectorAll('#cg-threshold-rows [data-ui="row"]').forEach(function(row) {
    var remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'Remove'; remove.setAttribute('aria-label', 'Remove threshold');
    remove.addEventListener('click', function() { row.remove(); scheduleApply(0); }); row.appendChild(remove);
  });
  if (readOnly) return;

  body.addEventListener('input', function(e) {
    if (e.target.id === 'ins-w' || e.target.id === 'ins-h') return;
    scheduleApply(350);
  });
  body.addEventListener('change', function(e) {
    if (e.target.id === 'ins-w' || e.target.id === 'ins-h') { resizeFromInspector(block); return; }
    scheduleApply(0);
  });

  // Row lists (series, bands, states...) re-render themselves from a JSON
  // snapshot when a row is added or removed, which used to throw away what
  // had been typed. Keep the typed values across that re-render.
  var pending = null;
  body.addEventListener('click', function(e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    var isAdd = /-add(-row)?$/.test(btn.id);
    var isRemove = btn.classList.contains('row-remove-btn');
    if (!isAdd && !isRemove) return;
    var rowsEl = isRemove ? btn.closest('[id$="-rows"]') : (btn.closest('fieldset') || body).querySelector('[id$="-rows"]');
    if (!rowsEl) return;
    pending = { rowsEl: rowsEl, id: rowsEl.id, saved: captureRows(rowsEl), removedIdx: isRemove ? parseInt(btn.dataset.idx, 10) : null };
  }, true);
  body.addEventListener('click', function() {
    if (!pending) return;
    var p = pending;
    pending = null;
    var rowsEl = document.getElementById(p.id);
    if (rowsEl) restoreRows(rowsEl, p.saved, p.removedIdx);
    scheduleApply(0);
  });
}

function resizeFromInspector(block) {
  var el = gridItemEl(block.id);
  if (!el) return;
  var w = Math.max(1, Math.min(GRID_COLUMNS, parseInt($('ins-w').value, 10) || 1));
  var h = Math.max(1, Math.min(60, parseInt($('ins-h').value, 10) || 1));
  pushUndo();
  grid.update(el, { w: w, h: h });
  syncLayoutFromGrid();
  refreshInspectorLayout();
  scheduleSave();
}

/** Hook up the dynamic parts of a block's settings form. */
// Optional colour pickers (see optionalColorControl): picking a colour stores
// it, Reset stores '' so the card goes back to the theme colour.
function wireOptionalColors(body, onReset) {
  body.addEventListener('input', function(e) {
    var picker = e.target;
    if (!picker.classList || !picker.classList.contains('color-opt-picker')) return;
    var wrap = picker.parentNode, store = wrap.querySelector('input[type="hidden"]');
    store.value = picker.value; wrap.classList.remove('is-default');
  });
  body.addEventListener('click', function(e) {
    var reset = e.target.closest && e.target.closest('.color-opt-reset');
    if (!reset) return;
    e.preventDefault();
    var wrap = reset.parentNode;
    wrap.querySelector('input[type="hidden"]').value = '';
    wrap.classList.add('is-default');
    if (onReset) onReset();
  });
}

/**
 * A note under a colour the person picks when it is hard to see on this card in light or dark mode (the rules the
 * server uses for agents: colourContrast.js), with colours that stand out in both to pick instead. Over the
 * dashboard's picture colours aren't judged, but text that follows the theme is pointed out.
 */
function wireColourNotes(body, block) {
  var tab = currentTab();
  var look = effectiveAppearance(defaultLook, tab && !tab.controls ? tab.appearance : null);
  var cfg = block.config || {};
  function picked(id, stored) {
    var el = document.getElementById(id);
    if (!el) return stored || '';
    return (el.dataset.dirty === 'true' || stored) ? el.value : '';
  }
  function state() {
    var t = document.getElementById('modal-transparent'), g = document.getElementById('modal-glass');
    var card = { transparent: t ? t.checked : !!(block.transparent || cfg.transparent), glass: g ? g.value : (block.glass || cfg.glass || '') };
    return {
      backdrop: backdropOf(card, look),
      own: { bgColor: picked('modal-bgcolor', block.bgColor || cfg.bgColor), fontColor: picked('modal-fontcolor', block.fontColor || cfg.fontColor) }
    };
  }
  // The note goes below the whole row the picker is in (a series row, a threshold row), else below its label.
  function noteAnchor(input) {
    return input.closest('[data-ui="list-row"], [data-ui="row"]') || input.closest('label') || input;
  }
  function roleOf(input) {
    if (input.id === 'modal-bgcolor') return 'background';
    if (input.id === 'modal-fontcolor') return 'text';
    var store = input.classList.contains('color-opt-picker') && input.parentNode.querySelector('input[type="hidden"]');
    if (store && store.id === 'ps-color') return 'text';
    return 'graphic';
  }
  function show(input) {
    var anchor = noteAnchor(input);
    var note = anchor.nextElementSibling && anchor.nextElementSibling.classList.contains('colour-note') ? anchor.nextElementSibling : null;
    var st = state(), role = roleOf(input);
    var text = colourNote(input.value, role, st.backdrop, st.own);
    if (!text) { if (note) note.remove(); return; }
    if (!note) {
      note = document.createElement('div');
      note.className = 'colour-note';
      note.setAttribute('role', 'status');
      anchor.insertAdjacentElement('afterend', note);
    }
    note.textContent = text;
    if (role !== 'graphic') return;
    var behind = st.own.bgColor && !st.backdrop.transparent ? { light: hexOf(st.own.bgColor), dark: hexOf(st.own.bgColor) } : st.backdrop;
    var ok = Object.keys(PALETTE).filter(function(name) {
      var hex = PALETTE[name];
      return behind.light && contrast(hex, behind.light) >= MIN_GRAPHIC && contrast(hex, behind.dark) >= MIN_GRAPHIC;
    });
    if (!ok.length) return;
    var row = document.createElement('span');
    row.className = 'colour-note-picks';
    ok.forEach(function(name) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'colour-note-pick';
      btn.style.background = PALETTE[name];
      btn.title = name + ' ' + PALETTE[name];
      btn.setAttribute('aria-label', 'Use ' + name + ' (' + PALETTE[name] + ')');
      btn.addEventListener('click', function() {
        input.value = PALETTE[name];
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.focus();
      });
      row.appendChild(btn);
    });
    note.appendChild(row);
  }
  // Text that follows the theme over the dashboard's picture: light on a light picture in dark mode, or dark on dark.
  function pictureHint() {
    var font = document.getElementById('modal-fontcolor');
    if (!font) return;
    var anchor = font.closest('label') || font;
    var old = anchor.parentNode.querySelector('.colour-note[data-picture]');
    var st = state();
    if (st.backdrop.picture && !st.own.fontColor) {
      if (old) return;
      var note = document.createElement('div');
      note.className = 'colour-note';
      note.dataset.picture = '';
      note.setAttribute('role', 'status');
      note.textContent = 'This card shows the dashboard\'s picture, which stays the same in dark mode while the text changes colour. Pick a text colour that reads on the picture, and check it in both modes.';
      anchor.insertAdjacentElement('afterend', note);
    } else if (old) old.remove();
  }
  body.addEventListener('input', function(e) {
    if (e.target && e.target.matches && e.target.matches('input[type="color"]')) show(e.target);
  });
  body.addEventListener('change', function(e) {
    var id = e.target && e.target.id;
    if (id !== 'modal-transparent' && id !== 'modal-glass') return;
    pictureHint();
    body.querySelectorAll('input[type="color"]').forEach(function(input) {
      var anchor = noteAnchor(input);
      if (anchor.nextElementSibling && anchor.nextElementSibling.classList.contains('colour-note')) show(input);
    });
  });
  pictureHint();
}

function wireSettingsForm(body, block) {
  wireColourNotes(body, block);
  // Color inputs are only saved once the person has actually picked a color.
  ['modal-bgcolor', 'modal-fontcolor', 'modal-switch-oncolor', 'modal-switch-offcolor'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.addEventListener('input', function() { this.dataset.dirty = 'true'; }, { once: true });
  });

  // Toggle rest_map textarea with source pick (rest: -> show, else hide + clear error)
  var srcSel = document.getElementById('modal-simple-source');
  var rmWrap = document.getElementById('modal-restmap-wrap');
  if (srcSel && rmWrap) srcSel.addEventListener('change', function() {
    var show = (srcSel.value || '').indexOf('rest:') === 0;
    rmWrap.style.display = show ? '' : 'none';
    if (!show) { var rmErr = document.getElementById('modal-restmap-error'); if (rmErr) { rmErr.textContent = ''; rmErr.style.display = 'none'; } }
  });

  // Initialize dynamic row renderers after DOM is populated
  switch (block.type) {
    case 'multi-value':
      renderMultiValueRows(body);
      break;
    case 'bar-gauge':
      renderBarGaugeRows(body);
      break;
    case 'ring-gauge':
      renderRowList(body, RING_SPEC);
      bindIconPreview('modal-rg-icon');
      break;
    case 'battery-card':
      renderRowList(body, CHIP_SPEC);
      break;
    case 'status-list':
      renderRowList(body, STATUS_SPEC);
      break;
    case 'system-hero':
      renderRowList(body, HERO_STATE_SPEC);
      renderRowList(body, EXTRA_SPEC);
      break;
    case 'speedometer':
      renderRowList(body, SPEED_STATUS_SPEC);
      renderRowList(body, EXTRA_SPEC);
      break;
    case 'meter-card':
      renderRowList(body, EXTRA_SPEC);
      break;
    case 'device-card':
      renderRowList(body, DEVICE_STATUS_SPEC);
      renderRowList(body, DEVICE_STAT_SPEC);
      renderRowList(body, DEVICE_ROW_SPEC);
      renderRowList(body, EXTRA_SPEC);
      break;
    case 'flow-rows':
      renderRowList(body, FLOWROW_SPEC);
      break;
    case 'bar-gauge-retro':
      renderBarGaugeRetroRows(body);
      break;
    case 'bar-single':
      renderBarSingleRows(body);
      break;
    case 'bar-stacked':
      renderBarStackedRows(body);
      break;
    case 'bar-threshold':
      renderBarThresholdRows(body);
      break;
    case 'metric-cards':
      renderMetricCardsRows(body);
      break;
    case 'chart-power':
      renderChartRows(body, true, [{ value: 'battery_power', label: 'Battery Power (net)' }]);
      renderPowerStatsColumns(body);
      break;
    case 'chart-energy':
      renderChartRows(body);
      break;
    case 'chart-metric':
      renderChartRows(body, true);
      break;
    case 'state-select':
      renderStateSelectRows(body);
      bindSwitchPicker('select', 'modal-state');
      break;
    case 'switch-block':
      bindSwitchPicker('toggle', 'modal-switch');
      bindIconPreview('modal-switch-icon');
      break;
    case 'text-metric':
      bindIconPreview('modal-textmetric-icon');
      break;
    case 'slider-card':
    case 'rotary-card':
      bindSwitchPicker('set', 'modal-num');
      break;
    case 'button-card':
      bindButtonCardForm();
      break;
    case 'quick-actions':
      for (var qi = 0; qi < MAX_QUICK_ACTIONS; qi++) { bindSwitchPicker('button', 'modal-qa' + qi); bindIconPreview('modal-qa' + qi + '-icon'); }
      break;
    case 'weather-block':
      renderWeatherAlertRows(body);
      break;
  }
}

// ── Block library ────────────────────────────────────────────────────────

var COLLAPSED_KEY = 'epilykos.editor.collapsedGroups';
var collapsedGroups = new Set();
var draggingType = null;

function loadCollapsed() {
  try { collapsedGroups = new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')); } catch (e) { collapsedGroups = new Set(); }
}
function saveCollapsed() {
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(Array.from(collapsedGroups))); } catch (e) {}
}

function libraryGroups() {
  var groups = GROUPS.map(function(g) { return { id: g.id, label: g.label, types: [] }; });
  var other = { id: 'other', label: 'Other', types: [] };
  BLOCK_BUILDERS.forEach(function(_b, type) {
    var info = blockInfo(type);
    var g = groups.find(function(x) { return x.id === info.group; });
    (g || other).types.push(type);
  });
  // Keep the catalog's order inside each group.
  var order = Object.keys(BLOCKS);
  groups.forEach(function(g) { g.types.sort(function(a, b) { return order.indexOf(a) - order.indexOf(b); }); });
  if (other.types.length) groups.push(other);
  return groups.filter(function(g) { return g.types.length; });
}

function renderLibrary(query) {
  var list = $('library-list');
  var q = (query || '').trim().toLowerCase();
  var html = '';
  var shown = 0;
  libraryGroups().forEach(function(g) {
    var types = g.types.filter(function(type) {
      if (!typeFitsTab(type)) return false;
      if (!q) return true;
      var info = blockInfo(type);
      return (info.name + ' ' + info.desc + ' ' + type + ' ' + g.label).toLowerCase().indexOf(q) !== -1;
    });
    if (!types.length) return;
    shown += types.length;
    var collapsed = !q && collapsedGroups.has(g.id);
    var listId = 'lib-group-' + g.id;
    html += '<section class="lib-group">' +
      '<h3 class="lib-group-head"><button type="button" class="lib-group-btn" data-group="' + g.id + '" aria-expanded="' + !collapsed + '" aria-controls="' + listId + '">' +
        '<span>' + escHtml(g.label) + '</span><span class="lib-count">' + types.length + '</span>' + icon(collapsed ? 'chevronDown' : 'chevronUp', 14) +
      '</button></h3>' +
      '<ul class="lib-items" id="' + listId + '"' + (collapsed ? ' hidden' : '') + '>';
    types.forEach(function(type) {
      var info = blockInfo(type);
      html += '<li><button type="button" class="lib-item" draggable="true" data-type="' + escHtml(type) + '">' +
        '<span class="lib-icon">' + icon(info.icon, 20) + '</span>' +
        '<span class="lib-text"><span class="lib-name">' + escHtml(info.name) + '</span>' +
        (info.desc ? '<span class="lib-desc">' + escHtml(info.desc) + '</span>' : '') + '</span>' +
      '</button></li>';
    });
    html += '</ul></section>';
  });
  if (!shown) html = '<p class="lib-empty">No blocks match “' + escHtml(query.trim()) + '”.</p>';
  var clip = !q && !readOnly && readClipboard();
  if (clip && typeFitsTab(clip.type)) {
    var clipInfo = blockInfo(clip.type), clipTitle = clip.config && typeof clip.config.title === 'string' ? clip.config.title.trim() : '';
    html = '<section class="lib-group"><h3 class="lib-group-head lib-copied-head">Copied</h3><ul class="lib-items"><li>' +
      '<button type="button" class="lib-item lib-paste">' +
        '<span class="lib-icon">' + icon('clipboard', 20) + '</span>' +
        '<span class="lib-text"><span class="lib-name">Paste ' + escHtml(clipInfo.name) + '</span>' +
        '<span class="lib-desc">' + (clipTitle ? '“' + escHtml(clipTitle) + '”, with its settings' : 'With its settings') + '</span></span>' +
      '</button></li></ul></section>' + html;
  }
  list.innerHTML = html;
}

function wireLibrary() {
  loadCollapsed();
  renderLibrary('');
  // A card copied in another editor tab shows up here too.
  window.addEventListener('storage', function(e) { if (e.key === CLIPBOARD_KEY) renderLibrary($('library-search').value); });
  var search = $('library-search');
  search.addEventListener('input', function() { renderLibrary(search.value); });
  search.addEventListener('keydown', function(e) {
    if (e.key === 'ArrowDown') { var first = $('library-list').querySelector('.lib-item'); if (first) { e.preventDefault(); first.focus(); } }
    if (e.key === 'Enter') { var only = $('library-list').querySelectorAll('.lib-item:not(.lib-paste)'); if (only.length) { e.preventDefault(); addBlock(only[0].dataset.type); } }
  });

  var list = $('library-list');
  list.addEventListener('click', function(e) {
    var gb = e.target.closest('.lib-group-btn');
    if (gb) {
      var id = gb.dataset.group;
      if (collapsedGroups.has(id)) collapsedGroups.delete(id); else collapsedGroups.add(id);
      saveCollapsed();
      renderLibrary(search.value);
      var again = list.querySelector('.lib-group-btn[data-group="' + id + '"]');
      if (again) again.focus();
      return;
    }
    if (e.target.closest('.lib-paste')) { pasteBlock(); return; }
    var item = e.target.closest('.lib-item');
    if (item) addBlock(item.dataset.type);
  });
  list.addEventListener('keydown', function(e) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    var focusables = Array.from(list.querySelectorAll('.lib-group-btn, .lib-items:not([hidden]) .lib-item'));
    var i = focusables.indexOf(document.activeElement);
    if (i === -1) return;
    e.preventDefault();
    var next = focusables[i + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) next.focus(); else if (e.key === 'ArrowUp') search.focus();
  });
  list.addEventListener('dragstart', function(e) {
    var item = e.target.closest('.lib-item');
    if (!item || item.classList.contains('lib-paste') || readOnly) { e.preventDefault(); return; }
    draggingType = item.dataset.type;
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('blockType', draggingType);
    e.dataTransfer.setData('text/plain', blockInfo(draggingType).name);
  });
  list.addEventListener('dragend', function() {
    draggingType = null;
    $('ed-canvas').classList.remove('is-drop-target');
  });
}

// ── Canvas ───────────────────────────────────────────────────────────────

function wireCanvas() {
  var canvas = $('ed-canvas');
  // Palette drop target — bound once (loadTab runs on every dashboard switch).
  canvas.addEventListener('dragover', function(e) {
    if (readOnly || !draggingType) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    canvas.classList.add('is-drop-target');
  });
  canvas.addEventListener('dragleave', function(e) {
    if (!canvas.contains(e.relatedTarget)) canvas.classList.remove('is-drop-target');
  });
  canvas.addEventListener('drop', function(e) {
    canvas.classList.remove('is-drop-target');
    var type = e.dataTransfer.getData('blockType') || draggingType;
    draggingType = null;
    if (!type || readOnly) return;
    e.preventDefault();
    addBlock(type, cellFromPoint(e.clientX, e.clientY, sizeOnGrid(blockInfo(type), editorGrid).w));
  });

  // Selecting blocks: click or Enter / Space; click on empty space clears it.
  canvas.addEventListener('click', function(e) {
    if (e.target.closest('.blk-toolbar')) return;
    var inner = e.target.closest('.grid-stack-item-content');
    if (inner) selectBlock(inner.parentElement.dataset.blockId);
    else if (!e.target.closest('.grid-stack-item')) selectBlock(null);
  });
  canvas.addEventListener('keydown', function(e) {
    var inner = e.target.classList && e.target.classList.contains('grid-stack-item-content') ? e.target : null;
    if (!inner) return;
    var id = inner.parentElement.dataset.blockId;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (selectedBlockId === id) openSettings(); else selectBlock(id);
      return;
    }
    if (id !== selectedBlockId) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeBlock(id); return; }
    var arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (arrows[e.key]) {
      e.preventDefault();
      nudgeBlock(id, arrows[e.key][0], arrows[e.key][1], e.shiftKey);
      inner.focus();
    }
  });
}

// ── Dashboards ───────────────────────────────────────────────────────────

function updateHeader() {
  var tab = currentTab();
  var idx = dashboardConfig.dashboards.indexOf(tab);
  $('dash-name').textContent = (tab && tab.name) || 'Dashboard';
  $('dash-count').textContent = idx !== -1 && dashboardConfig.dashboards.length > 1 ? (idx + 1) + ' of ' + dashboardConfig.dashboards.length : '';
  document.body.classList.toggle('is-controls-tab', onControlsTab());
  $('dash-menu-btn').setAttribute('aria-label', 'Dashboard: ' + ((tab && tab.name) || 'Dashboard') + '. Switch, rename or manage dashboards');
  document.title = 'Edit ' + ((tab && tab.name) || 'layout') + ' · Epilykos';
  try {
    var url = new URL(window.location.href);
    url.searchParams.set('tab', currentTabId);
    history.replaceState(null, '', url.pathname + url.search);
  } catch (e) {}
}

function loadTab(tabId, opts) {
  opts = opts || {};
  var tab = findTab(tabId);
  if (!tab) return;
  if (!opts.skipSync) syncLayoutFromGrid();
  currentTabId = tabId;
  setEditorGrid(tab);
  if ($('library-list')) renderLibrary($('library-search') ? $('library-search').value : '');
  if (toolbar) toolbar.remove();
  selectedBlockId = null;

  var container = $('grid');
  if (grid) { grid.destroy(false); grid = null; }
  container.innerHTML = '';
  tab.layout.forEach(function(block) {
    // Hidden blocks are drawn too (dimmed) so they can be shown again.
    container.appendChild(buildGridItem(block));
  });

  applyPreviewScale();
  grid = GridStack.init({
    column: GRID_COLUMNS, cellHeight: CELL_HEIGHT * previewScale, margin: GRID_MARGIN * previewScale,
    float: true, animate: true, minRow: Math.round(4 * GRID_COLUMNS / 12),
    staticGrid: readOnly,
    resizable: { handles: 'e, se, s, sw, w' },
    draggable: { cancel: 'input,textarea,button,select,option,.blk-toolbar' }
  }, container);
  // The grid starts in float mode so the blocks are drawn exactly where they are saved (the dashboard draws them
  // there too). Without free placement it then goes to packing upward, without packing now: that happens when a
  // block is moved, resized or removed. (Switching modes the usual way would pack the whole layout at once, and
  // the first change of any setting would save the packed positions.)
  if (!gridIsFree()) { grid.opts.mode = 'top'; grid.engine._mode = 'top'; }
  // Overlap: blocks may sit on top of each other, so the grid stops treating a block under another as a collision.
  // (It only makes sense without packing upward, which gridIsFree() has already switched off.)
  if (editorGrid.overlap) { grid.engine.collide = function() { return undefined; }; grid.engine.collideAll = function() { return []; }; }
  grid.on('dragstart resizestart', function() { pushUndo(); });
  grid.on('dragstop resizestop', function() { syncLayoutFromGrid(); refreshInspectorLayout(); scheduleSave(); });

  updateHeader();
  updateEmptyState();
  applyEditorLook();
  selectBlock(opts.keepSelection || null, { force: true });
  schedulePreview();
}

function renameDashboard(title) {
  var tab = currentTab();
  if (!tab || readOnly || tab.controls) return Promise.resolve();
  var wrap = document.createElement('div');
  wrap.className = 'ed-field';
  var label = document.createElement('label');
  label.htmlFor = 'rename-input';
  label.textContent = 'Name';
  var input = document.createElement('input');
  input.id = 'rename-input';
  input.name = 'name';
  input.type = 'text';
  input.required = true;
  input.maxLength = 60;
  input.value = tab.name || '';
  wrap.appendChild(label);
  wrap.appendChild(input);
  return openDialog({ title: title || 'Rename dashboard', body: wrap, confirmLabel: 'Save name' }).then(function(form) {
    if (!form) return;
    var name = form.elements.name.value.trim();
    if (!name || name === tab.name) return;
    pushUndo();
    tab.name = name;
    updateHeader();
    if (!selectedBlockId) renderInspector();
    scheduleSave(0);
  });
}

function newDashboard() {
  if (readOnly) return;
  pushUndo();
  var used = new Set(allTabs().map(function(db) { return db.id; }));
  var id = uniqueDashboardId('db_' + Date.now(), used);
  dashboardConfig.dashboards.push({ id: id, name: 'New dashboard', layout: [] });
  loadTab(id);
  scheduleSave(0);
  renameDashboard('Name your new dashboard');
}

function duplicateDashboard() {
  var tab = currentTab();
  if (readOnly || !tab || tab.controls) return;
  pushUndo();
  var used = new Set(allTabs().map(function(db) { return db.id; }));
  var copy = JSON.parse(JSON.stringify(tab));
  copy.id = uniqueDashboardId(tab.id + '_copy', used);
  copy.name = (tab.name || 'Dashboard') + ' copy';
  copy.layout.forEach(function(b) { b.id = newBlockId(); });
  dashboardConfig.dashboards.splice(dashboardConfig.dashboards.indexOf(tab) + 1, 0, copy);
  loadTab(copy.id);
  scheduleSave(0);
  toast('Created "' + copy.name + '"', { actionLabel: 'Undo', onAction: undo });
}

function deleteDashboard() {
  var tab = currentTab();
  if (readOnly || !tab || tab.controls || dashboardConfig.dashboards.length <= 1) return;
  var n = tab.layout.length;
  var p = document.createElement('p');
  p.textContent = 'This removes the dashboard and its ' + n + (n === 1 ? ' block' : ' blocks') + '. You can undo this right after.';
  openDialog({ title: 'Delete "' + (tab.name || 'Dashboard') + '"?', body: p, confirmLabel: 'Delete dashboard', danger: true, alert: true }).then(function(form) {
    if (!form) return;
    pushUndo();
    dashboardConfig.dashboards = dashboardConfig.dashboards.filter(function(db) { return db.id !== tab.id; });
    if (dashboardConfig.activeDashboard === tab.id) dashboardConfig.activeDashboard = dashboardConfig.dashboards[0].id;
    loadTab(dashboardConfig.dashboards[0].id, { skipSync: true });
    scheduleSave(0);
    toast('Deleted "' + (tab.name || 'Dashboard') + '"', { actionLabel: 'Undo', onAction: undo, timeout: 10000 });
  });
}

function exportFileName(list) {
  if (list.length !== 1) return 'dashboard-config.json';
  var slug = String(list[0].name || list[0].id || 'dashboard').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return 'dashboard-' + (slug || 'dashboard') + '.json';
}

// Export the given dashboards (default: all) as a file the importer reads back.
function exportLayout(list) {
  syncLayoutFromGrid();
  var chosen = Array.isArray(list) && list.length ? list : dashboardConfig.dashboards;
  var out = Object.assign({}, dashboardConfig, { dashboards: chosen, activeDashboard: chosen[0].id });
  var json = JSON.stringify(out, null, 2);
  var a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  a.download = exportFileName(chosen);
  a.click();
  setTimeout(function() { URL.revokeObjectURL(a.href); }, 1000);
  toast('Exported ' + (chosen.length === 1 ? '"' + (chosen[0].name || 'Dashboard') + '"' : chosen.length + ' dashboards'));
}

function exportThisDashboard() {
  if (onControlsTab()) return;
  syncLayoutFromGrid();
  var tab = dashboardConfig.dashboards.find(function(db) { return db.id === currentTabId; });
  if (tab) exportLayout([tab]);
}

function exportBody() {
  var wrap = document.createElement('div');
  wrap.className = 'ed-import';
  var fs = document.createElement('fieldset');
  fs.className = 'ed-choice-group';
  var legend = document.createElement('legend');
  legend.textContent = 'Which dashboards?';
  fs.appendChild(legend);
  dashboardConfig.dashboards.forEach(function(db) {
    var label = document.createElement('label');
    label.className = 'ed-choice';
    var input = document.createElement('input');
    input.type = 'checkbox';
    input.name = 'exportIds';
    input.value = db.id;
    input.checked = true;
    var title = document.createElement('span');
    title.className = 'ed-choice-title';
    title.textContent = db.name || db.id;
    label.appendChild(input);
    label.appendChild(title);
    fs.appendChild(label);
  });
  wrap.appendChild(fs);
  return wrap;
}

async function exportSelected() {
  syncLayoutFromGrid();
  var form = await openDialog({ title: 'Export dashboards', body: exportBody(), confirmLabel: 'Export' });
  if (!form) return;
  var ids = Array.prototype.map.call(form.querySelectorAll('input[name="exportIds"]:checked'), function(i) { return i.value; });
  var chosen = dashboardConfig.dashboards.filter(function(db) { return ids.indexOf(db.id) !== -1; });
  if (!chosen.length) { toast('Pick at least one dashboard to export', { tone: 'error' }); return; }
  exportLayout(chosen);
}

// ── Preset gallery ───────────────────────────────────────────────────────

function presetBody(list) {
  var wrap = document.createElement('div');
  wrap.className = 'ed-import';
  var intro = document.createElement('p');
  intro.className = 'ed-preset-intro';
  intro.textContent = 'Pick a ready-made dashboard. It is added next to yours, and you can undo it right after.';
  wrap.appendChild(intro);
  var fs = document.createElement('fieldset');
  fs.className = 'ed-choice-group ed-preset-list';
  var legend = document.createElement('legend');
  legend.textContent = 'Presets';
  fs.appendChild(legend);
  list.forEach(function(p, i) {
    var label = document.createElement('label');
    label.className = 'ed-choice ed-preset';
    var input = document.createElement('input');
    input.type = 'radio';
    input.name = 'presetId';
    input.value = p.id;
    input.checked = i === 0;
    label.appendChild(input);
    if (p.hasPreview) {
      var img = document.createElement('img');
      img.className = 'ed-preset-img';
      img.alt = '';
      img.loading = 'lazy';
      img.src = '/api/presets/' + encodeURIComponent(p.id) + '/preview';
      label.appendChild(img);
    }
    var text = document.createElement('span');
    var title = document.createElement('span');
    title.className = 'ed-choice-title';
    title.textContent = p.name;
    var desc = document.createElement('span');
    desc.className = 'ed-choice-desc';
    desc.textContent = p.description;
    text.appendChild(title);
    text.appendChild(desc);
    var missing = availableMetrics.length ? p.metrics.filter(function(m) { return availableMetrics.indexOf(m) === -1; }) : [];
    var notes = [];
    notes.push(p.cards + (p.cards === 1 ? ' card' : ' cards'));
    if (missing.length) notes.push('uses ' + missing.length + (missing.length === 1 ? ' metric' : ' metrics') + ' you don\'t have yet: ' + missing.slice(0, 4).join(', ') + (missing.length > 4 ? ', …' : ''));
    if (p.remoteBackground) notes.push('its background picture loads from another site');
    var meta = document.createElement('span');
    meta.className = 'ed-choice-desc ed-preset-meta';
    meta.textContent = notes.join(' · ');
    text.appendChild(meta);
    label.appendChild(text);
    fs.appendChild(label);
  });
  wrap.appendChild(fs);
  return wrap;
}

async function browsePresets() {
  if (readOnly) return;
  var list;
  try {
    var res = await fetch('/api/presets', { credentials: 'same-origin' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    list = await res.json();
  } catch (err) {
    toast('Could not load the presets: ' + err.message, { tone: 'error', timeout: 8000 });
    return;
  }
  if (!Array.isArray(list) || !list.length) { toast('There are no presets to add'); return; }
  var form = await openDialog({ title: 'Add a preset', body: presetBody(list), confirmLabel: 'Add dashboard' });
  if (!form) return;
  var chosen = form.querySelector('input[name="presetId"]:checked');
  if (!chosen) return;
  var preset;
  try {
    var r = await fetch('/api/presets/' + encodeURIComponent(chosen.value), { credentials: 'same-origin' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    preset = await r.json();
  } catch (err) {
    toast('Could not load that preset: ' + err.message, { tone: 'error', timeout: 8000 });
    return;
  }
  var next;
  try {
    next = applyDashboardImport(dashboardConfig, preset, 'Append');
    if (!next.dashboards.length) throw new Error('The preset has no dashboards');
  } catch (err) {
    toast('Could not add the preset: ' + err.message, { tone: 'error', timeout: 8000 });
    return;
  }
  pushUndo();
  dashboardConfig = next;
  dashboardConfig.dashboards.forEach(function(db) { if (!Array.isArray(db.layout)) db.layout = []; });
  loadTab(dashboardConfig.dashboards[dashboardConfig.dashboards.length - 1].id, { skipSync: true });
  scheduleSave(0);
  toast('Added "' + (list.find(function(p) { return p.id === chosen.value; }) || {}).name + '"', { actionLabel: 'Undo', onAction: undo, timeout: 10000 });
}

function exportMenuItems() {
  var multi = dashboardConfig.dashboards.length > 1;
  var items = [{ label: 'Export this dashboard', icon: 'file', disabled: onControlsTab(), hint: onControlsTab() ? 'Not on the Controls page' : '', onSelect: exportThisDashboard }];
  if (multi) items.push({ label: 'Export selected…', icon: 'file', onSelect: exportSelected });
  items.push({ label: 'Export all dashboards', icon: 'file', onSelect: function() { exportLayout(); } });
  return items;
}

function importOptionsBody(fileName, importedCount, existingCount) {
  var wrap = document.createElement('div');
  wrap.className = 'ed-import';
  var file = document.createElement('div');
  file.className = 'ed-import-file';
  file.innerHTML = icon('file', 18);
  var fname = document.createElement('span');
  fname.className = 'ed-import-name';
  fname.textContent = fileName;
  var fcount = document.createElement('span');
  fcount.className = 'ed-import-count';
  fcount.textContent = importedCount + (importedCount === 1 ? ' dashboard' : ' dashboards');
  file.appendChild(fname);
  file.appendChild(fcount);
  wrap.appendChild(file);

  var fs = document.createElement('fieldset');
  fs.className = 'ed-choice-group';
  var legend = document.createElement('legend');
  legend.textContent = 'How should it be added?';
  fs.appendChild(legend);
  [
    ['Append', 'Add alongside your dashboards', 'You\'ll have ' + (existingCount + importedCount) + ' dashboards. Duplicate IDs get a suffix.'],
    ['Replace', 'Replace all dashboards', 'Your ' + existingCount + ' current ' + (existingCount === 1 ? 'dashboard' : 'dashboards') + ' will be removed. You can undo this right after.']
  ].forEach(function(opt, i) {
    var label = document.createElement('label');
    label.className = 'ed-choice';
    var input = document.createElement('input');
    input.type = 'radio';
    input.name = 'importMode';
    input.value = opt[0];
    input.checked = i === 0;
    var text = document.createElement('span');
    var title = document.createElement('span');
    title.className = 'ed-choice-title';
    title.textContent = opt[1];
    var desc = document.createElement('span');
    desc.className = 'ed-choice-desc';
    desc.textContent = opt[2];
    text.appendChild(title);
    text.appendChild(desc);
    label.appendChild(input);
    label.appendChild(text);
    fs.appendChild(label);
  });
  wrap.appendChild(fs);
  return wrap;
}

function importLayout() {
  if (readOnly) return;
  var input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.addEventListener('change', async function(e) {
    var file = e.target.files[0];
    if (!file) return;
    var imported;
    try {
      imported = JSON.parse(await file.text());
      if (!imported || !Array.isArray(imported.dashboards)) throw new Error('Invalid format: dashboards must be an array');
    } catch (err) {
      toast('Import failed: ' + err.message, { tone: 'error', timeout: 8000 });
      return;
    }
    var importedCount = imported.dashboards.length;
    var existingCount = dashboardConfig.dashboards.length;
    var form = await openDialog({
      title: 'Import layout',
      body: importOptionsBody(file.name, importedCount, existingCount),
      confirmLabel: 'Import ' + importedCount + (importedCount === 1 ? ' dashboard' : ' dashboards')
    });
    if (!form) return;
    var choice = form.elements.importMode.value;
    if (choice !== 'Append' && choice !== 'Replace') return;
    var next;
    try {
      next = applyDashboardImport(dashboardConfig, imported, choice);
      if (!next.dashboards.length) throw new Error('The file has no dashboards');
    } catch (err) {
      toast('Import failed: ' + err.message, { tone: 'error', timeout: 8000 });
      return;
    }
    pushUndo();
    dashboardConfig = next;
    dashboardConfig.dashboards.forEach(function(db) { if (!Array.isArray(db.layout)) db.layout = []; });
    var tabId = choice === 'Replace' || !dashboardConfig.dashboards.some(function(db) { return db.id === currentTabId; })
      ? dashboardConfig.dashboards[0].id
      : currentTabId;
    if (choice === 'Replace' && !dashboardConfig.dashboards.some(function(db) { return db.id === dashboardConfig.activeDashboard; })) {
      dashboardConfig.activeDashboard = tabId;
    }
    loadTab(tabId, { skipSync: true });
    scheduleSave(0);
    toast('Imported ' + importedCount + (importedCount === 1 ? ' dashboard' : ' dashboards'), { actionLabel: 'Undo', onAction: undo, timeout: 10000 });
  });
  input.click();
}

function openDashboardMenu() {
  var only = dashboardConfig.dashboards.length <= 1;
  var onControls = onControlsTab();
  var items = dashboardConfig.dashboards.map(function(db) {
    return { label: db.name || db.id, checked: db.id === currentTabId, onSelect: function() { if (db.id !== currentTabId) loadTab(db.id); } };
  });
  if (controlsTab) {
    items.push({ separator: true });
    items.push({ label: 'Controls page', icon: 'toggle', checked: onControls, hint: 'Switches, selectors, sliders and knobs', onSelect: function() { if (!onControls) loadTab(CONTROLS_TAB_ID); } });
  }
  items.push({ separator: true });
  items.push({ label: 'Layout grid…', icon: 'cards', hint: onControls ? 'Not on the Controls page' : '', disabled: readOnly || onControls, onSelect: function() { showDashboardStyle('dg-precision'); } });
  items.push({ label: 'Dashboard style…', icon: 'sun', hint: onControls ? 'Not on the Controls page' : '', disabled: readOnly || onControls, onSelect: function() { showDashboardStyle(); } });
  items.push({ label: 'Rename…', icon: 'text', disabled: readOnly || onControls, onSelect: function() { renameDashboard(); } });
  items.push({ label: 'Duplicate', icon: 'copy', disabled: readOnly || onControls, onSelect: duplicateDashboard });
  items.push({ label: 'New dashboard', icon: 'plus', disabled: readOnly, onSelect: newDashboard });
  items.push({ label: 'Add from a preset…', icon: 'cards', disabled: readOnly, onSelect: browsePresets });
  if (isNarrow()) {
    items.push({ separator: true });
    exportMenuItems().forEach(function(it) { items.push(it); });
    items.push({ label: 'Import from file…', icon: 'file', disabled: readOnly, onSelect: importLayout });
  }
  items.push({ separator: true });
  items.push({ label: 'Delete dashboard…', icon: 'trash', danger: true, disabled: readOnly || only || onControls, hint: onControls ? '' : only ? 'Only one left' : '', onSelect: deleteDashboard });
  openMenu($('dash-menu-btn'), items, { label: 'Dashboards' });
}

function openIoMenu() {
  openMenu($('io-btn'), exportMenuItems().concat([
    { label: 'Import from file…', icon: 'file', disabled: readOnly, onSelect: importLayout }
  ]), { label: 'Import or export' });
}

// ── Leaving the editor ───────────────────────────────────────────────────

var leaving = false;

function isSettled() { return !saveTimer && !saving && saveState === 'saved'; }

async function leaveTo(url, opts) {
  opts = opts || {};
  var ok = readOnly || isSettled() || await flushSave();
  if (!ok) {
    if (opts.allowDiscard) {
      var form = await openDialog({
        title: 'Leave without saving?',
        body: "<p>Your latest changes couldn't be saved. If you leave now, they'll be lost.</p>",
        confirmLabel: 'Leave anyway', cancelLabel: 'Stay', danger: true, alert: true
      });
      if (!form) return;
    } else {
      toast("Your changes aren't saved yet. Use Retry at the top, then try again.", { tone: 'error', timeout: 8000 });
      return;
    }
  }
  leaving = true;
  window.location.href = url;
}

// ── Sheets (narrow screens) ──────────────────────────────────────────────

function openSheet(name) {
  if (!isNarrow()) return;
  document.body.dataset.sheet = name;
  $('sheet-scrim').hidden = false;
  $('library-btn').setAttribute('aria-expanded', String(name === 'library'));
  var sheet = $(name);
  var focusTarget = name === 'library' ? $('library-search') : sheet.querySelector('[role="tab"][aria-selected="true"]');
  if (focusTarget) setTimeout(function() { focusTarget.focus(); }, 50);
}

function closeSheets() {
  var was = document.body.dataset.sheet;
  if (!was) return;
  delete document.body.dataset.sheet;
  $('sheet-scrim').hidden = true;
  $('library-btn').setAttribute('aria-expanded', 'false');
  if (was === 'library') $('library-btn').focus();
}

// ── Setup ────────────────────────────────────────────────────────────────

function hydrateIcons(root) {
  root.querySelectorAll('[data-icon]').forEach(function(el) {
    el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon, parseInt(el.dataset.size, 10) || 20));
    el.removeAttribute('data-icon');
  });
}

function enterReadOnly() {
  readOnly = true;
  document.body.classList.add('is-readonly');
  $('readonly-banner').hidden = false;
  $('library').setAttribute('inert', '');
  $('library-btn').disabled = true;
  setSaveStatus('readonly');
  updateUndoButtons();
}

function wireTopbar() {
  $('dash-menu-btn').addEventListener('click', openDashboardMenu);
  $('io-btn').addEventListener('click', openIoMenu);
  $('undo-btn').addEventListener('click', undo);
  $('redo-btn').addEventListener('click', redo);
  var exitUrl = function() { return onControlsTab() ? '/controls' : '/?tab=' + encodeURIComponent(currentTabId); };
  $('done-btn').addEventListener('click', function() {
    leaveTo(exitUrl());
  });
  $('back-link').addEventListener('click', function(e) {
    e.preventDefault();
    leaveTo(exitUrl(), { allowDiscard: true });
  });
  $('library-btn').addEventListener('click', function() {
    if (document.body.dataset.sheet === 'library') closeSheets(); else openSheet('library');
  });
  $('sheet-scrim').addEventListener('click', closeSheets);
  document.querySelectorAll('[data-close-sheet]').forEach(function(b) { b.addEventListener('click', closeSheets); });
  window.matchMedia('(max-width: 900px)').addEventListener('change', closeSheets);

  // Phones never show the leave warning below: switching apps only hides the
  // page, and it may be closed after that without notice. A change still
  // waiting for its short delay is saved as soon as the page is hidden.
  document.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'hidden' && saveTimer && !readOnly) flushSave();
  });

  window.addEventListener('beforeunload', function(e) {
    if (leaving || readOnly || isSettled()) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

function wireKeyboard() {
  document.addEventListener('keydown', function(e) {
    if (document.querySelector('dialog[open]')) return;
    var t = e.target;
    var typing = t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]');
    var mod = e.ctrlKey || e.metaKey;
    var key = (e.key || '').toLowerCase();
    if (mod && !typing && key === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && !typing && key === 'y') { e.preventDefault(); redo(); return; }
    // Copy the selected block, unless text is selected (then the browser copies that).
    var textSelected = window.getSelection && String(window.getSelection()).length > 0;
    if (mod && !typing && !e.shiftKey && !e.altKey && key === 'c' && selectedBlockId && !textSelected) { e.preventDefault(); copyBlock(selectedBlockId); return; }
    if (mod && !typing && !e.shiftKey && !e.altKey && key === 'v' && readClipboard()) { e.preventDefault(); pasteBlock(); return; }
    if (e.key === 'Escape') {
      if (isMenuOpen()) { closeMenu(true); return; }
      if (document.body.dataset.sheet) { closeSheets(); return; }
      if (selectedBlockId && !typing) {
        var el = gridItemEl(selectedBlockId);
        selectBlock(null);
        if (el) el.querySelector('.grid-stack-item-content').focus();
      }
    }
  });
}

/** Signed in: the Controls page layout, shown as its own entry in the dashboard menu. */
async function loadControlsTab() {
  try {
    var res = await fetch('/api/controls/layout');
    if (!res.ok) return;
    var data = await res.json();
    var layout = Array.isArray(data.layout) ? data.layout : [];
    controlsTab = { id: CONTROLS_TAB_ID, name: 'Controls page', layout: layout, controls: true };
    controlsSaved = JSON.stringify(layout);
  } catch (e) { controlsTab = null; }
}

async function initEditor() {
  initTheme();
  initColorPicker(); // colour inputs open an in-page picker that stays on screen
  hydrateIcons(document);
  showLoading('Loading editor…');
  try {
    fetch('/api/settings').then(function(r) { return r.json(); }).then(function(s) {
      try {
        var ext = JSON.parse(s.external_sources || '[]');
        availableRestSources = ext.map(function(x) { return x.name; }).filter(Boolean);
      } catch (e) { availableRestSources = []; }
    }).catch(function() { availableRestSources = []; });
    // Metrics for the settings dropdowns: fetched once, not on every open.
    // Live metrics plus ones created in Settings or mapped to a source that
    // have no reading yet, so a card can be set up before its first poll.
    metricsPromise = Promise.all([
      fetchDashboardState().then(function(state) { return state.metrics ? Object.keys(state.metrics) : []; }).catch(function(e) {
        console.warn('Could not fetch metrics for settings dropdowns:', e);
        return [];
      }),
      fetch('/api/metrics/list').then(function(r) { return r.ok ? r.json() : []; }).then(function(l) {
        return (Array.isArray(l) ? l : []).map(function(m) { return m && m.name; }).filter(Boolean);
      }).catch(function() { return []; }),
      fetch('/api/switchable-entities').then(function(r) { return r.ok ? r.json() : []; }).catch(function() { return []; })
    ]).then(function(res) {
      var seen = {};
      availableMetrics = res[0].concat(res[1]).filter(function(n) { return seen[n] ? false : (seen[n] = true); }).sort();
      switchables = Array.isArray(res[2]) ? res[2] : [];
    });
    // Settings → Appearance: what a dashboard looks like unless it sets its own.
    fetchPublicConfig().then(function(cfg) { defaultLook = globalAppearance(cfg || {}); applyEditorLook(); refreshDashboardStyle(); }).catch(function() { /* the built-in defaults stay */ });
    var authPromise = fetch('/api/auth/status').then(function(r) { return r.json(); }).catch(function() { return { authenticated: true }; });

    dashboardConfig = await fetchDashboardConfig();
    if (!dashboardConfig || typeof dashboardConfig !== 'object') dashboardConfig = {};
    if (!Array.isArray(dashboardConfig.dashboards) || !dashboardConfig.dashboards.length) {
      dashboardConfig.dashboards = [{ id: 'main', name: 'Main', layout: [] }];
      dashboardConfig.activeDashboard = 'main';
    }
    dashboardConfig.dashboards.forEach(function(db) { if (!Array.isArray(db.layout)) db.layout = []; });
    var auth = await authPromise;
    if (auth && auth.authenticated === false) enterReadOnly();
    else await loadControlsTab();
    var requestedTab = new URLSearchParams(window.location.search).get('tab');
    currentTabId = findTab(requestedTab)
      ? requestedTab
      : (dashboardConfig.dashboards.some(function(db) { return db.id === dashboardConfig.activeDashboard; })
        ? dashboardConfig.activeDashboard
        : dashboardConfig.dashboards[0].id);

    await metricsPromise;

    buildToolbar();
    wireLibrary();
    wireCanvas();
    wireTopbar();
    wireKeyboard();
    loadTab(currentTabId, { skipSync: true });
    refreshPreviews();
    if (window.ResizeObserver) new ResizeObserver(function() { applyPreviewScale(); }).observe($('grid'));
    window.addEventListener('resize', applyPreviewScale);
    setInterval(function() { if (!document.hidden) refreshPreviews(); }, 30000);
    setSaveStatus(readOnly ? 'readonly' : 'saved');
    updateUndoButtons();
    hideLoading();
  } catch (e) {
    console.error('Editor failed to load:', e);
    hideLoading();
    var empty = $('empty-state');
    empty.hidden = false;
    empty.innerHTML = '<h2>The editor couldn\'t load</h2><p></p><button type="button" class="ed-btn ed-btn-primary">Try again</button>';
    empty.querySelector('p').textContent = e.message || String(e);
    empty.querySelector('button').addEventListener('click', function() { window.location.reload(); });
  }
}

initEditor();
