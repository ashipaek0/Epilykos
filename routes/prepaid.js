/**
 * Prepaid meter API (mounted at /api/prepaid; the work is in modules/prepaidMeter.js). Anyone who can see the
 * dashboard may read the balance, unless it is set to be private, in which case only a signed-in user gets it; the
 * entries, the settings and every change need a signed-in user. Global API CSRF protection applies to the changes.
 *
 *   GET  /            the balance (and, signed in, the entries)
 *   GET  POST /settings
 *   POST /recharge    units bought: { units, amount, ts }
 *   POST /correct     the meter's reading, when the balance has drifted: { units, learn }
 *   POST /undo        take back the last entry
 *
 * Express passes an error thrown in a handler to the app's error handler.
 */
'use strict';
const router = require('express').Router();
const { isAuthenticated } = require('../modules/sessionAuth');
const prepaid = require('../modules/prepaidMeter');

const authed = req => !!(req.session && req.session.authenticated);
// A change the meter refused (bad units, nothing to undo...) is a 400 with its reason.
const answer = (res, r) => (r.error ? res.status(400).json({ error: r.error }) : res.json(r));

router.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(prepaid.view({ authed: authed(req) }));
});

router.get('/settings', isAuthenticated, (req, res) => res.json(prepaid.settingsView()));

router.post('/settings', isAuthenticated, (req, res) => res.json(prepaid.saveSettings(req.body || {})));

router.post('/recharge', isAuthenticated, (req, res) => {
  const b = req.body || {};
  answer(res, prepaid.addRecharge(b.units, b.amount, b.ts));
});

router.post('/correct', isAuthenticated, (req, res) => {
  const b = req.body || {};
  answer(res, prepaid.addCorrection(b.units, b.learn === true));
});

router.post('/undo', isAuthenticated, (req, res) => answer(res, prepaid.undoLast()));

module.exports = router;
