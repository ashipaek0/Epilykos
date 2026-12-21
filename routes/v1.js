'use strict';
/**
 * The public API, version 1 (mounted at /api/v1). For scripts, agents and other programs; the web pages use
 * their own routes, which change whenever the pages do. This one keeps its shapes: a change that would break
 * a client becomes /api/v2, and v1 keeps working alongside it. The description is at /api/v1/openapi.json
 * (modules/apiV1Spec.js), and test/api-v1.test.js holds both to the shapes.
 *
 * Conventions:
 *   - Sign in with an API token (Authorization: Bearer …; modules/apiTokens.js) or a browser session.
 *   - Replies are JSON objects, never bare arrays, so fields can be added without breaking anyone.
 *   - Times are ISO 8601 in UTC. Readings carry their unit and how old they are.
 *   - Errors are { error: "what went wrong", code: "machine_readable" } with a matching HTTP status.
 *   - Changes go through the same checks as the pages: profile limits and the read-back for device settings,
 *     validation for automations, "Allow device changes", and the Controls unlock (a control or admin token
 *     counts as unlocked; a browser session unlocks on the Controls page). Every change is in the change log.
 *
 * The work is in modules/apiV1.js, which the MCP server (modules/mcpServer.js) calls too; this file only maps
 * HTTP onto it.
 *
 * @module routes/v1
 */
const express = require('express');
const api = require('../modules/apiV1');
const { logger } = require('../modules/logger');

const router = express.Router();
const body = req => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

/** A route that runs one operation: `input(req)` picks its input from the path, query and body. */
const run = (op, input = () => ({})) => async (req, res) => {
  const { status, body: reply, type } = await op(req, input(req));
  // A reply that isn't JSON (a sketch as SVG) says its type; it is sent as a download-safe file of that type.
  if (type) return res.status(status).set('Content-Type', type).set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'").send(reply);
  res.status(status).json(reply);
};
const send = (res, r) => res.status(r.status).json(r.body);

router.use((req, res, next) => {
  if (req.session && req.session.authenticated) return next();
  send(res, api.fail(401, 'unauthenticated', 'Send an API token (Authorization: Bearer …) or sign in.'));
});

router.get('/', run(api.about));
router.get('/openapi.json', (req, res) => res.json(require('../modules/apiV1Spec').spec()));

router.get('/readings', run(api.listReadings, req => ({ names: req.query.names })));
router.get('/readings/:name', run(api.getReading, req => ({ name: req.params.name })));
router.get('/readings/:name/history', run(api.readingHistory, req => ({ name: req.params.name, hours: req.query.hours, maxPoints: req.query.maxPoints })));

router.get('/devices', run(api.listDevices));
router.get('/devices/changes', run(api.listChanges, req => ({ limit: req.query.limit })));
router.get('/devices/:device/settings/:setting', run(api.readSetting, req => ({ device: req.params.device, setting: req.params.setting })));
router.put('/devices/:device/settings/:setting', run(api.changeSetting, req => ({
  device: req.params.device, setting: req.params.setting, value: body(req).value, expected: body(req).expected,
})));

router.get('/automations', run(api.listAutomations));
router.get('/automations/targets', run(api.automationTargets));
router.get('/automations/runs', run(api.automationRuns, req => ({ id: req.query.id, limit: req.query.limit })));
router.post('/automations/validate', run(api.validateAutomation, req => ({ definition: body(req) })));
router.post('/automations/dry-run', run(api.dryRunAutomation, req => ({ definition: body(req) })));
router.post('/automations', run(api.createAutomation, req => ({ definition: body(req) })));
router.post('/automations/pause', run(api.setAutomationsPaused, () => ({ paused: true })));
router.post('/automations/unpause', run(api.setAutomationsPaused, () => ({ paused: false })));
router.get('/automations/:id', run(api.getAutomation, req => ({ id: req.params.id })));
router.put('/automations/:id', run(api.replaceAutomation, req => ({ id: req.params.id, definition: body(req) })));
router.delete('/automations/:id', run(api.deleteAutomation, req => ({ id: req.params.id })));
router.post('/automations/:id/enable', run(api.setAutomationEnabled, req => ({ id: req.params.id, enabled: true })));
router.post('/automations/:id/disable', run(api.setAutomationEnabled, req => ({ id: req.params.id, enabled: false })));
router.post('/automations/:id/suspend', run(api.suspendAutomation, req => ({ id: req.params.id, hours: body(req).hours, untilResumed: body(req).untilResumed })));
router.post('/automations/:id/resume', run(api.resumeAutomation, req => ({ id: req.params.id })));

router.get('/card-types', run(api.listCardTypes, req => ({ group: req.query.group })));
router.get('/card-types/:type', run(api.getCardType, req => ({ type: req.params.type })));
router.post('/cards/check', run(api.checkCard, req => ({ card: body(req).card, placement: body(req).placement })));

router.get('/dashboards', run(api.listDashboards));
router.get('/dashboards/:id', run(api.getDashboard, req => ({ id: req.params.id })));
router.get('/dashboard-drafts', run(api.listDrafts));
router.post('/dashboard-drafts', run(api.createDraft, req => ({ draft: body(req) })));
router.get('/dashboard-drafts/:id', run(api.getDraft, req => ({ id: req.params.id })));
router.put('/dashboard-drafts/:id', run(api.updateDraft, req => ({ id: req.params.id, draft: body(req) })));
router.delete('/dashboard-drafts/:id', run(api.deleteDraft, req => ({ id: req.params.id })));
router.post('/dashboard-drafts/:id/publish', run(api.publishDraft, req => ({ id: req.params.id })));
router.get('/dashboard-history', run(api.dashboardHistory));
router.get('/card-looks', run(api.cardLooks));
router.get('/dashboards/:id/sketch', run(api.sketchDashboard, req => ({ id: req.params.id, format: req.query.format })));
router.get('/dashboard-drafts/:id/sketch', run(api.sketchDraft, req => ({ id: req.params.id, format: req.query.format })));
router.post('/dashboard-history/:id/restore', run(api.restoreDashboard, req => ({ id: req.params.id })));

router.get('/notices', run(api.notices));
router.get('/health', run(api.health));

// Anything else under /api/v1, and errors, in the same shape.
router.use((req, res) => send(res, api.fail(404, 'not_found', 'No such endpoint in API v1. See /api/v1/openapi.json.')));
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  logger.error(`API v1 ${req.method} ${req.originalUrl.split('?')[0]}: ${err && err.message}`);
  send(res, api.fail(500, 'internal', 'Something went wrong on the box. The log has the details.'));
});

module.exports = router;
