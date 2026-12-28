/**
 * Annual recap API (modules/recap.js). A signed-in user always gets it; a visitor only when the recap is shared with
 * visitors (Settings → Recap), and then without the lifetime baseline, and without the battery and EV charging unless
 * every reading is shared. Settings and recomputing need a signed-in user. Global API CSRF protection applies.
 */
'use strict';
const router = require('express').Router();
const { isAuthenticated } = require('../modules/sessionAuth');
const recap = require('../modules/recap');
const publicMetrics = require('../modules/publicMetrics');

const authed = req => !!(req.session && req.session.authenticated);
const mayRead = req => authed(req) || recap.loadSettings().public === true;
// Turned off in Settings: nothing is offered, to anyone.
const isOff = () => recap.loadSettings().enabled === false;
const yearOf = req => (/^\d{4}$/.test(req.params.year) ? Number(req.params.year) : NaN);

router.get('/settings', isAuthenticated, (req, res, next) => { try { res.json(recap.loadSettings()); } catch (e) { next(e); } });
// The settings page: the settings, the metric names to pick from, and what they fall back to when left empty.
router.get('/setup', isAuthenticated, (req, res, next) => {
  try {
    const db = require('../modules/database');
    const metrics = db.getDb().prepare('SELECT metric FROM latest_metrics ORDER BY metric').all().map(r => r.metric);
    let kwp = null;
    try { kwp = Math.round(require('../modules/solar').getArrays().reduce((t, a) => t + a.kwp, 0) * 100) / 100 || null; } catch (_) { kwp = null; }
    const pv = recap.pvgisInputs({ ...recap.loadSettings(), pvgis: true });
    res.json({
      settings: recap.loadSettings(), metrics, years: recap.availableYears(),
      fallbacks: { batteryKwh: Number(db.getConfig('battery_capacity_kwh')) || null, installDate: db.getConfig('solar_install_date') || null, kwp },
      pvgisReady: Boolean(pv),
    });
  } catch (e) { next(e); }
});
router.post('/settings', isAuthenticated, (req, res, next) => { try { res.json(recap.saveSettings(req.body || {})); } catch (e) { next(e); } });

router.get('/years', (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    if (!mayRead(req)) return res.status(401).json({ error: 'Sign in to see the recap' });
    res.json({ years: isOff() ? [] : recap.availableYears() });
  } catch (e) { next(e); }
});

router.get('/:year', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    if (!mayRead(req)) return res.status(401).json({ error: 'Sign in to see the recap' });
    if (isOff()) return res.status(404).json({ error: 'The annual recap is turned off' });
    const r = await recap.getRecap(yearOf(req));
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.json(authed(req) ? r.recap : recap.forVisitor(r.recap, publicMetrics.seesAll(req)));
  } catch (e) { next(e); }
});

router.post('/:year/recompute', isAuthenticated, async (req, res, next) => {
  try {
    const r = await recap.getRecap(yearOf(req), { fresh: true });
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.json(r.recap);
  } catch (e) { next(e); }
});

module.exports = router;
