/**
 * Metric setup routes (mounted at /api). Signed-in only.
 *
 *   GET  POST /role-metrics              which metric is Solar, Home use, Battery, Grid...
 *   GET  POST /battery-estimator         the Virtual Battery: a state of charge counted from the battery current
 *   POST      /battery-estimator/soc     set the Virtual Battery's charge by hand
 *   GET  POST /combined-metrics          the combined metrics (sums, energy from power...) and their last cycle
 *   POST      /combined-metrics/preview  what a definition would give now, without saving it
 *
 * @module routes/metricConfig
 */
const express = require('express');
const { logger } = require('../modules/logger');
const { getConfig, setConfig, getDb } = require('../modules/database');
const { isAuthenticated } = require('../modules/sessionAuth');

const router = express.Router();

// ── Role metrics ────────────────────────────────────────────────────

router.use('/role-metrics', isAuthenticated);
router.get('/role-metrics', (req, res) => {
  const raw = getConfig('role_metrics');
  res.json(raw ? JSON.parse(raw) : {});
});
router.post('/role-metrics', (req, res) => {
  const mapping = req.body;
  if (typeof mapping !== 'object' || mapping === null) return res.status(400).json({ error: 'Expected JSON object' });
  setConfig('role_metrics', JSON.stringify(mapping));
  logger.info('[role-metrics] Updated mapping:', mapping);
  res.json({ success: true });
});

// ── Virtual Battery (Settings > Virtual Battery) ────────────────────

/**
 * What the Virtual Battery card shows: the saved settings, the settings in effect (gaps filled from what was
 * detected), the battery voltage it detected, its status, metric suggestions, and the chemistries to pick from.
 */
function batteryEstimatorView() {
  const be = require('../modules/batteryEstimator');
  let saved = {};
  try { saved = JSON.parse(getConfig(be.CONFIG_KEY) || '{}') || {}; } catch (_) { saved = {}; }
  // Each chemistry without its voltage curve, which the page doesn't need.
  const chemistries = Object.fromEntries(Object.entries(be.CHEMISTRY).map(([k, { curve, ...v }]) => [k, v]));
  const suggestions = be.suggestions();
  const detected = be.detectNominal(suggestions);
  return {
    settings: saved,
    effective: be.settings(saved, detected),
    detected_nominal: detected,
    status: be.getStatus(),
    suggestions,
    chemistries,
  };
}

router.use('/battery-estimator', isAuthenticated);
router.get('/battery-estimator', (req, res) => res.json(batteryEstimatorView()));
router.post('/battery-estimator', (req, res) => {
  try { require('../modules/batteryEstimator').saveSettings(req.body && req.body.settings); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  res.json(batteryEstimatorView());
});
router.post('/battery-estimator/soc', (req, res) => {
  try { require('../modules/batteryEstimator').setSoc(req.body && req.body.soc); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  res.json(batteryEstimatorView());
});

// ── Combined metrics (Settings > Metrics) ───────────────────────────

// The optional settings a definition may carry (each function uses some of them), and which of them are numbers.
const DEFINITION_SETTINGS = ['weights', 'factor', 'offset', 'input_unit', 'start', 'stale_seconds', 'missing', 'note', 'when', 'on_at', 'off_at', 'daily', 'days', 'include_today'];
const NUMBER_SETTINGS = ['factor', 'offset', 'start', 'stale_seconds', 'on_at', 'off_at'];

/** A definition as sent by the settings page, cleaned up: trimmed text, numbers as numbers, unknown fields dropped. */
function cleanDefinition(raw) {
  const def = {
    // A new definition gets an id here; a saved one keeps its own.
    id: typeof raw.id === 'string' && /^[a-z0-9_-]{1,40}$/i.test(raw.id)
      ? raw.id
      : `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: String(raw.name || '').trim(),
    unit: String(raw.unit || '').trim().slice(0, 12),
    enabled: raw.enabled !== false,
    fn: raw.fn,
    inputs: (Array.isArray(raw.inputs) ? raw.inputs : []).map(x => String(x || '').trim()).filter(Boolean),
  };
  for (const k of DEFINITION_SETTINGS) if (raw[k] !== undefined && raw[k] !== '') def[k] = raw[k];
  if (def.weights) def.weights = def.weights.map(Number);
  for (const k of NUMBER_SETTINGS) if (def[k] !== undefined) def[k] = Number(def[k]);
  if (def.days !== undefined) def.days = Number(def.days);   // average per day: the last N days (empty = every day on record)
  if (typeof def.note === 'string') def.note = def.note.slice(0, 200);
  // Names shown for the inputs on cards that list the parts: { input: label }, only for inputs in use.
  if (raw.labels && typeof raw.labels === 'object' && !Array.isArray(raw.labels)) {
    const labels = {};
    for (const input of def.inputs) {
      const label = typeof raw.labels[input] === 'string' ? raw.labels[input].trim().slice(0, 40) : '';
      if (label) labels[input] = label;
    }
    if (Object.keys(labels).length) def.labels = labels;
  }
  return def;
}

/** Adds each combined metric to the metric list with its unit, so pickers and the data-spike guard know it. */
function listCombinedMetrics(definitions) {
  try {
    const list = JSON.parse(getConfig('user_metrics') || '[]');
    let changed = false;
    for (const d of definitions) {
      const row = list.find(m => m && m.name === d.name);
      if (!row) { list.push({ name: d.name, unit: d.unit, createdAt: Date.now(), combined: true }); changed = true; }
      else if (d.unit && row.unit !== d.unit) { row.unit = d.unit; changed = true; }
    }
    if (changed) setConfig('user_metrics', JSON.stringify(list));
  } catch (err) { logger.warn('[combined] could not list metrics:', err.message); }
}

/** A reading's time in Unix seconds (some sources save milliseconds). */
const toSeconds = timestamp => (Number(timestamp) > 1e12 ? Math.floor(timestamp / 1000) : Number(timestamp));

router.use('/combined-metrics', isAuthenticated);

router.get('/combined-metrics', (req, res) => {
  const cm = require('../modules/combinedMetrics');
  res.json({ definitions: cm.loadDefinitions(), status: cm.getCombinedStatus(), functions: cm.FNS, auto_labels: cm.autoLabels() });
});

// Saves every definition at once. Each is checked against the ones before it, and metrics that use each other in a
// loop are refused.
router.post('/combined-metrics', (req, res) => {
  const cm = require('../modules/combinedMetrics');
  const defs = Array.isArray(req.body?.definitions) ? req.body.definitions : null;
  if (!defs || defs.length > 100) return res.status(400).json({ error: 'Expected up to 100 definitions.' });
  const clean = [];
  for (const raw of defs) {
    const def = cleanDefinition(raw);
    const errors = cm.validateDefinition(def, clean);
    if (errors.length) return res.status(400).json({ error: `${def.name || 'A combined metric'}: ${errors[0]}`, errors });
    clean.push(def);
  }
  const { cyclic } = cm.orderDefinitions(clean);
  if (cyclic.length) return res.status(400).json({ error: `These combined metrics use each other in a loop: ${cyclic.join(', ')}.` });

  setConfig(cm.CONFIG_KEY, JSON.stringify(clean));
  // Forget the running state (energy counters and the like) of definitions that were removed.
  try { cm.pruneState(clean); } catch (err) { logger.warn('[combined] could not tidy state:', err.message); }
  listCombinedMetrics(clean);
  logger.info(`[combined] saved ${clean.length} combined metrics`);
  res.json({ success: true, definitions: clean });
});

// What a definition would give right now, from the latest readings, without saving it.
router.post('/combined-metrics/preview', (req, res) => {
  const cm = require('../modules/combinedMetrics');
  const def = req.body || {};
  const errors = cm.validateDefinition(def);
  if (errors.length) return res.status(400).json({ error: errors[0], errors });
  const { flushMetrics } = require('../modules/database');
  flushMetrics();   // include readings still waiting to be written
  const stmt = getDb().prepare('SELECT value, timestamp FROM latest_metrics WHERE metric = ?');
  const now = Math.floor(Date.now() / 1000);

  // Each input's latest value and how old it is (seconds).
  const inputs = def.inputs.map(name => {
    const row = stmt.get(String(name).trim());
    const ts = row ? toSeconds(row.timestamp) : null;
    return { name, value: row ? row.value : null, age: ts == null ? null : now - ts };
  });
  const latest = name => {
    const row = stmt.get(String(name).trim());
    if (!row || row.value == null) return null;
    return { value: Number(row.value), timestamp: toSeconds(row.timestamp) };
  };
  const result = cm.evaluate(def, latest, null, now);

  let note = result.note || null;
  if (['energy_today', 'energy_total', 'counter_today'].includes(def.fn)) note = 'Energy and daily counters start counting once saved.';
  else if (def.fn === 'threshold') note = 'Between the two limits it keeps its last state, and starts Off.';
  res.json({ inputs, value: result.skip ? null : result.value, skip: result.skip || null, note });
});

module.exports = router;
module.exports.batteryEstimatorView = batteryEstimatorView;
