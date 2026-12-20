'use strict';
/**
 * Settings → Security → API tokens (mounted at /api/tokens, signed-in only; tokens themselves can
 * never reach these routes: modules/apiTokens.js).
 *
 *   GET  /            the tokens, without the secrets
 *   POST /            { name, scope, password } makes one; the token is in this reply only
 *   POST /:id/revoke  stops it at once
 *
 * Making a token asks for the admin password again: a token outlives the session it was made in.
 *
 * @module routes/apiTokens
 */
const express = require('express');
const apiTokens = require('../modules/apiTokens');
const { loginLimiter, verifyPasswordAsync } = require('../modules/sessionAuth');
const { logger } = require('../modules/logger');

const router = express.Router();

router.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ tokens: apiTokens.list(), scopes: apiTokens.SCOPES });
});

router.post('/', loginLimiter, async (req, res) => {
  const { name, scope, password } = req.body || {};
  if (!(await verifyPasswordAsync(password))) {
    return res.status(403).json({ error: 'That password is not right.' });
  }
  try {
    const { token, record } = apiTokens.create({ name, scope });
    res.set('Cache-Control', 'no-store').json({ token, record });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    logger.error('Could not make an API token: ' + err.message);
    res.status(500).json({ error: 'Could not make the token. Try again.' });
  }
});

router.post('/:id/revoke', (req, res) => {
  if (!apiTokens.revoke(req.params.id)) return res.status(404).json({ error: 'No such token. It may already be revoked.' });
  res.json({ success: true, tokens: apiTokens.list() });
});

module.exports = router;
