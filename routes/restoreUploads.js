'use strict';
/**
 * Restore-by-upload API (mounted at /api/restore-jobs, signed-in only). The work itself is in
 * modules/restoreUploads.js; these routes only translate HTTP to it.
 *
 *   GET  /                 free space for a restore, and the latest restore's status
 *   POST /                 start a restore: { bytes, name }
 *   GET  /:id              a restore's status
 *   PUT  /:id/chunks       the next chunk, as raw bytes, with its offset in X-Restore-Offset
 *   POST /:id/passphrase   the backup's passphrase: { passphrase } or { skip: true }
 *   POST /:id/cancel       stop the restore (not once the swap has started)
 */
const express = require('express');

module.exports = function restoreUploadRoutes(manager) {
  const router = express.Router();

  // Runs a handler and turns its errors into JSON with the right status (507 when the disk is full).
  const handle = operation => async (req, res) => {
    try { await operation(req, res); }
    catch (error) {
      if (res.headersSent || res.destroyed) return;
      res.status(error.status || (error.code === 'ENOSPC' ? 507 : 500)).json({ error: error.message });
    }
  };

  router.get('/', handle((req, res) => res.json({ ...manager.capacity(), status: manager.status() })));

  router.post('/', handle(async (req, res) => {
    const started = await manager.create({ bytes: req.body?.bytes, name: req.body?.name, sessionId: req.sessionID });
    res.status(201).json(started);
  }));

  router.get('/:id', handle((req, res) => res.json(manager.status(req.params.id))));

  router.put('/:id/chunks', handle(async (req, res) => {
    if (req.headers['content-type'] !== 'application/octet-stream') {
      return res.status(415).json({ error: 'Restore chunks require application/octet-stream' });
    }
    const offset = req.headers['x-restore-offset'];
    if (typeof offset !== 'string' || !/^[0-9]+$/.test(offset)) return res.status(400).json({ error: 'A restore byte offset is required' });
    const length = req.headers['content-length'];
    const result = await manager.receive(req.params.id, Number(offset), req, length === undefined ? undefined : Number(length));
    // 200 while more chunks are expected; 202 once the last one is in and the restore has started.
    res.status(result.phase === 'uploading' ? 200 : 202).json(result);
  }));

  router.post('/:id/passphrase', handle(async (req, res) => {
    res.json(await manager.passphrase(req.params.id, { passphrase: req.body?.passphrase, skip: req.body?.skip }));
  }));

  router.post('/:id/cancel', handle(async (req, res) => res.json(await manager.cancel(req.params.id))));

  return router;
};
