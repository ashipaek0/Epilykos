'use strict';
/**
 * Moves saved mappings when a profile's register addresses are corrected.
 *
 * A mapping is { metric name: register }, so a corrected address would leave it pointing at nothing. Such a profile
 * lists `moved`, { old address: new address }, and the saved mappings follow it before polling starts: at every start, and after a
 * backup is restored. An old
 * address is never used again by its profile, so a mapping that has been moved, or made since, is left alone.
 *
 * @module profileMoves
 */
const { getConfig, setConfig } = require('./database');
const { logger } = require('./logger');

/** The devices with their mappings moved, and how many were. movesOf(profile id) → { old: new } or undefined. */
function moveMappings(devices, movesOf) {
  let count = 0;
  const out = devices.map(d => {
    const moves = d && d.mappings && typeof d.mappings === 'object' && movesOf(d.profile);
    if (!moves) return d;
    const byNumber = new Map(Object.entries(moves).map(([from, to]) => [Number(from), String(to)]));
    const mappings = Object.fromEntries(Object.entries(d.mappings).map(([metric, register]) => {
      const to = String(register).trim() === '' ? undefined : byNumber.get(Number(register));
      if (to !== undefined) count++;
      return [metric, to === undefined ? register : to];
    }));
    return { ...d, mappings };
  });
  return { devices: out, count };
}

function moveSavedMappings() {
  const sources = [
    ['modbus_devices', id => (require('./modbus').getProfileById(id) || {}).moved],
    ['dongle_config', id => (id && (require('./dongle').getProfileById(id) || {}).moved) || undefined],
  ];
  for (const [key, movesOf] of sources) {
    let devices;
    try { devices = JSON.parse(getConfig(key) || '[]'); } catch (_) { continue; }
    if (!Array.isArray(devices)) continue;
    const moved = moveMappings(devices, movesOf);
    if (!moved.count) continue;
    setConfig(key, JSON.stringify(moved.devices));
    logger.info(`${moved.count} saved mapping(s) in ${key} moved to their profile's corrected registers`);
  }
}

module.exports = { moveMappings, moveSavedMappings };
