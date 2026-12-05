'use strict';
/**
 * How full the data disk is. Used by Health and by every backup, snapshot and restore.
 *
 *   warning           below 20% free (at least 2 GiB)
 *   maintenance floor below 10% free (at least 1 GiB): on an Epilykos box this much is always
 *                     kept free for updates and repairs, so backups and restores may not use it
 */
const fs = require('node:fs');

const GiB = 1073741824;

function unavailable() { return { available: false, state: 'unavailable' }; }

/** The space report for a disk of `total` bytes with `available` free. */
function evaluateSpace(total, available) {
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(available)
      || available < 0 || available > total) return unavailable();
  const warning = Math.max(2 * GiB, Math.ceil(total / 5));
  const floor = Math.max(GiB, Math.ceil(total / 10));
  return {
    available: true,
    total_bytes: total,
    available_bytes: available,
    warning_bytes: warning,
    maintenance_floor_bytes: floor,
    state: available <= floor ? 'critical' : available < warning ? 'warning' : 'ok'
  };
}

/** The space report for the disk `directory` is on. */
function readSpace(directory) {
  try {
    const stat = fs.statfsSync(directory, { bigint: true });
    // "bavail" is the space an ordinary user can use: the app doesn't run as root, so the blocks
    // reserved for root don't count.
    return evaluateSpace(Number(stat.blocks * stat.bsize), Number(stat.bavail * stat.bsize));
  } catch (_) { return unavailable(); }
}

module.exports = { evaluateSpace, readSpace };
