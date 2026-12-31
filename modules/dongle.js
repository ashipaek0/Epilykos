/**
 * Inverter dongles (Settings > Sources > Dongles): the Wi-Fi and Bluetooth sticks that plug into an inverter.
 *
 * Each enabled dongle is polled on its own interval, through the transport its profile names (modules/dongle/):
 *
 *   solarman-v5, modbus-tcp   Modbus registers over the network
 *   luxpower-tcp              LuxPower's own frames, over the network or the dongle's Bluetooth (ble-luxpower);
 *                             the dongle also pushes frames on its own, which are decoded as they arrive
 *   felicity-tcp              Felicity's JSON over the network
 *   ble-modbus                Modbus over Bluetooth
 *   ble-gatt                  values read straight from Bluetooth characteristics (Phocos Any-Grid)
 *   growatt                   the dongle connects to us: an inbound server, push-based
 *
 * Readings are saved like every other source's. Bluetooth units share one adapter, so they start polling 5 s apart,
 * and one that doesn't answer is polled less often. This file also changes settings: LuxPower registers and named
 * controls, and Phocos settings, each only when changes are switched on (modules/deviceControls.js).
 *
 * @module dongle
 */
const fs = require('fs');
const path = require('path');
const { getConfig, setConfig, queueMetricValue } = require('./database');
const { logger } = require('./logger');
const { decodeInverterClock } = require('./luxpowerClock');
const { createBackoff } = require('./pollBackoff');
const { decodeValue, widthOf } = require('./modbusDecode');
const { SolarmanV5Transport } = require('./dongle/solarmanV5');
const { serialized } = require('./dongle/luxpowerSettings');
const { GrowattServer } = require('./dongle/growatt');
const { ModbusTcpTransport } = require('./dongle/modbusTcp');
const { FelicityTcpTransport } = require('./dongle/felicityTcp');
const { modelFromWord, currentDivisor } = require('./dongle/luxpowerModel');
const { LuxpowerTcpTransport } = require('./dongle/luxpowerTcp');
const { BleModbusTransport } = require('./dongle/bleModbus');
const { BleGattTransport } = require('./dongle/bleGatt');
const { BleLuxpowerTransport } = require('./dongle/bleLuxpower');

let pollIntervals = [];            // every timer started, so stopping clears them all
let growattServer = null;
let luxpowerPollers = [];
const profileCache = new Map();
const phocosInstances = new Map();  // Phocos name → { instance, profile, transport }, kept for its settings

/**
 * One poll per device at a time. A poll that runs past its interval (a slow
 * Bluetooth connect, a timeout) makes the next tick a no-op instead of
 * queueing behind it: with several units on one Bluetooth adapter, queued
 * polls otherwise pile up and the readings fall further and further behind.
 */
function singleFlight(inst, poll) {
  let running = null;
  return () => {
    if (running) {
      inst._skippedPolls = (inst._skippedPolls || 0) + 1;
      // Warn on the 1st, 11th, 21st... skip, not every one.
      if (inst._skippedPolls % 10 === 1) {
        logger.warn(`[dongle] ${inst.name}: poll still running, skipping (${inst._skippedPolls} so far); a longer interval may suit this device`);
      }
      return running;
    }
    running = Promise.resolve()
      .then(poll)
      .catch(err => logger.warn(`[dongle] ${inst.name}: poll failed — ${err.message}`))
      .finally(() => { running = null; });
    return running;
  };
}

/**
 * Bluetooth units share one adapter and one helper that runs a request at a
 * time, so a unit that is off or out of range would spend every cycle on
 * connect attempts and starve the ones that work: it is polled less often
 * until it answers (see pollBackoff.js). The poll functions catch their own
 * errors and count them in consecutiveFails, which is what this reads.
 * TCP dongles have their own connections and keep polling every tick.
 */
const bleBackoff = createBackoff('[dongle]');
function withBleBackoff(inst, poll) {
  return async () => {
    if (bleBackoff.skip(inst.name)) return;
    try {
      await poll();
    } catch (err) {
      inst.consecutiveFails = (inst.consecutiveFails || 0) + 1;
      throw err;
    } finally {
      bleBackoff.record(inst.name, !inst.consecutiveFails);
    }
  };
}

// Bluetooth units start polling this far apart, so two inverters on one
// adapter don't both connect the moment polling starts.
const BLE_STAGGER_MS = 5000;

/** Poll now and every intervalMs, after delayMs; stopDonglePolling clears both timers. */
function startPolls(poll, intervalMs, delayMs = 0) {
  const begin = () => {
    pollIntervals.push(setInterval(poll, intervalMs));
    poll();
  };
  if (delayMs > 0) pollIntervals.push(setTimeout(begin, delayMs));
  else begin();
}

/** Starts polling every enabled dongle (stopping any polling already running). */
function startDonglePolling() {
  stopDonglePolling();

  const raw = getConfig('dongle_config');
  if (!raw || raw === '[]') return;

  let config;
  try { config = JSON.parse(raw); } catch (e) { logger.error('[dongle] invalid config JSON'); return; }
  // A saved config from before the check (or edited by hand) can still have
  // two inverters writing the same metrics: say so every time polling starts.
  const clash = require('./sourceChecks').dongleNameClash(config);
  if (clash) logger.warn(`[dongle] ${clash}`);

  const growattInstances = [];
  let bleUnits = 0;

  for (const inst of config) {
    if (!inst.enabled) continue;

    if (inst.transport === 'growatt') {
      growattInstances.push(inst);
      continue;
    }

    const profile = loadProfile(inst.profile);
    if (!profile) { logger.warn(`[dongle] profile ${inst.profile} not found for ${inst.name}`); continue; }

    if (profile.protocol === 'ble-gatt') {
      // Read-only Bluetooth device publishing values in GATT characteristics.
      let transport;
      try {
        transport = new BleGattTransport(inst, profile);
      } catch (err) {
        logger.warn(`[dongle] ${inst.name}: instance skipped — ${err.message}`);
        continue;
      }
      // A device whose settings can be changed keeps its transport, so settings and polls take turns on it.
      if (profile.capabilities && profile.capabilities.write === true) {
        phocosInstances.set(inst.name, { instance: inst, profile, transport });
      }
      const intervalMs = (inst.poll_interval || profile.default_poll_interval || 15) * 1000;
      const poll = singleFlight(inst, withBleBackoff(inst, () => pollJsonInstance(inst, transport, profile)));
      startPolls(poll, intervalMs, bleUnits++ * BLE_STAGGER_MS);
      continue;
    }

    if (profile.protocol === 'felicity-tcp') {
      const transport = new FelicityTcpTransport(inst);
      const intervalMs = (inst.poll_interval || 30) * 1000;
      const poll = singleFlight(inst, () => pollJsonInstance(inst, transport, profile));
      pollIntervals.push(setInterval(poll, intervalMs));
      poll();
      continue;
    }

    if (profile.protocol === 'luxpower-tcp') {
      // The current LuxPower profile reads only what is mapped. A device set up with the first profile, which read
      // its 13 registers without mappings, gets those mappings once so it keeps reading (see the helper).
      if (inst.profile === 'luxpower-geta') {
        migrateLuxpowerExplicitMappings(inst, profile);
      }
      // LuxPower's own frames on port 8000 (or over its Bluetooth). It needs the dongle's serial (in the frame's
      // header) and the inverter's (inside it); older settings kept one serial_number, used for both.
      let transport = null;
      try {
        transport = createLuxpowerTransport(inst, profile, parsed => handleLuxpowerFrame(inst, profile, parsed));
        // Every 5 s over the network unless the device sets its own interval. Over Bluetooth a full cycle takes
        // several seconds, so 15 s.
        const intervalMs = (inst.poll_interval || (inst.transport === 'ble-luxpower' ? 15 : 5)) * 1000;
        // pollLuxpowerInstance has its own one-at-a-time guard (_luxPollBusy).
        const read = () => pollLuxpowerInstance(inst, transport, profile);
        const run = inst.transport === 'ble-luxpower' ? withBleBackoff(inst, read) : read;
        const poll = () => run().catch(err => logger.warn(`[dongle] ${inst.name}: poll failed — ${err.message}`));
        const id = setInterval(poll, intervalMs);
        luxpowerPollers.push({ instance: inst, transport, intervalId: id });
        transport.start();
        poll();
      } catch (err) {
        if (transport) { try { transport.stop(); } catch (_) {} }
        logger.warn(`[dongle] ${inst.name}: luxpower instance skipped — ${err.message}`);
        continue;
      }
      continue;
    }

    profile.poll_ranges = buildPollRanges(profile.metrics, profile.max_read_words);

    let Transport = ModbusTcpTransport;
    if (inst.transport === 'solarman-v5') Transport = SolarmanV5Transport;
    if (inst.transport === 'ble-modbus') Transport = BleModbusTransport;
    let transport;
    try {
      transport = new Transport(inst);
    } catch (err) {
      logger.warn(`[dongle] ${inst.name}: instance skipped — ${err.message}`);
      continue;
    }

    const intervalMs = (inst.poll_interval || 30) * 1000;
    const read = () => pollInstance(inst, transport, profile);
    const poll = singleFlight(inst, inst.transport === 'ble-modbus' ? withBleBackoff(inst, read) : read);
    startPolls(poll, intervalMs, inst.transport === 'ble-modbus' ? bleUnits++ * BLE_STAGGER_MS : 0);
  }

  if (growattInstances.length > 0) {
    growattServer = new GrowattServer(growattInstances, writeMetrics);
    growattServer.start();
  }
}

function stopDonglePolling() {
  pollIntervals.forEach(clearInterval);
  pollIntervals = [];
  phocosInstances.clear();
  bleBackoff.reset();   // saving settings retries every unit straight away
  for (const entry of luxpowerPollers) {
    clearInterval(entry.intervalId);
    if (entry.transport) entry.transport.stop();
  }
  luxpowerPollers = [];
  if (growattServer) { growattServer.stop(); growattServer = null; }
}

function restartDonglePolling() { startDonglePolling(); }

/**
 * The key a profile metric is mapped by: its namespaced register ('holding:0x000C'), plus `key_suffix` for a metric that is
 * worked out from registers another metric already uses (the inverter clock and its skew share registers 12 to 14), so each
 * has its own entity.
 */
function luxMetricKey(m) {
  return (m.register_type ? `${m.register_type}:${m.register}` : m.register) + (m.key_suffix || '');
}

function writeMetrics(metrics, units) {
  const now = Math.floor(Date.now() / 1000);
  for (const [name, rawValue] of Object.entries(metrics)) {
    queueMetricValue(name, rawValue, now, (units && units[name]) || null);
  }
}

function loadProfile(profileId) {
  if (profileCache.has(profileId)) {
    return profileCache.get(profileId);
  }
  const profilePath = path.join(__dirname, '..', 'profiles', 'dongles', `${profileId}.json`);
  try {
    const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    profileCache.set(profileId, profile);
    return profile;
  } catch (e) {
    logger.error(`[dongle] Failed to load profile ${profileId}: ${e.message}`);
    return null;
  }
}

/** Reads covering every metric; gaps of up to 4 registers are read too, and no read is longer than maxWords. */
function buildPollRanges(metrics, maxWords = Infinity) {
  const addresses = metrics
    .map(m => ({ addr: parseInt(m.register, 16), count: m.count || 1 }))
    .sort((a, b) => a.addr - b.addr);

  const ranges = [];
  for (const item of addresses) {
    const last = ranges[ranges.length - 1];
    if (last && item.addr <= last.start + last.count + 4 && item.addr + item.count - last.start <= maxWords) {
      const newEnd = Math.max(last.start + last.count, item.addr + item.count);
      last.count = newEnd - last.start;
    } else {
      ranges.push({ start: item.addr, count: item.count });
    }
  }
  return ranges;
}

/**
 * The 13 input registers (0x0000-0x000F) the first LuxPower profile read, before it grew and started reading only
 * what is mapped. Used to give a device set up back then its mappings.
 */
const LUXPOWER_PHASE1_METRIC_NAMES = [
  'operational_state', 'pv1_voltage', 'pv2_voltage', 'pv3_voltage',
  'battery_voltage', 'battery_soc', 'pv1_power', 'pv2_power',
  'pv3_or_total_power', 'battery_charge_power', 'battery_discharge_power',
  'grid_voltage', 'grid_frequency'
];

/** True when the instance carries at least one explicit mapping entry. */
function hasMappings(instance) {
  return !!(instance.mappings && typeof instance.mappings === 'object' && Object.keys(instance.mappings).length > 0);
}

/**
 * Gives a LuxPower device set up with the first profile its mappings, once.
 *
 * The first profile read its 13 registers without mappings, saving each as prefix + name. The current profile reads
 * only what is mapped, so no mappings means "read nothing". Giving every device without mappings the 13 would be
 * wrong: a new device, or one whose user removed every mapping on purpose, would get them back at every start.
 * So it happens only when all of these hold:
 *   - the device has no mappings;
 *   - it was never saved from the current settings page (which marks each device it saves, _luxpowerPhase2);
 *   - it was never given them before (_luxpowerMigrated);
 *   - all 13 of the first profile's metrics exist under its prefix: the proof it really ran with the first profile.
 * The mappings and the _luxpowerMigrated mark are then saved into the device's settings (added to them, nothing else
 * changed), so it never happens again, even if the mappings are later removed.
 */
function migrateLuxpowerExplicitMappings(instance, profile) {
  if (profile.mapping !== 'explicit') return false;
  if (hasMappings(instance)) return false;
  if (instance._luxpowerMigrated === true) return false;   // given them once already
  if (instance._luxpowerPhase2 === true) return false;     // saved from the current settings page: the user's choice

  // Every one of the 13 must exist; anything less can't prove the device ran with the first profile.
  const prefix = instance.prefix || '';
  let universe;
  try {
    const { getAllMetrics } = require('./metricsManager');
    universe = new Set((getAllMetrics() || []).map(m => m && m.name).filter(Boolean));
  } catch (e) {
    logger.warn(`[dongle] luxpower ${instance.name}: legacy migration check skipped — metric universe unavailable (${e.message})`);
    return false;
  }
  const byName = new Map(profile.metrics.map(m => [m.name, m]));
  const mappings = {};
  for (const name of LUXPOWER_PHASE1_METRIC_NAMES) {
    const m = byName.get(name);
    if (!m) continue;   // no longer in the profile
    if (!universe.has(prefix + name)) return false;   // not proven: leave it alone
    const key = luxMetricKey(m);
    mappings[prefix + name] = key;
  }
  if (Object.keys(mappings).length === 0) return false;
  instance.mappings = mappings;
  instance._luxpowerMigrated = true;
  try {
    const raw = getConfig('dongle_config');
    if (raw && raw !== '[]') {
      const devices = JSON.parse(raw);
      const hit = devices.find(d => d && d.name === instance.name);
      if (hit && !hasMappings(hit)) {
        // Merge (never replace the whole entry): keep any existing flags/fields.
        hit.mappings = mappings;
        hit._luxpowerMigrated = true;
        setConfig('dongle_config', JSON.stringify(devices));
      }
    }
  } catch (e) {
    logger.warn(`[dongle] ${instance.name}: could not persist migrated mappings — ${e.message}`);
  }
  logger.info(`[dongle] luxpower ${instance.name}: gave the device set up with the first profile its ${Object.keys(mappings).length} mappings (input:0xNNNN)`);
  return true;
}

async function pollInstance(instance, transport, profile) {
  try {
    const registerData = {};
    const start = Date.now();
    let reads = 0;   // for the debug line below (once undefined, which failed every poll that had worked)

    for (const range of profile.poll_ranges) {
      const buf = await transport.readRegisters(range.start, range.count);
      reads++;
      if (buf.length < range.count * 2) {
        logger.warn(`[dongle] ${instance.name}: short buffer at range ${range.start} (expected ${range.count} regs, got ${buf.length / 2})`);
      }
      const leSwap = profile.byte_order === 'le';
      for (let i = 0; i < range.count && i * 2 < buf.length; i++) {
        let v = buf.readUInt16BE(i * 2);
        if (leSwap) v = ((v & 0xFF) << 8) | (v >> 8);
        registerData[range.start + i] = v;
      }
    }

    const metrics = {};
    const units = {};
    const prefix = instance.prefix || '';
    const mappings = instance.mappings || null;
    // Build reverse lookup: register → metric name (mappings is { metricName → register })
    let regToMetric = null;
    if (mappings) {
      regToMetric = {};
      for (const [metric, reg] of Object.entries(mappings)) {
        regToMetric[reg] = metric;
      }
    }

    for (const m of profile.metrics) {
      const addr = parseInt(m.register, 16);
      let raw = registerData[addr];
      if (raw === undefined) continue;

      // Mapping override logic
      let metricName;
      if (regToMetric) {
        const key = m.register; // e.g., "0x0065"
        if (regToMetric[key] !== undefined) {
          metricName = regToMetric[key];
        } else {
          // Key not in mappings at all — skip unmapped when mappings exist
          continue;
        }
      } else {
        metricName = prefix + m.name;
      }

      // Profiles that use text, labels, offsets or lists of bits are decoded as the wired Modbus ones are.
      if (profile.decode === 'modbus') {
        const words = Array.from({ length: widthOf(m) }, (_, i) => registerData[addr + i]);
        if (words.includes(undefined)) continue;
        const value = decodeValue(m, words, 0, profile);
        if (value === null || unchangedSinceLastWrite(instance, m, metricName, value)) continue;
        metrics[metricName] = value;
        if (m.unit) units[metricName] = m.unit;
        continue;
      }

      if (m.bit !== undefined) raw = (raw >> m.bit) & 1;

      if (m.type === 'int16') raw = raw > 0x7FFF ? raw - 0x10000 : raw;

      if (m.type === 'uint32' || m.type === 'int32') {
        const lo = m.word_order === 'lsb_first' ? addr : addr + 1;
        const hi = m.word_order === 'lsb_first' ? addr + 1 : addr;
        raw = ((registerData[hi] || 0) << 16) | (registerData[lo] || 0);
        if (m.type === 'int32' && raw > 0x7FFFFFFF) raw -= 0x100000000;
      }

      if (m.type === 'uint64') {
        raw = ((registerData[addr + 3] || 0) * 0x1000000000000)
            + ((registerData[addr + 2] || 0) * 0x100000000)
            + ((registerData[addr + 1] || 0) << 16)
            + (registerData[addr] || 0);
      }

      const value = parseFloat((raw * (m.scale || 1)).toFixed(4));
      metrics[metricName] = value;
      if (m.unit) units[metricName] = m.unit;
    }

    writeMetrics(metrics, units);
    instance.lastSeen = Date.now();
    instance.consecutiveFails = 0;
    logger.debug(`[dongle] ${instance.name}: ${Object.keys(metrics).length} metrics in ${Date.now() - start}ms (${reads} reads)`);

  } catch (err) {
    logger.warn(`[dongle] ${instance.name}: poll failed — ${err.message}`);
    instance.consecutiveFails = (instance.consecutiveFails || 0) + 1;
  }
}

/**
 * Fields marked "record": "on_change" (ratings, serial, setting snapshots)
 * hardly ever change: write them when they change, and otherwise every few
 * minutes so they never look stale (combined metrics drop inputs older than
 * 5 minutes). Everything else is written on every poll.
 */
const ON_CHANGE_REFRESH_MS = 4 * 60 * 1000;
function unchangedSinceLastWrite(instance, field, metricName, value) {
  if (field.record !== 'on_change') return false;
  const last = (instance._lastWrites ||= new Map()).get(metricName);
  const now = Date.now();
  if (last && last.value === value && now - last.at < ON_CHANGE_REFRESH_MS) return true;
  instance._lastWrites.set(metricName, { value, at: now });
  return false;
}

async function pollJsonInstance(instance, transport, profile) {
  try {
    const start = Date.now();
    const data = await transport.poll();

    const metrics = {};
    const units = {};
    const prefix = instance.prefix || '';
    const mappings = instance.mappings || null;
    // Build reverse lookup: path → metric name (mappings is { metricName → path })
    let pathToMetric = null;
    if (mappings) {
      pathToMetric = {};
      for (const [metric, key] of Object.entries(mappings)) {
        pathToMetric[key] = metric;
      }
    }

    for (const field of profile.fields) {
      let raw = getByPath(data, field.path);
      if (raw === undefined || raw === null || (typeof raw === 'number' && isNaN(raw))) continue;

      // Mapping override logic
      let metricName;
      if (pathToMetric) {
        const key = field.path; // e.g., "realtime.ACin[0][0]"
        if (pathToMetric[key] !== undefined) {
          metricName = pathToMetric[key];
        } else {
          continue; // skip unmapped when mappings exist
        }
      } else {
        metricName = prefix + field.name;
      }

      // String-typed profile fields (for example Phocos operating_mode) are
      // categorical values. They require an explicit user mapping and must go
      // through queueMetricValue unchanged so they are stored as value_text.
      if (field.type === 'string') {
        if (!pathToMetric) continue;
        if (unchangedSinceLastWrite(instance, field, metricName, String(raw))) continue;
        metrics[metricName] = String(raw);
        if (field.unit) units[metricName] = field.unit;
        continue;
      }

      // Keep legacy JSON transports' numeric-string coercion unchanged.
      if (typeof raw === 'string') {
        raw = parseInt(raw, 10);
        if (isNaN(raw)) continue;
      }

      const value = parseFloat((raw * (field.scale || 1)).toFixed(4));
      if (unchangedSinceLastWrite(instance, field, metricName, value)) continue;
      metrics[metricName] = value;
      if (field.unit) units[metricName] = field.unit;
    }

    writeMetrics(metrics, units);
    instance.lastSeen = Date.now();
    instance.consecutiveFails = 0;
    logger.debug(`[dongle] ${instance.name}: ${Object.keys(metrics).length} metrics in ${Date.now() - start}ms`);

  } catch (err) {
    logger.warn(`[dongle] ${instance.name}: poll failed — ${err.message}`);
    instance.consecutiveFails = (instance.consecutiveFails || 0) + 1;
  }
}

/**
 * Convert a raw register payload (2 bytes per word, as received on the wire —
 * byte_order 'le' means each word arrives little-endian) into the namespaced
 * registerData map consumed by decodeLuxpowerMetrics. `start` is the first
 * register address carried by the frame/read; `space` is 'input' (devFn 0x04)
 * or 'holding' (devFn 0x03). Keys are 'space:<decimal address>'. Pure — no I/O.
 */
function luxpowerWordsFromBuffer(profile, buffer, start, space) {
  const registerData = {};
  if (!Buffer.isBuffer(buffer)) return registerData;
  const leSwap = profile.byte_order === 'le';
  const count = Math.floor(buffer.length / 2);
  for (let i = 0; i < count; i++) {
    let v = buffer.readUInt16BE(i * 2);
    if (leSwap) v = ((v & 0xFF) << 8) | (v >> 8);
    registerData[`${space}:${start + i}`] = v;
  }
  return registerData;
}

/**
 * LuxPower register words as metrics: { metrics, units }. Used both for the words a poll read and for frames the
 * dongle pushes on its own, so both decode the same way. Nothing is saved here; the caller does that.
 *
 * Words are keyed 'input:<address>' or 'holding:<address>' (see luxpowerWordsFromBuffer): the two kinds of register
 * use the same addresses, so they must be kept apart. A 32-bit value joins two words before its scale is applied. A
 * profile that reads only what is mapped gives nothing for a device without mappings (and says so once).
 */
function decodeLuxpowerMetrics(profile, instance, registerData) {
  // Cache model context only, never merge old measurements into a new push.
  if (registerData['holding:19'] !== undefined) {
    instance._luxpowerModel = modelFromWord(registerData['holding:19']);
    instance._luxpowerModelAt = Date.now();
  }
  const model = Date.now() - (instance._luxpowerModelAt || 0) < 300000 ? instance._luxpowerModel : null;
  const metrics = {};
  const units = {};
  const prefix = instance.prefix || '';
  const mappings = hasMappings(instance) ? instance.mappings : null;
  const explicit = profile.mapping === 'explicit';
  // Reverse lookup: (namespaced) register key → metric name
  const regToMetric = {};
  if (mappings) {
    for (const [metric, reg] of Object.entries(mappings)) {
      regToMetric[reg] = metric;
    }
  }

  if (explicit && !mappings) {
    // Explicit-mapping profile with nothing mapped — nothing can be emitted.
    // Warn once per instance per boot (shared flag across poll + push paths).
    if (!instance._luxpowerNoMappingsWarned) {
      instance._luxpowerNoMappingsWarned = true;
      logger.warn(`[dongle] luxpower ${instance.name}: no entity mappings — map profile entities in Dongle settings`);
    }
    return { metrics, units };
  }

  for (const m of profile.metrics) {
    // Mapping override logic — namespaced key first (AC16), then legacy bare
    // hex for configs saved before namespacing; unmapped → skip.
    let metricName;
    if (mappings) {
      const key = luxMetricKey(m);
      metricName = regToMetric[key] !== undefined ? regToMetric[key] : (m.key_suffix ? undefined : regToMetric[m.register]);
      if (metricName === undefined) continue;
    } else {
      metricName = prefix + m.name;
    }

    const addr = parseInt(m.register, 16);
    const space = m.register_type || 'holding';
    const wordAt = off => registerData[`${space}:${addr + off}`];
    let raw;

    // The inverter clock (registers 12 to 14): its time as text, or its skew from this server's clock in seconds.
    if (m.decode === 'lux_rtc_time' || m.decode === 'lux_rtc_skew') {
      const clock = decodeInverterClock([wordAt(0), wordAt(1), wordAt(2)]);
      if (!clock) continue;
      metrics[metricName] = m.decode === 'lux_rtc_skew' ? clock.skewSeconds : clock.text;
      if (m.unit) units[metricName] = m.unit;
      continue;
    }

    if (m.type === 'uint64') {
      const w0 = wordAt(0);
      const w1 = wordAt(1);
      const w2 = wordAt(2);
      const w3 = wordAt(3);
      if (w0 === undefined || w1 === undefined || w2 === undefined || w3 === undefined) continue;
      raw = w3 * 0x1000000000000 + w2 * 0x100000000 + w1 * 0x10000 + w0;
    } else if (m.count === 2 && (m.type === 'uint32' || m.type === 'int32')) {
      // 32-bit word pair: word_order 'lsb_first' → the lower address holds
      // the LOW word; 'msb_first' swaps. Combined before scale.
      const loOff = m.word_order === 'lsb_first' ? 0 : 1;
      const hiOff = m.word_order === 'lsb_first' ? 1 : 0;
      const lo = wordAt(loOff);
      const hi = wordAt(hiOff);
      if (lo === undefined || hi === undefined) continue;
      raw = hi * 0x10000 + lo;
      if (m.type === 'int32' && raw > 0x7FFFFFFF) raw -= 0x100000000;
    } else {
      raw = wordAt(0);
      if (raw === undefined) continue;
      if (m.bit !== undefined) raw = (raw >> m.bit) & 1;
      if (m.type === 'int16' && raw > 0x7FFF) raw -= 0x10000;
    }

    let scale = m.scale || 1;
    // A value in the low byte of its register (the high byte holds something else).
    if (m.decode === 'lux_soc_low_byte' || m.decode === 'low_byte') raw &= 255;
    if (m.decode === 'lux_bms_current') {
      const flags = registerData['input:80'];
      const divisor = currentDivisor(model, flags);
      // The app accepts lithium reports or the special zero flags word.
      if (!divisor || !((flags & 3) === 2 || flags === 0)) continue;
      scale = 1 / divisor;
    }
    const value = parseFloat((raw * scale).toFixed(4));
    metrics[metricName] = value;
    if (m.unit) units[metricName] = m.unit;
  }
  return { metrics, units };
}

/**
 * Which registers a LuxPower poll cycle has to read for this instance.
 *
 * A profile lists every register block the inverter has (the GETA 24 V one
 * has ten), but an instance that maps only a few metrics needs only the
 * blocks those metrics sit in. Every extra read is another chance for the
 * dongle to drop the connection, and a control change waits in the same
 * queue behind them.
 *
 *   all: true     read everything the profile lists (nothing mapped on a profile
 *                 that is not 'explicit': every metric is emitted)
 *   words         the register words the emitted metrics need, per space
 *   entries       the same as { register, count } items, for profiles without read_ranges
 *
 * Besides the mapped registers: a battery-current metric (lux_bms_current) is
 * scaled by input word 80 and the inverter model, which is read from holding
 * word 19, so those are read whenever such a metric is mapped. Pure.
 */
function luxpowerPollPlan(profile, instance) {
  const mapped = hasMappings(instance);
  if (!mapped && profile.mapping !== 'explicit') return { all: true };
  const words = { input: new Set(), holding: new Set() };
  const entries = { input: [], holding: [] };
  const need = (space, addr, count) => {
    for (let i = 0; i < count; i++) words[space].add(addr + i);
    entries[space].push({ register: addr.toString(16), count });
  };
  if (mapped) {
    const regToMetric = {};
    for (const [metric, reg] of Object.entries(instance.mappings)) regToMetric[reg] = metric;
    for (const m of profile.metrics) {
      const key = luxMetricKey(m);
      if (regToMetric[key] === undefined && (m.key_suffix || regToMetric[m.register] === undefined)) continue;
      const space = m.register_type || 'holding';
      need(space, parseInt(m.register, 16), m.type === 'uint64' ? 4 : (m.count || 1));
      if (m.decode === 'lux_bms_current') { need('input', 80, 1); need('holding', 19, 1); }
    }
  }
  return { all: false, words, entries };
}

/** The listed blocks that hold at least one needed word. */
function blocksWithWords(blocks, wanted) {
  return blocks.filter(b => { for (let a = b.start; a < b.start + b.count; a++) if (wanted.has(a)) return true; return false; });
}

/**
 * One LuxPower poll: reads the input register ranges (function 04) and the holding ranges (function 03), then
 * decodes and saves the metrics.
 *
 * Which ranges: the profile's read_ranges (or ranges worked out from its metrics). When the device maps only some
 * metrics, only the blocks those sit in (luxpowerPollPlan). Holding registers are read when the profile has holding
 * metrics or can change settings. One range failing is logged and the rest are still read. Reads go one at a time,
 * since the dongle answers one request at a time.
 */
async function pollLuxpowerInstance(instance, transport, profile) {
  // A slow cycle (e.g. over Bluetooth) must not stack reads onto the next one.
  if (instance._luxPollBusy) return;
  instance._luxPollBusy = true;
  try {
    const start = Date.now();
    const inputMetrics = profile.metrics.filter(m => (m.register_type || 'holding') === 'input');
    const holdingMetrics = profile.metrics.filter(m => (m.register_type || 'holding') === 'holding');

    const readRanges = profile.read_ranges;
    const plan = luxpowerPollPlan(profile, instance);
    const listed = space => (readRanges && Array.isArray(readRanges[space])) ? readRanges[space].map(r => ({ start: r[0], count: r[1] })) : null;
    let inputRanges, holdingRanges, pollHolding;
    if (plan.all) {
      inputRanges = listed('input') || buildPollRanges(inputMetrics);
      // Holding is the only writable space, so write-capable profiles poll it too.
      pollHolding = holdingMetrics.length > 0 || !!(profile.capabilities && profile.capabilities.write);
      holdingRanges = listed('holding') || (holdingMetrics.length ? buildPollRanges(holdingMetrics) : []);
    } else {
      // Only the blocks the mapped metrics sit in (see luxpowerPollPlan).
      const pick = space => listed(space) ? blocksWithWords(listed(space), plan.words[space]) : buildPollRanges(plan.entries[space]);
      inputRanges = pick('input');
      holdingRanges = pick('holding');
      pollHolding = holdingRanges.length > 0;
      // Nothing mapped: one small read still tells whether the dongle answers.
      if (!inputRanges.length && !pollHolding) inputRanges = [(listed('input') || [{ start: 0, count: 1 }])[0]];
    }
    let reads = 0;

    // Words are stored per namespace so identical input/holding addresses never
    // overwrite each other (decimal key suffix; hex is only used for mapping).
    const registerData = {};
    const readRangesInto = async (ranges, devFn, space) => {
      for (const range of ranges) {
        try {
          reads++;
          const buf = await transport.readRegisters(range.start, range.count, devFn);
          if (buf.length < range.count * 2) {
            logger.warn(`[dongle] ${instance.name}: short buffer at ${space} range ${range.start} (expected ${range.count} regs, got ${buf.length / 2})`);
          }
          Object.assign(registerData, luxpowerWordsFromBuffer(profile, buf, range.start, space));
        } catch (e) {
          // A failed range must not kill the rest of the cycle — log + continue.
          logger.warn(`[dongle] ${instance.name}: ${space} range read failed at ${range.start} (count ${range.count}) — ${e.message}`);
        }
      }
    };
    await readRangesInto(inputRanges, 0x04, 'input');
    if (pollHolding) await readRangesInto(holdingRanges, 0x03, 'holding');

    // The same decoding as for frames the dongle pushes (handleLuxpowerFrame).
    const { metrics, units } = decodeLuxpowerMetrics(profile, instance, registerData);

    writeMetrics(metrics, units);
    instance.lastSeen = Date.now();
    instance.consecutiveFails = 0;
    logger.debug(`[dongle] ${instance.name}: ${Object.keys(metrics).length} metrics in ${Date.now() - start}ms`);

  } catch (err) {
    logger.warn(`[dongle] ${instance.name}: poll failed — ${err.message}`);
    instance.consecutiveFails = (instance.consecutiveFails || 0) + 1;
  } finally {
    instance._luxPollBusy = false;
  }
}

/**
 * A frame the dongle sent on its own (such as the inverter's holding registers every 2 s or so). It counts as the
 * device answering, and its words are decoded and saved like a poll's: fresh readings for free. A pushed frame never
 * stands in for the answer to a read (the transport tells them apart). A frame that isn't register words just
 * counts as the device answering.
 */
function handleLuxpowerFrame(instance, profile, parsed) {
  instance.lastSeen = Date.now();
  instance.consecutiveFails = 0;
  // devFn → register space: 0x03 holding (ReadHold), 0x04 input (ReadInput).
  const space = parsed.devFn === 0x04 ? 'input' : (parsed.devFn === 0x03 ? 'holding' : null);
  let metricCount = 0;
  if (profile && space && Buffer.isBuffer(parsed.values) && parsed.values.length >= 2) {
    try {
      const registerData = luxpowerWordsFromBuffer(profile, parsed.values, parsed.start, space);
      const { metrics, units } = decodeLuxpowerMetrics(profile, instance, registerData);
      metricCount = Object.keys(metrics).length;
      if (metricCount > 0) writeMetrics(metrics, units);
    } catch (e) {
      // A bad push must never take liveness down — decode failure is logged only.
      logger.warn(`[dongle] ${instance.name}: unsolicited luxpower frame decode failed — ${e.message}`);
    }
  }
  logger.debug(`[dongle] ${instance.name}: unsolicited luxpower frame devFn=0x${parsed.devFn.toString(16)} start=0x${parsed.start.toString(16)} byteLen=${parsed.byteLen} → ${metricCount} holding/input metrics`);
}

/** A value in a JSON reply by its path, such as 'realtime.pv[0][1]' (Felicity and Bluetooth GATT profiles). */
function getByPath(obj, path) {
  const parts = path.split('.');
  let cur = obj;
  for (const part of parts) {
    const match = part.match(/^(.+?)\[(\d+)\]\[(\d+)\]$/);
    if (match) {
      cur = cur[match[1]];
      if (!cur) return undefined;
      cur = cur[parseInt(match[2])];
      if (!cur) return undefined;
      cur = cur[parseInt(match[3])];
    } else {
      const arrMatch = part.match(/^(.+?)\[(\d+)\]$/);
      if (arrMatch) {
        cur = cur[arrMatch[1]];
        if (!cur) return undefined;
        cur = cur[parseInt(arrMatch[2])];
      } else {
        cur = cur[part];
      }
    }
    if (cur === undefined || cur === null) return undefined;
  }
  return cur;
}

function getProfileById(id) {
  const profilePath = path.join(__dirname, '..', 'profiles', 'dongles', `${id}.json`);
  try {
    if (profileCache.has(id)) return profileCache.get(id);
    const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    profileCache.set(id, profile);
    return profile;
  } catch (e) {
    return null;
  }
}

/**
 * An enabled Phocos's transport ({ entry }), made and kept on first use, or { error } when the device isn't there
 * or its profile has no settings that can be changed.
 */
function phocosEntry(deviceName) {
  const dev = JSON.parse(getConfig('dongle_config') || '[]').find(d => d && d.name === deviceName && d.enabled);
  if (!dev) return { error: 'Dongle device not found or disabled' };
  const profile = getProfileById(dev.profile);
  const hasSettings = profile && profile.protocol === 'ble-gatt' && profile.capabilities && profile.capabilities.write === true;
  if (!hasSettings) return { error: 'This device has no Phocos settings catalogue' };
  let entry = phocosInstances.get(deviceName);
  if (!entry) {
    entry = { instance: dev, profile, transport: new BleGattTransport(dev, profile) };
    phocosInstances.set(deviceName, entry);
  }
  return { entry };
}

/** A Phocos's settings, read from the device (Controls page). */
async function phocosSettings(deviceName) {
  const { entry, error } = phocosEntry(deviceName);
  if (error) return { error };
  try { return await entry.transport.settings(); } catch (e) { return { error: e.message }; }
}

/** Changes one Phocos setting from `expected` to `value` (see BleGattTransport.changeSetting). */
async function changePhocosSetting(deviceName, id, expected, value) {
  const off = require('./deviceControls').writeRefusal();
  if (off) return { ok: false, status: 'refused', error: off };
  const { entry, error } = phocosEntry(deviceName);
  if (error) return { ok: false, status: 'refused', error };
  try { return await entry.transport.changeSetting({ id, expected, value }); }
  catch (e) { return { ok: false, status: 'sent_unverified', error: e.message }; }
}

async function executeDongleAction(deviceName, registerAddr, value) {
  const devices = JSON.parse(getConfig('dongle_config') || '[]');
  const device = devices.find(d => d.name === deviceName);
  if (!device || !device.enabled) return { error: 'Dongle device not found or disabled' };
  const switchedOff = require('./deviceControls').writeRefusal();
  if (switchedOff) return { error: switchedOff };

  const transportType = device.transport || 'modbus-tcp';

  // Growatt dongles are push-only (inbound TCP server) — writes are not supported.
  if (transportType === 'growatt') {
    return { error: 'Growatt not supported — push-only, write actions are not available' };
  }

  // Felicity inverters speak a proprietary JSON API, not Modbus registers.
  const profile = getProfileById(device.profile);
  if (transportType === 'ble-gatt' || profile?.protocol === 'ble-gatt') {
    return { error: 'This Bluetooth profile is read-only — settings cannot be changed from Epilykos' };
  }
  if (transportType === 'felicity-tcp' || profile?.protocol === 'felicity-tcp') {
    return { error: 'felicity-tcp dongles use a proprietary JSON API and do not support Modbus register writes' };
  }

  // LuxPower: holding registers can be written (function 06) when the profile allows writes. The refusal for a
  // profile that doesn't is worded as it always was.
  if (transportType === 'luxpower-tcp' || profile?.protocol === 'luxpower-tcp') {
    if (!profile || !profile.capabilities || profile.capabilities.write !== true) {
      return { error: 'luxpower-tcp is read-only in phase 1 — register writes are not supported' };
    }
    return executeLuxpowerWrite(device, profile, registerAddr, value);
  }

  // Any address on these transports is a raw register write: expert switch only.
  const rawOff = require('./deviceControls').writeRefusal({ raw: true });
  if (rawOff) return { error: rawOff };
  const addr = registerWord(registerAddr);
  if (addr === null) return { error: 'Invalid register address' };
  const val = registerWord(value, { decimalOnly: true });
  if (val === null) return { error: 'The value must be a whole number from 0 to 65535' };

  try {
    if (transportType === 'solarman-v5') {
      if (!device.serial_number) {
        return { error: 'solarman-v5 write requires serial_number in dongle config' };
      }
      const { SolarmanV5Transport } = require('./dongle/solarmanV5');
      const transport = new SolarmanV5Transport({
        host: device.host || device.ip,
        port: device.port || 8899,
        serial_number: device.serial_number,
        modbus_unit_id: device.modbus_unit_id || 1
      });
      await transport.writeRegister(addr, val, profile && profile.write_function);
      return { success: true };
    }

    if (transportType === 'ble-modbus') {
      const transport = new BleModbusTransport(device);
      await transport.writeRegister(addr, val);
      return { success: true };
    }

    if (transportType === 'modbus-rtu') {
      return { error: 'modbus-rtu has moved to the RS232 path; use rs232_devices + executeRs232Action for register writes' };
    }

    // Default: plain Modbus TCP (transport 'modbus-tcp' or unset)
    const { ModbusTcpTransport } = require('./dongle/modbusTcp');
    const transport = new ModbusTcpTransport({
      host: device.host || device.ip,
      port: device.port || 502,
      modbus_unit_id: device.modbus_unit_id || 1
    });
    await transport.writeRegister(addr, val);
    return { success: true };
  } catch (e) {
    logger.error(`Dongle write error for ${deviceName}/register ${registerAddr}: ${e.message}`);
    return { error: e.message };
  }
}

/**
 * A 16-bit register address or value: a whole number 0..65535, written in
 * decimal (or 0x hex for addresses). Anything else is null — never 0, so a
 * typo can't turn into a write of zero.
 */
function registerWord(input, { decimalOnly = false } = {}) {
  const s = typeof input === 'number' ? String(input) : String(input == null ? '' : input).trim();
  let n = null;
  if (/^\d+$/.test(s)) n = Number(s);
  else if (!decimalOnly && /^0x[0-9a-f]{1,4}$/i.test(s)) n = parseInt(s, 16);
  return n !== null && Number.isInteger(n) && n >= 0 && n <= 0xFFFF ? n : null;
}

/** The connection polling already holds for a LuxPower instance, or null. */
function luxpowerTransportFor(name) {
  const entry = luxpowerPollers.find(e => e.instance && e.instance.name === name);
  return entry ? entry.transport : null;
}

/**
 * Run fn(transport) on the LuxPower instance's polling connection. The dongle
 * (and its Bluetooth link even more so) serves one client at a time: a second
 * connection for a write gets closed, which is how writes used to fail with
 * "connection closed". Only without a running poller is a
 * connection opened for the call and closed after it.
 */
async function withLuxpowerTransport(device, profile, fn) {
  const shared = luxpowerTransportFor(device.name);
  const transport = shared || createLuxpowerTransport(device, profile);
  try { return await fn(transport); }
  finally { if (!shared) { try { transport.stop(); } catch (_) {} } }
}

/** Word from a 2-byte register read, in the profile's byte order. */
function wordFrom(buf, profile) {
  if (!buf || buf.length < 2) return null;
  let v = buf.readUInt16BE(0);
  if (profile && profile.byte_order === 'le') v = ((v & 0xFF) << 8) | (v >> 8);
  return v;
}

/** An enabled dongle and its profile, by name, or { error }. */
function dongleDevice(name) {
  const devices = JSON.parse(getConfig('dongle_config') || '[]');
  const device = devices.find(d => d.name === name);
  if (!device || !device.enabled) return { error: 'Dongle device not found or disabled' };
  const profile = getProfileById(device.profile);
  if (!profile) return { error: 'This device has no profile' };
  return { device, profile };
}

/** Read one register now: { value } (raw 16-bit word) or { error }. */
async function readDongleRegister(deviceName, register, registerType = 'holding') {
  const found = dongleDevice(deviceName);
  if (found.error) return found;
  const { device, profile } = found;
  const addr = registerWord(register);
  if (addr === null) return { error: 'Invalid register address' };
  try {
    if (profile.protocol === 'luxpower-tcp') {
      const buf = await withLuxpowerTransport(device, profile, t => t.readRegisters(addr, 1, registerType === 'input' ? 0x04 : 0x03));
      const v = wordFrom(buf, profile);
      return v === null ? { error: 'Short reply from the device' } : { value: v };
    }
    return { error: 'Reading single settings is not available for this connection yet' };
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * Runs fn(client, profile) with a client for modules/registerSettings.js, on a Solarman stick whose profile lists
 * settings. The stick takes a new connection for each read and write; the transport sends them one at a time.
 */
async function withRegisterClient(deviceName, fn) {
  const found = dongleDevice(deviceName);
  if (found.error) return found;
  const { device, profile } = found;
  if (device.transport !== 'solarman-v5') return { error: 'Settings can be changed through a Solarman stick only' };
  const transport = new SolarmanV5Transport({ ...device, host: device.host || device.ip });
  const client = {
    read: async address => (await transport.readRegisters(address, 1)).readUInt16BE(0),
    write: (address, word) => transport.writeRegister(address, word, profile.write_function),
  };
  // One change at a time: two settings can share a register, and each writes back the other's bits as it read them.
  return serialized(`settings:${deviceName}`, () => fn(client, profile));
}

/** Write one listed setting (raw word). Only registers in the profile's list. */
async function writeDongleSetting(deviceName, register, registerType, raw) {
  const switchedOff = require('./deviceControls').writeRefusal();
  if (switchedOff) return { error: switchedOff };
  const found = dongleDevice(deviceName);
  if (found.error) return found;
  const { device, profile } = found;
  if (profile.protocol !== 'luxpower-tcp' || !profile.capabilities || profile.capabilities.write !== true) {
    return { error: 'This device has no settings that can be changed' };
  }
  const addr = registerWord(register);
  // A register behind a named control is changed through that control, which checks the value read back.
  if ((profile.geta_controls || []).some(w => registerWord(w.register) === addr)) {
    return { error: 'Use the named GETA control with expected value and readback' };
  }
  const sameType = w => (w.register_type || 'holding') === (registerType || 'holding');
  const listed = (profile.writable_registers || []).some(w => registerWord(w.register) === addr && sameType(w));
  if (addr === null || !listed) return { error: 'That register is not in this device\'s list of settings' };
  const value = registerWord(raw, { decimalOnly: true });
  if (value === null) return { error: 'The value must be a whole number from 0 to 65535' };
  try {
    await withLuxpowerTransport(device, profile, t => t.writeRegister(addr, value));
    return { success: true };
  } catch (e) {
    logger.error(`Dongle write error for ${device.name}/register ${register}: ${e.message}`);
    return { error: e.message };
  }
}

// ── LuxPower named controls (modules/dongle/luxpowerSettings.js) ──
// Each change states the value it expects to find, and is read back afterwards.

/** The LuxPower device (and the named control, when one is asked for), or { error }. */
function luxpowerControlDevice(name, settingName) {
  const found = dongleDevice(name);
  if (found.error) return found;
  if (found.profile.protocol !== 'luxpower-tcp') return { error: 'Not a LuxPower device' };
  if (settingName !== undefined) {
    found.setting = (found.profile.geta_controls || []).find(w => w.name === settingName);
    if (!found.setting) return { error: 'Not a listed GETA control' };
  }
  return found;
}
/** Runs `operation(transport, found, settings)` on a LuxPower device, one operation at a time per device. */
async function luxpowerOperation(name, operation, settingName) {
  const found = luxpowerControlDevice(name, settingName);
  if (found.error) return found;
  const settings = require('./dongle/luxpowerSettings');
  try {
    return await settings.serialized(name, () => withLuxpowerTransport(found.device, found.profile, t => operation(t, found, settings)));
  } catch (e) {
    return { error: e.message, success: false };
  }
}

function readLuxpowerControl(name, settingName) {
  return luxpowerOperation(name, (t, f, s) => s.read(t, f.setting), settingName);
}
function changeLuxpowerControl(name, settingName, expected, value) {
  const controls = require('./deviceControls');
  return luxpowerOperation(name, (t, f, s) => {
    // Changes must be switched on, and stay on until the write: the last argument is checked again just before it.
    const refusal = controls.writeRefusal() || (!f.profile.capabilities?.write ? 'This profile does not support writes' : null);
    return refusal ? { success: false, error: refusal } : s.change(t, f.setting, expected, value, () => !controls.writeRefusal());
  }, settingName);
}
function luxpowerVerification(name) {
  return luxpowerOperation(name, (t, f, s) => s.snapshot(t, f.profile, f.device));
}

/** Expert register write on a LuxPower instance: any holding register (expert switch only). */
async function writeLuxpowerRaw(deviceName, register, raw) {
  const off = require('./deviceControls').writeRefusal({ raw: true });
  if (off) return { error: off };
  const found = dongleDevice(deviceName);
  if (found.error) return found;
  if (found.profile.protocol !== 'luxpower-tcp') return { error: 'Not a LuxPower device' };
  const addr = registerWord(register), value = registerWord(raw, { decimalOnly: true });
  if (addr === null) return { error: 'Invalid register address' };
  if (value === null) return { error: 'The value must be a whole number from 0 to 65535' };
  try {
    await withLuxpowerTransport(found.device, found.profile, t => t.writeRegister(addr, value));
    return { success: true };
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * Transport for a luxpower-tcp profile instance: TCP port 8000 by default, or
 * the dongle's Bluetooth link when the instance transport is 'ble-luxpower'.
 * Both speak the same frames and expose readRegisters / writeRegister.
 */
function createLuxpowerTransport(inst, profile, onFrame) {
  const serials = {
    dongle_serial: inst.dongle_serial || inst.serial_number,
    inverter_serial: inst.inverter_serial || inst.serial_number
  };
  if (inst.transport === 'ble-luxpower') {
    return new BleLuxpowerTransport({
      ...inst,
      ...serials,
      ble_address: inst.ble_address,
      ble_write_uuid: inst.ble_write_uuid,
      ble_notify_uuid: inst.ble_notify_uuid,
    });
  }
  return new LuxpowerTcpTransport({
    ...inst,
    ...serials,
    host: inst.host || inst.ip,
    port: inst.port || (profile && profile.default_port) || 8000,
    onFrame
  });
}

/**
 * Writes one LuxPower register (function 06, write single) and waits for the dongle's echo.
 *
 * The register is named as 'holding:0xNNNN' (or the older '0xNNNN' or a decimal number). Only registers in the
 * profile's writable_registers are accepted, and a value outside the register's min/max or step is refused, never
 * changed (all in raw register units). A 'bitfield' register is read first and only the bits in its mask are
 * changed. Failures come back as { error }.
 */
async function executeLuxpowerWrite(device, profile, handle, value) {
  const trimmed = String(handle == null ? '' : handle).trim();
  let addr = null;
  let handleType = null;
  const namespaced = trimmed.match(/^(input|holding):((?:0x[0-9a-fA-F]+)|[0-9]+)$/);
  if (namespaced) {
    handleType = namespaced[1];
    addr = namespaced[2].startsWith('0x') ? parseInt(namespaced[2], 16) : parseInt(namespaced[2], 10);
  } else if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    addr = parseInt(trimmed, 16);
  } else if (/^[0-9]+$/.test(trimmed)) {
    addr = parseInt(trimmed, 10);
  }
  if (addr === null || isNaN(addr)) return { error: 'Invalid register address' };

  if ((profile.geta_controls || []).some(w => Number(w.register) === addr)) {
    return { error: 'Use the named GETA control with expected value and readback' };
  }
  const writable = profile.writable_registers || [];
  const entry = writable.find(w =>
    parseInt(w.register, 16) === addr &&
    (!handleType || !w.register_type || handleType === w.register_type)
  );
  if (!entry) {
    const listed = writable.length
      ? writable.map(w => `${w.register_type || 'holding'}:${w.register}`).join(', ')
      : 'none';
    return { error: `Register ${trimmed} is not writable on luxpower profile (writable_registers: ${listed})` };
  }

  if (entry.geta_control) return { error: 'Use the named GETA control with expected value and readback' };

  const parsed = parseFloat(value);
  if (isNaN(parsed)) return { error: 'Invalid value for register write' };

  // Refuse, never clamp: a value outside the setting's range or step is a
  // mistake to report, not something to quietly change into another value.
  const raw = parsed;
  const min = entry.min !== undefined && entry.min !== null ? Number(entry.min) : null;
  const max = entry.max !== undefined && entry.max !== null ? Number(entry.max) : null;
  const step = entry.step !== undefined && entry.step !== null && Number(entry.step) > 0 ? Number(entry.step) : null;
  if ((min !== null && raw < min) || (max !== null && raw > max)) return { error: `Must be between ${min ?? '…'} and ${max ?? '…'}` };
  // Steps count from the minimum (or 0): with min 10 and step 5, 10, 15, 20... are allowed.
  const steps = (raw - (min || 0)) / step;
  if (step !== null && Math.abs(steps - Math.round(steps)) > 1e-6) return { error: `Must be in steps of ${step}` };

  try {
    return await withLuxpowerTransport(device, profile, async transport => {
      let writeValue = Math.round(raw);
      if (writeValue < 0 || writeValue > 0xFFFF) {
        return { error: `Value ${writeValue} out of 16-bit register range` };
      }
      if ((entry.kind || 'value') === 'bitfield') {
        // Read-modify-write: keep the bits outside entry.mask, set the writable
        // bits from the requested value.
        const buf = await transport.readRegisters(addr, 1, 0x03);
        if (buf.length < 2) return { error: `Short read on register ${trimmed}` };
        let cur = buf.readUInt16BE(0);
        if (profile.byte_order === 'le') cur = ((cur & 0xFF) << 8) | (cur >> 8);
        const mask = entry.mask !== undefined && entry.mask !== null ? Number(entry.mask) : 0xFFFF;
        writeValue = (cur & (~mask & 0xFFFF)) | (writeValue & mask);
      }
      await transport.writeRegister(addr, writeValue);
      return { success: true };
    });
  } catch (e) {
    logger.error(`Dongle write error for ${device.name || device.host || handle}/register ${trimmed}: ${e.message}`);
    return { error: e.message };
  }
}

module.exports = {
  singleFlight, withBleBackoff,
  startDonglePolling, stopDonglePolling, restartDonglePolling,
  executeDongleAction, getProfileById,
  readDongleRegister, writeDongleSetting, withRegisterClient, unchangedSinceLastWrite, writeLuxpowerRaw, registerWord,
  phocosSettings, changePhocosSetting,
  getByPathForTest: getByPath,
  pollJsonInstance, pollInstance,
  // LuxPower decoding, exported for the frame and socket tests.
  luxpowerWordsFromBuffer, decodeLuxpowerMetrics, handleLuxpowerFrame, luxpowerPollPlan, pollLuxpowerInstance,
  readLuxpowerControl, changeLuxpowerControl, luxpowerVerification, createLuxpowerTransport
};
