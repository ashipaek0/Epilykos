/**
 * Home Assistant, MQTT and REST helpers for the settings pages (mounted at /api). Signed-in only. Credentials travel
 * in POST bodies, never in URLs, and a password or token left as saved is looked up here (resolveStoredSecret).
 *
 *   POST /ha-device-entities       a Home Assistant's entity ids
 *   POST /ha/entities              the same, with names, units and current states, for the entity picker
 *   POST /ha/entity-actions        what one entity can do (actions and modes) and its state now
 *   GET  /entity-actions           the actions saved for an entity
 *   GET  /switchable-entities      everything a toggle card can switch
 *   POST /test-mqtt                can Epilykos reach this broker?
 *   POST /test-mqtt-topic          wait up to 5 seconds for a message on one topic
 *   POST /mqtt-discover-topics     listen to every topic for 15 seconds and list what was heard
 *   GET  /mqtt-discovery-cache     what the last discovery heard, without listening again
 *   POST /test-forecast            try the solar forecast settings
 *   POST /test-external            fetch a REST source and read one value from it
 *   POST /external/fields          fetch a REST source and list every value in it, for picking metrics
 *
 * @module routes/integrations
 */
const express = require('express');
const { logger } = require('../modules/logger');
const { getConfig, setConfig, getDb, resolveStoredSecret } = require('../modules/database');
const { isAuthenticated } = require('../modules/sessionAuth');
const { stringFields } = require('../modules/requestFields');
const { assertSafeFetchUrl, assertSafeBrokerUrl, trimSlashes, safeFetch } = require('../modules/utils');
const { testForecast } = require('../modules/solar');
const { fetchHAEntities, haApiUrl, getActionsForEntity, getEntityActions, getEntityModes } = require('../modules/ha');

const router = express.Router();

// ── Home Assistant ──────────────────────────────────────────────────

// The kinds of entity offered for picking (the same list as fetchHAEntities in modules/ha.js). Selects are included so
// the state selector cards can drive them.
const HA_CATALOG_DOMAINS = ['sensor', 'binary_sensor', 'switch', 'light', 'climate', 'fan', 'cover', 'input_boolean', 'select', 'input_select', 'button', 'input_button', 'scene', 'script'];

/**
 * Home Assistant's /api/states answer as entity-picker items: id, name, unit, device class and state. Only the kinds
 * in HA_CATALOG_DOMAINS; an entity without a friendly name is labelled with its id.
 */
function haStatesToCatalog(states) {
  const items = [];
  if (!Array.isArray(states)) return items;
  for (const e of states) {
    if (!e || typeof e.entity_id !== 'string' || e.entity_id === '') continue;
    const domain = e.entity_id.split('.')[0];
    if (!HA_CATALOG_DOMAINS.includes(domain)) continue;
    const attrs = (e.attributes && typeof e.attributes === 'object' && !Array.isArray(e.attributes)) ? e.attributes : {};
    const friendly = (typeof attrs.friendly_name === 'string' && attrs.friendly_name !== '')
      ? attrs.friendly_name : e.entity_id;
    items.push({
      id: e.entity_id,   // what gets saved
      entity_id: e.entity_id,
      domain,
      label: friendly,
      name: friendly,
      unit_of_measurement: attrs.unit_of_measurement !== undefined ? attrs.unit_of_measurement : null,
      device_class: attrs.device_class !== undefined ? attrs.device_class : null,
      state: e.state !== undefined ? e.state : null,
      attributes: attrs,
      kind: 'ha'
    });
  }
  return items;
}

/**
 * One MQTT message as a typed sample, for the discovery list: a number when the whole payload is one, true/false for
 * 'true'/'false' (any case), otherwise text (JSON payloads included). The caller has cut the payload to 200 characters.
 */
function mqttSampleOf(rawText, retained) {
  const s = String(rawText).trim();
  const retainedFlag = !!retained;
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return { value: n, type: 'number', raw: String(rawText), retained: retainedFlag };
  }
  const lower = s.toLowerCase();
  if (lower === 'true' || lower === 'false') return { value: lower === 'true', type: 'boolean', raw: String(rawText), retained: retainedFlag };
  return { value: String(rawText), type: 'string', raw: String(rawText), retained: retainedFlag };
}

/** Why a Home Assistant request failed, in plain words for the settings page, with the status to answer. */
function haErrorResponse(err, url) {
  const status = err && err.haStatus;
  if (status === 401 || status === 403) {
    return { code: 502, error: 'Home Assistant rejected the access token. Create a new long-lived token and paste it in.' };
  }
  if (status === 404) return { code: 502, error: `Home Assistant's API wasn't found at ${url}. Check the address (it usually ends in :8123).` };
  if (status) return { code: 502, error: `Home Assistant answered with error ${status}.` };
  const cause = (err && err.cause && err.cause.code) || (err && err.name);
  if (cause === 'TimeoutError' || cause === 'UND_ERR_CONNECT_TIMEOUT') {
    return { code: 504, error: `Home Assistant at ${url} didn't answer within 5 seconds.` };
  }
  if (cause === 'ECONNREFUSED') return { code: 502, error: `Nothing is listening at ${url}. Check the address and port.` };
  if (cause === 'ENOTFOUND' || cause === 'EAI_AGAIN') return { code: 502, error: `Couldn't find ${url}. Check the address.` };
  const tlsTrouble = /SSL|TLS|certificate/i.test(String(err && err.cause && err.cause.message));
  if (cause === 'ECONNRESET' || cause === 'EPROTO' || tlsTrouble) {
    return { code: 502, error: `The connection to ${url} failed. If it starts with https, try http (or the reverse).` };
  }
  return { code: 500, error: 'Internal server error' };
}

// The URL may be on the home network (allowPrivate), but never this machine or link-local addresses.
router.use('/ha-device-entities', isAuthenticated);
router.post('/ha-device-entities', async (req, res) => {
  const body = stringFields(req.body);
  const { url } = body;
  const token = resolveStoredSecret(body.token, ['ha_devices', 'ha_token']);
  if (!url || !token) return res.status(400).json({ error: 'HA URL and token required' });
  const { ok, error, url: safeUrl } = await assertSafeFetchUrl(url, { allowPrivate: true });
  if (!ok) return res.status(400).json({ error });
  try {
    res.json(await fetchHAEntities(safeUrl, token));
  } catch (err) {
    logger.error('Error fetching HA entities:', err);
    const { code, error: msg } = haErrorResponse(err, url);
    res.status(code).json({ error: msg });
  }
});

// The entity picker's list: one /api/states request, with the same address check as above. Nothing is saved.
router.use('/ha/entities', isAuthenticated);
router.post('/ha/entities', async (req, res) => {
  const body = stringFields(req.body);
  const { url } = body;
  const token = resolveStoredSecret(body.token, ['ha_devices', 'ha_token']);
  if (!url || !token) return res.status(400).json({ error: 'HA URL and token required' });
  const { ok, error, url: safeUrl } = await assertSafeFetchUrl(url, { allowPrivate: true });
  if (!ok) return res.status(400).json({ error });
  try {
    // Rebuild the address as a URL object, http or https only, and fetch that (the same as fetchHAEntities).
    let u;
    try { u = new URL(String(safeUrl)); } catch (_) { return res.status(400).json({ error: 'Invalid HA URL' }); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return res.status(400).json({ error: 'HA URL scheme not allowed (must use http or https)' });
    }
    // 'http://ha:8123', '.../' and '.../api' all mean the same API.
    let p = trimSlashes(u.pathname);
    if (p === '') p = '/api';
    else if (!p.endsWith('/api')) p = p + '/api';
    u.pathname = p + '/states';
    const response = await fetch(u, {
      headers: { 'Authorization': `Bearer ${token}` },
      redirect: 'error', // never forward the HA token to a redirect target
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw Object.assign(new Error(`HA error ${response.status} for GET ${u.toString()}`), { haStatus: response.status });
    const states = await response.json();
    res.json(haStatesToCatalog(states));
  } catch (err) {
    logger.error('Error fetching HA entity catalog:', err);
    const { code, error: msg } = haErrorResponse(err, url);
    res.status(code).json({ error: msg });
  }
});

/**
 * An entity's last saved state, found through the metric it is mapped to in a saved Home Assistant. Used when no
 * Home Assistant is named, so nothing is fetched.
 */
function findLatestStateForEntity(entityId) {
  try {
    const haDevices = JSON.parse(getConfig('ha_devices') || '[]');
    for (const device of haDevices) {
      for (const [metric, mapping] of Object.entries(device.entities || {})) {
        // A mapping is an entity id, or { entityId, actions } when actions were saved with it.
        const eid = (mapping && typeof mapping === 'object' && !Array.isArray(mapping)) ? mapping.entityId : mapping;
        if (eid === entityId) {
          const row = getDb().prepare('SELECT value, value_text, value_type FROM latest_metrics WHERE metric = ?').get(metric);
          if (row) {
            return { entity_id: entityId, state: row.value_text != null ? row.value_text : row.value };
          }
        }
      }
    }
  } catch (err) {
    logger.warn('findLatestStateForEntity error:', err.message);
  }
  return null;
}

router.get('/switchable-entities', isAuthenticated, (req, res) => {
  try {
    res.json(require('../modules/switchables').switchableEntities());
  } catch (err) {
    logger.error('Error listing switchable entities:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.use('/entity-actions', isAuthenticated);
router.get('/entity-actions', (req, res) => {
  const { entity } = req.query;
  if (!entity || typeof entity !== 'string' || entity.length > 128) {
    return res.status(400).json({ error: 'Valid entity ID required' });
  }
  res.json({ actions: getEntityActions(entity) });
});

// What one entity can do (its actions, and the modes or options it offers) and its state now.
router.use('/ha/entity-actions', isAuthenticated);
router.post('/ha/entity-actions', async (req, res) => {
  const { device: deviceRef, entityId } = req.body || {};
  if (!entityId || typeof entityId !== 'string') {
    return res.status(400).json({ error: 'Valid entity ID required' });
  }
  const trimmed = entityId.trim();
  if (trimmed.length > 128 || !/^[a-z0-9_]+\.[a-z0-9_]+$/i.test(trimmed)) {
    return res.status(400).json({ error: 'Valid entity ID required (domain.entity)' });
  }
  // The Home Assistant is one of the saved ones, by name or position: an address or token from the request is never
  // used, so this can't be pointed at another server. No Home Assistant named: the saved state is answered instead.
  const haDevices = JSON.parse(getConfig('ha_devices') || '[]');
  let device = null;
  if (typeof deviceRef === 'string' && deviceRef !== '') {
    device = haDevices.find(d => d && d.name === deviceRef);
    if (!device && /^\d+$/.test(deviceRef)) {
      device = haDevices[Number(deviceRef)];
    }
  }
  if (device && !device.enabled) device = null;
  if (typeof deviceRef === 'string' && deviceRef !== '' && !device) {
    return res.status(404).json({ error: 'HA device not found' });
  }
  const url = device?.url;
  const token = device?.token;
  if (device && (!url || !token)) {
    return res.status(400).json({ error: 'Configured HA device is missing url/token' });
  }
  try {
    const actions = getActionsForEntity(trimmed);
    let modes = { hvac_modes: [], fan_modes: [], preset_modes: [], options: [], min_temp: null, max_temp: null };
    let currentState = null;
    if (url && token) {
      const [modeData, stateRes] = await Promise.all([
        getEntityModes(url, token, trimmed),
        fetch(haApiUrl(url, 'states/' + trimmed), {
          headers: { 'Authorization': `Bearer ${token}` },
          redirect: 'error', // never forward the HA token to a redirect target
          signal: AbortSignal.timeout(5000)
        }).catch(() => null)
      ]);
      modes = modeData;
      if (stateRes && stateRes.ok) {
        const st = await stateRes.json().catch(() => null);
        if (st && st.entity_id) {
          currentState = { entity_id: st.entity_id, state: st.state, attributes: st.attributes || {} };
        }
      }
    } else {
      currentState = findLatestStateForEntity(trimmed);
    }
    res.json({ actions, modes, currentState });
  } catch (err) {
    logger.error('Error in /api/ha/entity-actions:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── MQTT ────────────────────────────────────────────────────────────
// Each test connects, answers once, and disconnects. `responded` guards the answer: the client can still report an
// error after the test has answered, and a second answer would throw and stop the server.

/** The broker to test: the one typed in (before saving), else the first enabled saved one. */
function brokerToTest(body) {
  if (body.broker) return body.broker;
  const devices = JSON.parse(getConfig('mqtt_devices') || '[]');
  return devices.find(d => d.enabled)?.broker;
}

/** The sign-in for a broker test. A password left as saved is looked up. */
function mqttOptions(body) {
  const username = body.username || null;
  const password = resolveStoredSecret(body.password, ['mqtt_devices', 'mqtt_password']) || null;
  const options = {};
  if (username) options.username = username;
  if (password) options.password = password;
  return options;
}

router.use('/test-mqtt', isAuthenticated);
router.post('/test-mqtt', async (req, res) => {
  const body = stringFields(req.body);
  const broker = brokerToTest(body);
  const options = mqttOptions(body);
  if (!broker) return res.status(400).json({ error: 'No MQTT broker configured. Enter a broker URL first.' });
  const safe = assertSafeBrokerUrl(broker);
  if (!safe.ok) return res.status(400).json({ error: safe.error });
  const testClient = require('mqtt').connect(safe.url, options);
  let responded = false;
  const timeout = setTimeout(() => {
    if (!responded) {
      responded = true;
      testClient.end();
      res.status(500).json({ error: 'Connection timeout' });
    }
  }, 5000);
  testClient.on('connect', () => {
    clearTimeout(timeout);
    testClient.end();
    if (!responded) {
      responded = true;
      res.json({ success: true, message: 'Connected to MQTT broker' });
    }
  });
  testClient.on('error', (err) => {
    clearTimeout(timeout);
    testClient.end();
    if (!responded) {
      responded = true;
      logger.error('MQTT test connection error:', err.message);
      res.status(500).json({ error: 'Internal server error' });
    }
  });
});

router.use('/test-mqtt-topic', isAuthenticated);
router.post('/test-mqtt-topic', async (req, res) => {
  const body = stringFields(req.body);
  const topic = body.topic;
  if (!topic) return res.status(400).json({ error: 'Topic required' });
  const broker = brokerToTest(body);
  const options = mqttOptions(body);
  if (!broker) return res.status(400).json({ error: 'No MQTT broker configured' });
  const safe = assertSafeBrokerUrl(broker);
  if (!safe.ok) return res.status(400).json({ error: safe.error });
  const testClient = require('mqtt').connect(safe.url, options);
  let responded = false;
  const timeout = setTimeout(() => {
    if (!responded) {
      responded = true;
      testClient.end();
      res.status(500).json({ error: 'No message received within 5 seconds' });
    }
  }, 5000);
  testClient.on('connect', () => testClient.subscribe(topic));
  testClient.on('message', (recTopic, message) => {
    if (recTopic === topic) {
      clearTimeout(timeout);
      testClient.end();
      if (!responded) {
        responded = true;
        // A number when the message is one; otherwise the text as it came.
        const val = parseFloat(message.toString());
        if (!isNaN(val)) res.json({ success: true, value: val });
        else res.json({ success: true, value: null, raw: message.toString() });
      }
    }
  });
  testClient.on('error', (err) => {
    clearTimeout(timeout);
    testClient.end();
    if (!responded) {
      responded = true;
      logger.error('MQTT topic test error:', err.message);
      res.status(500).json({ error: 'Internal server error' });
    }
  });
});

// Discovery listens to every topic ('#') for 15 seconds, keeping the last message heard on each (cut to 200
// characters) as a typed sample. What it heard is also saved, so the settings page can show it again later without
// listening again.
router.use('/mqtt-discover-topics', isAuthenticated);
router.post('/mqtt-discover-topics', async (req, res) => {
  const body = stringFields(req.body);
  const broker = body.broker;
  const options = mqttOptions(body);
  if (!broker) return res.status(400).json({ error: 'Broker URL required' });
  const safe = assertSafeBrokerUrl(broker);
  if (!safe.ok) return res.status(400).json({ error: safe.error });
  const client = require('mqtt').connect(safe.url, options);
  let responded = false;
  const topics = new Set();
  const lastMessageByTopic = new Map();
  const PAYLOAD_CAP = 200;
  const MAX_ENTRIES = 2000;
  const timeout = setTimeout(() => {
    client.end();
    if (!responded) {
      responded = true;
      const sorted = [...topics].sort();
      const entries = [...lastMessageByTopic.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, MAX_ENTRIES)
        .map(([topic, sample]) => ({ topic, sample }));
      persistMqttDiscoveryCache(safe.url, entries);
      res.json({ success: true, topics: sorted, count: sorted.length, entries });
    }
  }, 15000);
  client.on('connect', () => {
    client.subscribe('#', (err) => {
      if (err) {
        clearTimeout(timeout);
        client.end();
        if (!responded) {
          responded = true;
          logger.error('MQTT subscribe error:', err.message);
          res.status(500).json({ error: 'Internal server error' });
        }
      }
    });
  });
  client.on('message', (topic, message) => {
    if (typeof topic !== 'string') return;
    topics.add(topic);
    let text = '';
    try { text = message.toString('utf8'); } catch (_) { text = ''; }
    lastMessageByTopic.set(topic, mqttSampleOf(text.slice(0, PAYLOAD_CAP), !!(message && message.retain)));
  });
  client.on('error', (err) => {
    clearTimeout(timeout);
    client.end();
    if (!responded) {
      responded = true;
      logger.error('MQTT discover error:', err.message);
      res.status(500).json({ error: 'Internal server error' });
    }
  });
});

// What the last discovery on this broker heard, without listening again. Saved under the broker's address in the
// form assertSafeBrokerUrl gives it, so the same broker always finds its entry.
router.use('/mqtt-discovery-cache', isAuthenticated);
router.get('/mqtt-discovery-cache', (req, res) => {
  const broker = req.query.broker;
  if (!broker) return res.status(400).json({ error: 'Broker URL required' });
  const safe = assertSafeBrokerUrl(broker);
  if (!safe.ok) return res.status(400).json({ error: safe.error });
  try {
    const cache = JSON.parse(getConfig('mqtt_discovery_cache') || '{}');
    const hit = cache && typeof cache === 'object' ? cache[safe.url] : null;
    res.json({
      success: true,
      broker: safe.url,
      ts: hit ? hit.ts : null,
      entries: hit && Array.isArray(hit.entries) ? hit.entries : []
    });
  } catch (err) {
    logger.error('Error reading mqtt_discovery_cache:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Saves what one discovery heard, under its broker's address in mqtt_discovery_cache. A later discovery on the same
 * broker replaces only that broker's entry. The saved MQTT sources (mqtt_devices) are never touched.
 */
function persistMqttDiscoveryCache(brokerUrlKey, entries) {
  try {
    const cache = JSON.parse(getConfig('mqtt_discovery_cache') || '{}');
    cache[brokerUrlKey] = { ts: Date.now(), broker: brokerUrlKey, entries };
    setConfig('mqtt_discovery_cache', JSON.stringify(cache));
  } catch (err) {
    logger.error('Error persisting mqtt_discovery_cache:', err.message);
  }
}

// ── REST sources and the forecast ───────────────────────────────────

// How much of a REST answer is listed: 6 levels deep, 500 values, the first 100 items of a list.
const REST_FLATTEN_DEFAULT_CAPS = Object.freeze({ maxDepth: 6, maxLeaves: 500, maxArrayItems: 100 });

/**
 * Every number, text and true/false in a JSON document, in document order, as { path, value, type, sample }: the
 * path is dotted ('data.inverter.0.power'), the sample is the value as text (200 characters at most). Empty lists and
 * objects, and nulls, are left out. `truncated` says a limit in `caps` was reached and something was left out.
 */
function flattenJsonLeaves(doc, caps) {
  const maxDepth = caps && caps.maxDepth !== undefined ? caps.maxDepth : REST_FLATTEN_DEFAULT_CAPS.maxDepth;
  const maxLeaves = caps && caps.maxLeaves !== undefined ? caps.maxLeaves : REST_FLATTEN_DEFAULT_CAPS.maxLeaves;
  const maxArrayItems = caps && caps.maxArrayItems !== undefined ? caps.maxArrayItems : REST_FLATTEN_DEFAULT_CAPS.maxArrayItems;
  const leaves = [];
  let truncated = false;

  const kindOf = (v) => {
    if (v === null) return 'null';
    return Array.isArray(v) ? 'array' : typeof v;
  };
  const sampleOf = (value) => {
    const s = typeof value === 'string' ? value : String(value);
    return s.length > 200 ? s.slice(0, 200) : s;
  };

  function visit(value, segments) {
    if (leaves.length >= maxLeaves) { truncated = true; return; }
    const kind = kindOf(value);
    if (kind === 'number' || kind === 'string' || kind === 'boolean') {
      // A value is listed when its path is within the depth limit.
      if (segments.length <= maxDepth) {
        leaves.push({ path: segments.join('.'), value, type: kind, sample: sampleOf(value) });
      }
      return;
    }
    if (kind === 'null') return;
    if (kind !== 'array' && kind !== 'object') return;   // not JSON (a function, undefined...): skipped
    const isEmpty = kind === 'array' ? value.length === 0 : Object.keys(value).length === 0;
    if (isEmpty) return;
    if (segments.length >= maxDepth) { truncated = true; return; }   // something is there, but too deep to list
    if (kind === 'array') {
      if (value.length > maxArrayItems) truncated = true;
      const n = Math.min(value.length, maxArrayItems);
      for (let i = 0; i < n; i++) visit(value[i], segments.concat(String(i)));
    } else if (kind === 'object') {
      for (const key of Object.keys(value)) visit(value[key], segments.concat(key));
    }
  }

  visit(doc, []);
  return { leaves, truncated };
}

router.use('/test-forecast', isAuthenticated);
router.post('/test-forecast', async (req, res) => {
  const body = stringFields(req.body);
  if (body.api_key) body.api_key = resolveStoredSecret(body.api_key, ['solcast_api_key']);
  try {
    res.json(await testForecast(body));
  } catch (err) {
    logger.error('Error in test-forecast:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.use('/test-external', isAuthenticated);
router.post('/test-external', async (req, res) => {
  const { url, jsonPath } = req.body;
  if (!url) return res.status(400).json({ error: 'URL required' });
  const { ok, error, url: safeUrl } = await assertSafeFetchUrl(url, { allowPrivate: true });
  if (!ok) return res.status(400).json({ error });
  try {
    // safeFetch checks the address of every redirect too.
    const response = await safeFetch(safeUrl, { signal: AbortSignal.timeout(5000) }, { allowPrivate: true });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    // jsonPath is dotted ('data.power'); without one the whole answer is the value.
    let value = null;
    if (jsonPath) {
      const parts = jsonPath.split('.');
      let cur = data;
      for (const part of parts) cur = cur?.[part];
      value = cur;
    } else {
      value = data;
    }
    const num = parseFloat(value);
    res.json({ success: true, value: isNaN(num) ? value : num });
  } catch (err) {
    logger.error('Error testing external source:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Every value in a REST source's answer, for picking metrics (same address check and errors as /test-external).
// Nothing is saved.
router.use('/external/fields', isAuthenticated);
router.post('/external/fields', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'URL required' });
  const { ok, error, url: safeUrl } = await assertSafeFetchUrl(url, { allowPrivate: true });
  if (!ok) return res.status(400).json({ error });
  try {
    const response = await safeFetch(safeUrl, { signal: AbortSignal.timeout(5000) }, { allowPrivate: true });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const { leaves, truncated } = flattenJsonLeaves(data, REST_FLATTEN_DEFAULT_CAPS);
    res.json({ leaves, truncated, leafCount: leaves.length });
  } catch (err) {
    logger.error('Error fetching external fields:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
module.exports.haStatesToCatalog = haStatesToCatalog;
module.exports.mqttSampleOf = mqttSampleOf;
module.exports.haErrorResponse = haErrorResponse;
module.exports.flattenJsonLeaves = flattenJsonLeaves;
module.exports.REST_FLATTEN_DEFAULT_CAPS = REST_FLATTEN_DEFAULT_CAPS;
