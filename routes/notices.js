'use strict';
/**
 * Maintenance notices for signed-in users (mounted at /api/notices): the reminders shown on the
 * dashboard and in Settings (backup overdue, database check results, unreadable saved secrets...).
 *
 *   GET  /                  the current notices
 *   POST /database/check    start a database check now (it runs in the background)
 *   POST /backup/snooze     hide the "make a backup" reminder for a week
 */
const router = require('express').Router();
const check = require('../modules/dbCheck');
const { setConfig } = require('../modules/database');

const WEEK_MS = 7 * 86400000;

router.get('/', async (req, res, next) => {
  try { res.json(await require('../modules/notices').status()); } catch (e) { next(e); }
});

router.post('/database/check', (req, res) => {
  check.run('manual check');
  res.status(202).json({ running: true });
});

router.post('/backup/snooze', (req, res) => {
  setConfig('backup_reminder_until', String(Date.now() + WEEK_MS));
  res.json({ ok: true });
});

module.exports = router;
