/**
 * Sun tracker and Sky map cards API (mounted at /api/sun; the work is in modules/sunCards.js).
 *
 *   GET  /          the place, time zone and panels. A visitor gets { visible: false } unless the owner has shared the
 *                   cards, and then a place rounded to a whole degree
 *   POST /share     { public: true|false }: share both cards with visitors or not. Signed in only; the global API CSRF check applies
 */
'use strict';
const router = require('express').Router();
const { isAuthenticated } = require('../modules/sessionAuth');
const sun = require('../modules/sunCards');

router.get('/', (req, res, next) => {
  try { res.set('Cache-Control', 'no-store'); res.json(sun.view({ authed: !!(req.session && req.session.authenticated) })); } catch (e) { next(e); }
});

router.post('/share', isAuthenticated, (req, res, next) => {
  try { res.json({ public: sun.setShared(!!req.body && req.body.public === true) }); } catch (e) { next(e); }
});

module.exports = router;
