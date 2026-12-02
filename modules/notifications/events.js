'use strict';
/**
 * modules/notifications/events.js — the project-wide notification event bus.
 *
 * Any module can raise an event with emitEvent(type, fields); event rules
 * (kind 'event') match on the type, so a new event needs no other wiring
 * than a catalog entry here (the catalog only feeds the settings UI — an
 * uncatalogued type still reaches rules that name it or a wildcard).
 *
 * Event shape: { type, title, message, severity, subject, data, timestamp }
 *   subject — what the event is about (source id, broker, ...); rules may
 *   filter on it and cooldowns are kept per rule + subject.
 */

const { EventEmitter } = require('node:events');

const bus = new EventEmitter();
bus.setMaxListeners(50);

const SEVERITIES = ['info', 'warning', 'critical'];

/** type → { label, category, severity (default), description } */
const EVENT_TYPES = {
  'grid.off': { label: 'Grid outage started', category: 'Grid', severity: 'critical', description: 'The grid status metric went OFF.' },
  'grid.on': { label: 'Grid restored', category: 'Grid', severity: 'info', description: 'The grid status metric came back ON, with the outage length.' },
  'generator.on': { label: 'Generator started', category: 'Generator', severity: 'warning', description: 'The generator began running (its status metric turned ON, or its power rose above 20 W).' },
  'generator.off': { label: 'Generator stopped', category: 'Generator', severity: 'info', description: 'The generator stopped, with how long it ran.' },
  'source.offline': { label: 'Source stopped responding', category: 'Sources', severity: 'warning', description: 'A polled source (Home Assistant, Modbus, Tuya, RS232, grid) failed 3 polls in a row.' },
  'source.online': { label: 'Source responding again', category: 'Sources', severity: 'info', description: 'A source that was offline answered a poll.' },
  'mqtt.disconnected': { label: 'MQTT broker disconnected', category: 'Sources', severity: 'warning', description: 'The connection to an MQTT broker dropped.' },
  'mqtt.connected': { label: 'MQTT broker reconnected', category: 'Sources', severity: 'info', description: 'An MQTT broker connection came back after a drop.' },
  'pvoutput.alert': { label: 'PVOutput alert received', category: 'Uploads', severity: 'warning', description: 'PVOutput sent an alert to the webhook.' },
  'forecast.unavailable': { label: 'Solar forecast unavailable', category: 'Forecast', severity: 'warning', description: 'Solcast (for example its daily quota running out) or Open-Meteo could not be reached.' },
  'backup.snapshot_overdue': { label: 'Automatic snapshot overdue', category: 'System', severity: 'warning', description: 'No recent automatic snapshot is available, or its timestamp is ahead of the system clock.' },
  'backup.snapshot_failed': { label: 'Automatic snapshot failed', category: 'System', severity: 'warning', description: 'The daily database snapshot could not be written.' },
  'backup.cloud_failed': { label: 'Remote backup failed', category: 'System', severity: 'warning', description: 'The weekly copy to your backup destination could not be sent. The previous copy is still there.' },
  'backup.cloud_overdue': { label: 'Remote backup overdue', category: 'System', severity: 'warning', description: 'No remote backup has been sent for much longer than the schedule you chose.' },
  'update.available': { label: 'Update available', category: 'System', severity: 'info', description: 'A newer Epilykos build is out: a new release, or the weekly rebuild with security updates. Sent once per build.' },
  'prepaid.low': { label: 'Prepaid meter low', category: 'Grid', severity: 'warning', description: 'The prepaid meter balance fell to a warning level you set in Settings (units left, or days left).' },
  'prepaid.out': { label: 'Prepaid meter out of units', category: 'Grid', severity: 'critical', description: 'The prepaid meter balance reached 0.' },
  'recap.ready': { label: 'Annual recap ready', category: 'System', severity: 'info', description: 'Your recap of the year just ended is ready to watch (sent once, on 1 January).' },
  'automation.ran': { label: 'Automation changed a setting', category: 'Automations', severity: 'info', description: 'An automation switched a device or changed a setting.' },
  'automation.failed': { label: 'Automation could not make a change', category: 'Automations', severity: 'warning', description: 'An automation tried to switch a device or change a setting and it did not work.' },
  'system.started': { label: 'Epilykos started', category: 'System', severity: 'info', description: 'The server started (after an update, a reboot or a crash).' },
};

/**
 * Raise an event. Never throws: a listener failure must not break the
 * module that raised it.
 */
function emitEvent(type, fields = {}) {
  const meta = EVENT_TYPES[type] || {};
  const event = {
    type,
    title: fields.title || meta.label || type,
    message: fields.message || '',
    severity: SEVERITIES.includes(fields.severity) ? fields.severity : (meta.severity || 'info'),
    subject: fields.subject != null ? String(fields.subject) : '',
    data: fields.data || {},
    timestamp: fields.timestamp || Math.floor(Date.now() / 1000),
  };
  try { bus.emit('event', event); } catch (_) { /* listeners log their own errors */ }
  return event;
}

function onEvent(fn) { bus.on('event', fn); return () => bus.off('event', fn); }

/** Catalog for the settings UI: [{ type, label, category, severity, description }]. */
function listEventTypes() {
  return Object.entries(EVENT_TYPES).map(([type, m]) => ({ type, ...m }));
}

/**
 * Does `pattern` (from a rule) match event `type`? Exact, '*' for every
 * event, or a 'prefix.*' wildcard ('source.*').
 */
function eventMatches(pattern, type) {
  if (!pattern || !type) return false;
  if (pattern === '*' || pattern === type) return true;
  if (pattern.endsWith('.*')) return type.startsWith(pattern.slice(0, -1));
  return false;
}

module.exports = { emitEvent, onEvent, listEventTypes, eventMatches, EVENT_TYPES, SEVERITIES };
