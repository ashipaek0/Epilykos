/**
 * Home Assistant (Settings > Sources > Home Assistant).
 *
 * Polling reads the state of each mapped entity through Home Assistant's REST API (/api/states/<entity>) and saves
 * it as that metric's reading. This file also lists a Home Assistant's entities for the pickers, calls services for
 * toggle cards, Controls and automations, and says what each kind of entity can do.
 *
 * Every request sends the long-lived token and refuses redirects, so the token is never sent anywhere else.
 */
const { logger } = require('./logger');
const { getConfig, queueMetricValue } = require('./database');
const { assertSafeFetchUrl, trimSlashes } = require('./utils');
const metricSanity = require('./metricSanity');
const { PollResult } = require('./pollResult');

// Build a Home Assistant REST API URL from a base URL, robust to trailing
// slashes and a base that already ends in '/api' (new URL().toString() adds a
// trailing slash, which previously double-formed /api/states -> 404).
function haApiUrl(base, path) {
  let u;
  try {
    u = new URL(base);
  } catch (_) {
    // Never crash URL construction — fall back to an un-normalized concatenation.
    return trimSlashes(base) + (path ? '/' + trimSlashes(path, { leading: true, trailing: false }) : '');
  }
  // u.pathname always starts with '/' (e.g. '/', '/api', '/base'). Strip only the
  // trailing slash that new URL().toString() adds, then ensure it ends in '/api'.
  let p = trimSlashes(u.pathname);
  if (p === '') p = '/api';
  else if (!p.endsWith('/api')) p = p + '/api';
  const rest = trimSlashes(path || '', { leading: true });
  return u.origin + p + (rest ? '/' + rest : '');
}

/**
 * A Home Assistant address, parsed and checked to be http or https. Parsing it as a URL first is also what code
 * scanning recognises as making it safe to fetch.
 */
function safeHaBaseUrl(base) {
  let u;
  try { u = new URL(String(base)); } catch (_) { throw new Error('Invalid HA base URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('HA base URL scheme not allowed (must use http or https)');
  }
  return u.toString();
}

/**
 * Saves a reading. A number is first checked for an impossible jump (a daily counter leaping overnight, say: see
 * modules/metricSanity.js); a rejected one isn't saved, so the last good reading and its time stand. The check never
 * throws, and a reading it doesn't watch is saved as it came.
 */
function saveMetric(metricName, rawValue, timestamp) {
  const num = parseFloat(rawValue);
  if (!isNaN(num) && num === Number(rawValue)) {
    const verdict = metricSanity.check(metricName, num, timestamp);
    if (verdict && verdict.guarded && !verdict.accepted) return;
  }
  queueMetricValue(metricName, rawValue, timestamp);
}

/** One poll of every enabled Home Assistant: one request per mapped entity. */
async function pollHomeAssistant() {
  const result = new PollResult();
  const haDevices = JSON.parse(getConfig('ha_devices') || '[]');
  if (!haDevices.length) return result;

  metricSanity.reloadConfig();   // its limits, read once per poll

  for (const device of haDevices) {
    if (!device.enabled || !device.url || !device.token) continue;
    // The address was typed into Settings, so it is checked like any other before it is fetched: the home network is
    // fine, this machine and link-local addresses are not.
    const safeCheck = await assertSafeFetchUrl(device.url, { allowPrivate: true });
    if (!safeCheck.ok) {
      result.fail(new Error(safeCheck.error));
      logger.warn(`HA poll: skipping ${device.name}: ${safeCheck.error}`);
      continue;
    }
    let base;
    try {
      base = safeHaBaseUrl(safeCheck.url);
    } catch (err) {
      result.fail(err);
      logger.warn(`HA poll: skipping ${device.name}: ${err.message}`);
      continue;
    }
    for (const [metric, mapping] of Object.entries(device.entities || {})) {
      // A mapping is an entity id, or { entityId, actions } when actions were saved with it.
      const entityId = (mapping && typeof mapping === 'object' && !Array.isArray(mapping)) ? mapping.entityId : mapping;
      if (!entityId) continue;
      try {
        const res = await fetch(haApiUrl(base, 'states/' + entityId), {
          headers: { 'Authorization': `Bearer ${device.token}` },
          redirect: 'error', // never forward the HA token to a redirect target
          signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) throw new Error(`HA HTTP ${res.status} for ${device.name} - ${metric}`);
        const data = await res.json();
        const now = Math.floor(Date.now() / 1000);
        saveMetric(metric, data.state, now);
        result.success();
      } catch (e) {
        result.fail(e);
        logger.warn(`HA poll error for ${device.name} - ${metric}: ${e.message}`);
      }
    }
  }
  return result;
}

/**
 * The ids of a Home Assistant's entities of the kinds Epilykos can use. The route has already checked the address;
 * it is checked again here (http or https, fetched as a URL object) so this function is safe on its own.
 */
async function fetchHAEntities(url, token) {
  let u;
  try { u = new URL(String(url)); } catch (_) { throw new Error('Invalid HA URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('HA URL scheme not allowed (must use http or https)');
  let p = trimSlashes(u.pathname);   // 'http://ha:8123', '.../' and '.../api' all mean the same API
  if (p === '') p = '/api';
  else if (!p.endsWith('/api')) p = p + '/api';
  u.pathname = p + '/states';
  const response = await fetch(u, {
    headers: { 'Authorization': `Bearer ${token}` },
    redirect: 'error', // never forward the HA token to a redirect target
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw Object.assign(new Error(`HA error ${response.status} for GET ${u.toString()}`), { haStatus: response.status });
  const data = await response.json();
  return data.filter(e =>
    e.entity_id.startsWith('sensor.') ||
    e.entity_id.startsWith('binary_sensor.') ||
    e.entity_id.startsWith('switch.') ||
    e.entity_id.startsWith('light.') ||
    e.entity_id.startsWith('climate.') ||
    e.entity_id.startsWith('fan.') ||
    e.entity_id.startsWith('cover.') ||
    e.entity_id.startsWith('input_boolean.') ||
    e.entity_id.startsWith('select.') ||
    e.entity_id.startsWith('input_select.') ||
    e.entity_id.startsWith('button.') ||
    e.entity_id.startsWith('input_button.') ||
    e.entity_id.startsWith('scene.') ||
    e.entity_id.startsWith('script.') ||
    e.entity_id.startsWith('number.') ||
    e.entity_id.startsWith('input_number.')
  ).map(e => e.entity_id);
}

/**
 * Calls a Home Assistant service, such as switch.turn_on, on an entity.
 *
 * Two ways to call it:
 *   executeHAAction(device, 'switch', 'turn_on', entityId, params)
 *   executeHAAction(device, 'switch.turn_on' or { domain, service }, entityId, params)   (what the routes send)
 * The device is a saved Home Assistant, by name or by position in the list.
 */
async function executeHAAction(deviceId, domain, service, entityId, params = {}) {
  const haDevices = JSON.parse(getConfig('ha_devices') || '[]');

  // Resolve the device by name or by array index.
  let device = haDevices.find(d => d && d.name === deviceId);
  if (!device) {
    const idx = Number(deviceId);
    if (Number.isInteger(idx) && idx >= 0 && idx < haDevices.length) {
      device = haDevices[idx];
    }
  }
  if (!device || !device.enabled) return { success: false, error: 'Device not found or disabled' };
  if (!device.url || !device.token) return { success: false, error: 'Device URL or token missing' };

  // The `domain` argument may be 'switch' (the service comes next), 'switch.toggle', or { domain, service }.
  const originalService = service;
  const originalEntitySlot = entityId;
  let expanded = false;
  if (domain && typeof domain === 'object') {
    if (typeof domain.domain !== 'string' || !domain.domain ||
        typeof domain.service !== 'string' || !domain.service) {
      return { success: false, error: 'Invalid action object (domain and service are required)' };
    }
    service = domain.service;
    domain = domain.domain;
    expanded = true;
  } else if (typeof domain === 'string' && domain.includes('.')) {
    const parts = domain.split('.');
    domain = parts[0];
    service = parts.slice(1).join('.');
    expanded = true;
  }
  if (expanded && originalService !== undefined) {
    // The second form: everything after the action has moved up one place.
    entityId = originalService;
    params = (originalEntitySlot && typeof originalEntitySlot === 'object') ? originalEntitySlot : {};
  }
  if (typeof domain !== 'string' || !domain || typeof service !== 'string' || !service) {
    return { success: false, error: 'Invalid service format (domain.service)' };
  }

  try {
    const res = await fetch(haApiUrl(device.url, 'services/' + domain + '/' + service), {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${device.token}`, 'Content-Type': 'application/json' },
      redirect: 'error', // never forward the HA token to a redirect target
      body: JSON.stringify({ entity_id: entityId, ...params }),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      let errText = '';
      try { errText = await res.text(); } catch (_) { /* non-text body */ }
      let body = null;
      try { body = JSON.parse(errText); } catch (_) { body = errText || null; }
      return {
        success: false,
        error: `HA returned ${res.status}: ${errText || 'unknown error'}`,
        status: res.status,
        body
      };
    }
    let result = null;
    try { result = await res.json(); } catch (_) { /* empty 2xx body */ }
    return { success: true, result };
  } catch (e) {
    logger.error(`HA action error for ${deviceId}/${entityId}: ${e.message}`);
    return { success: false, error: e.message };
  }
}

// What each kind of entity can do, for the action pickers: the service to call, its label, the control it needs, and
// the parameter that carries the value.
const DOMAIN_ACTIONS = {
  'switch': [
    { service: 'switch.toggle', label: 'Toggle', type: 'toggle' },
    { service: 'switch.turn_on', label: 'Turn On', type: 'button' },
    { service: 'switch.turn_off', label: 'Turn Off', type: 'button' }
  ],
  'light': [
    { service: 'light.toggle', label: 'Toggle', type: 'toggle' },
    { service: 'light.turn_on', label: 'Turn On', type: 'button' },
    { service: 'light.turn_off', label: 'Turn Off', type: 'button' },
    { service: 'light.turn_on', label: 'Brightness', type: 'set_brightness', param: 'brightness_pct' }
  ],
  'climate': [
    { service: 'climate.set_temperature', label: 'Set Temperature', type: 'number', param: 'temperature' },
    { service: 'climate.set_hvac_mode', label: 'Set Mode', type: 'select', param: 'hvac_mode' },
    { service: 'climate.set_fan_mode', label: 'Set Fan Mode', type: 'select', param: 'fan_mode' },
    { service: 'climate.turn_on', label: 'Turn On', type: 'button' },
    { service: 'climate.turn_off', label: 'Turn Off', type: 'button' }
  ],
  'fan': [
    { service: 'fan.toggle', label: 'Toggle', type: 'toggle' },
    { service: 'fan.turn_on', label: 'Turn On', type: 'button' },
    { service: 'fan.turn_off', label: 'Turn Off', type: 'button' },
    { service: 'fan.set_speed', label: 'Set Speed', type: 'select', param: 'percentage' }
  ],
  'cover': [
    { service: 'cover.open_cover', label: 'Open', type: 'button' },
    { service: 'cover.close_cover', label: 'Close', type: 'button' },
    { service: 'cover.stop_cover', label: 'Stop', type: 'button' },
    { service: 'cover.toggle', label: 'Toggle', type: 'toggle' }
  ],
  'input_boolean': [{ service: 'input_boolean.toggle', label: 'Toggle', type: 'toggle' }],
  'select': [{ service: 'select.select_option', label: 'Select option', type: 'select', param: 'option' }],
  'input_select': [{ service: 'input_select.select_option', label: 'Select option', type: 'select', param: 'option' }],
  'button': [{ service: 'button.press', label: 'Press', type: 'button' }],
  'input_button': [{ service: 'input_button.press', label: 'Press', type: 'button' }],
  'scene': [{ service: 'scene.turn_on', label: 'Activate', type: 'button' }],
  'script': [{ service: 'script.turn_on', label: 'Run', type: 'button' }],
  'number': [{ service: 'number.set_value', label: 'Set value', type: 'number', param: 'value' }],
  'input_number': [{ service: 'input_number.set_value', label: 'Set value', type: 'number', param: 'value' }]
};

// The same, as plain action names (getActionsForEntity).
const SPEC_DOMAIN_ACTIONS = {
  'switch': ['toggle', 'turn_on', 'turn_off'],
  'light': ['toggle', 'turn_on', 'turn_off', 'brightness'],
  'climate': ['set_temperature', 'set_mode', 'set_fan_mode', 'turn_on', 'turn_off'],
  'fan': ['toggle', 'turn_on', 'turn_off', 'set_speed'],
  'cover': ['open_cover', 'close_cover', 'stop_cover', 'toggle'],
  'input_boolean': ['toggle'],
  'select': ['select_option'],
  'input_select': ['select_option'],
  'button': ['press'],
  'input_button': ['press'],
  'scene': ['turn_on'],
  'script': ['turn_on'],
  'number': ['set_value'],
  'input_number': ['set_value']
};

/**
 * The names of the actions an entity supports.
 * @param {string} entityId e.g. 'light.kitchen'
 * @returns {string[]} e.g. ['toggle', 'turn_on', 'turn_off', 'brightness']
 */
function getActionsForEntity(entityId) {
  const dotIndex = entityId.indexOf('.');
  if (dotIndex === -1) return [];
  const domain = entityId.substring(0, dotIndex);
  return SPEC_DOMAIN_ACTIONS[domain] || [];
}

/**
 * The actions an entity supports, with what the page needs to show them ({ service, label, type, param }).
 * @param {string} entityId e.g. 'light.kitchen'
 * @returns {object[]}
 */
function getEntityActions(entityId) {
  const dotIndex = entityId.indexOf('.');
  if (dotIndex === -1) return [];
  const domain = entityId.substring(0, dotIndex);
  return DOMAIN_ACTIONS[domain] || [];
}

// What getEntityModes found, for 5 minutes: `${url}|${entityId}` → { data, ts }.
const entityModesCache = new Map();
const ENTITY_MODES_TTL_MS = 5 * 60 * 1000;

/**
 * The choices an entity offers, from its attributes: heating and fan modes, presets, a select's options, a
 * thermostat's temperature range, and a number's range, step and unit. Kept for 5 minutes per entity.
 * @param {string} url HA base URL
 * @param {string} token HA long-lived access token
 * @param {string} entityId e.g. 'climate.living_room'
 * @returns {Promise<{hvac_modes: string[], fan_modes: string[], min_temp: number|null, max_temp: number|null}>}
 */
async function getEntityModes(url, token, entityId) {
  const empty = { hvac_modes: [], fan_modes: [], preset_modes: [], options: [], min_temp: null, max_temp: null, min: null, max: null, step: null, unit: null };
  if (!url || !token || !entityId) return empty;
  const key = `${url}|${entityId}`;
  const cached = entityModesCache.get(key);
  if (cached && Date.now() - cached.ts < ENTITY_MODES_TTL_MS) {
    return cached.data;
  }
  let data = empty;
  try {
    const res = await fetch(haApiUrl(url, 'states/' + entityId), {
      headers: { 'Authorization': `Bearer ${token}` },
      redirect: 'error', // never forward the HA token to a redirect target
      signal: AbortSignal.timeout(5000)
    });
    if (res.ok) {
      const state = await res.json();
      const attrs = state.attributes || {};
      data = {
        hvac_modes: Array.isArray(attrs.hvac_modes) ? attrs.hvac_modes : [],
        fan_modes: Array.isArray(attrs.fan_modes) ? attrs.fan_modes : [],
        preset_modes: Array.isArray(attrs.preset_modes) ? attrs.preset_modes : [],
        options: Array.isArray(attrs.options) ? attrs.options : [], // select / input_select
        min_temp: (attrs.min_temp !== undefined && attrs.min_temp !== null) ? attrs.min_temp : null,
        max_temp: (attrs.max_temp !== undefined && attrs.max_temp !== null) ? attrs.max_temp : null,
        // number / input_number: the range a slider or knob can be set to
        min: Number.isFinite(Number(attrs.min)) && attrs.min !== null ? Number(attrs.min) : null,
        max: Number.isFinite(Number(attrs.max)) && attrs.max !== null ? Number(attrs.max) : null,
        step: Number.isFinite(Number(attrs.step)) && attrs.step !== null && Number(attrs.step) > 0 ? Number(attrs.step) : null,
        unit: typeof attrs.unit_of_measurement === 'string' ? attrs.unit_of_measurement : null
      };
    }
  } catch (e) {
    logger.warn(`getEntityModes error for ${entityId}: ${e.message}`);
  }
  entityModesCache.set(key, { data, ts: Date.now() });
  return data;
}

module.exports = { pollHomeAssistant, fetchHAEntities, haApiUrl, executeHAAction, getActionsForEntity, getEntityActions, getEntityModes, saveMetric };
