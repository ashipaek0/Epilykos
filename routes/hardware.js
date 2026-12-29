/**
 * Hardware and software card API (mounted at /api/hardware; the work is in modules/hardwareInfo.js).
 *
 *   GET  /          the card's figures. Signed in: everything. A visitor gets { visible: false } unless the owner has
 *                   shared the card, and then no host name, address, backup time or database size
 *   POST /share     { public: true|false }: share the card with visitors or not. Signed in only; the global API CSRF check applies
 */
'use strict';
const router = require('express').Router();
const { isAuthenticated } = require('../modules/sessionAuth');
const hardware = require('../modules/hardwareInfo');

const authed = req => !!(req.session && req.session.authenticated);

router.get('/', (req, res, next) => {
  try { res.set('Cache-Control', 'no-store'); res.json(hardware.view({ authed: authed(req) })); } catch (e) { next(e); }
});

router.post('/share', isAuthenticated, (req, res, next) => {
  try { hardware.setShared(!!req.body && req.body.public === true); res.json({ public: hardware.isShared() }); } catch (e) { next(e); }
});

module.exports = router;
