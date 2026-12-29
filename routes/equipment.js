/**
 * Equipment card API (mounted at /api/equipment; the work is in modules/equipment.js).
 *
 *   GET  /          the card's figures. A signed-in user gets everything (serials masked, dates, checks); a visitor gets the
 *                   public part, or { visible: false } unless the owner has shared the card
 *   GET  /serial    the full serial numbers: signed in only, never cached, and asked for again each time they are shown
 *   GET  /settings  the typed details and the sharing choice: signed in only
 *   POST /settings  save them: signed in only. Global API CSRF protection applies.
 *
 * The serial numbers are what a warranty claim or a call pretending to be support needs, so they are not part of any
 * other response, and API v1 and the MCP server do not carry them.
 */
'use strict';
const router = require('express').Router();
const { isAuthenticated } = require('../modules/sessionAuth');
const equipment = require('../modules/equipment');

const authed = req => !!(req.session && req.session.authenticated);

router.get('/', (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(equipment.view({ authed: authed(req) }));
  } catch (e) { next(e); }
});

router.get('/serial', isAuthenticated, (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ serials: equipment.serials() });
  } catch (e) { next(e); }
});

router.get('/settings', isAuthenticated, (req, res, next) => {
  try { res.set('Cache-Control', 'no-store'); res.json(equipment.loadSettings()); } catch (e) { next(e); }
});

router.post('/settings', isAuthenticated, (req, res, next) => {
  try { res.json(equipment.saveSettings(req.body || {})); } catch (e) { next(e); }
});

module.exports = router;
