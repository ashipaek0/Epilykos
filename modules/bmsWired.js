/**
 * BMS Wired (Serial) Poller.
 *
 * Protocols (profile.protocol):
 *   modbus-rtu — register maps (e.g. Cworth / PACE)
 *   jbd        — JBD / Jiabaida smart BMS UART/RS485 (modules/bms-decoders/jbd.js)
 *   jk-rs485   — JK-BMS "4E 57" RS485 / GPS-port protocol (modules/bms-decoders/jk.js)
 *   jk-modbus  — JK-BMS "RS485 Modbus" protocol, JK-PB inverter boards (modules/bms-decoders/jkModbus.js); the
 *                profile also lists the board's settings, which the Controls page changes
 *   jk-can     — JK-BMS CAN protocol through a USB CAN adapter (modules/bms-decoders/jkCan.js)
 *   pace-v25   — PACE "paceic" ASCII protocol v0x25 (modules/bms-decoders/pace.js)
 *
 * Dedicated poller for BMS devices connected over a direct serial Modbus-RTU
 * link (RS-485/USB). This is a NET-NEW transport for the BMS subsystem — it
 * does NOT reuse rs232.js (which is the generic RS232 inverter engine) and it
 * never routes a wired BMS under the Dongle.
 *
 * It reuses the shared Modbus RTU framing primitives from modules/modbus-frame.js
 * and mirrors the serial/read logic of modules/rs232.js's pollModbusRtuDevice()
 * (which does NOT export its internals, so the serial + register decode logic is
 * reimplemented here). Metrics are published under the existing
 * `bms_<deviceName>_<field>` convention so bank aggregation, dashboard and
 * mapping work UNCHANGED (see modules/bmsAggregator.js readLatestBmsMetrics).
 *
 * Bank aggregation is intentionally kept central in modules/bms.js — this
 * module ONLY polls wired devices and writes bms_* metrics. The BMS loop in
 * bms.js reads latest_metrics, which both the BLE and the wired poller write to.
 *
 * @module bmsWired
 */

const { SerialPort } = require('serialport');
const { defaultSerialPath } = require('./serialDefaults');
const fs = require('fs');
const path = require('path');
const { getConfig, queueMetricValue, queueMetricWrite } = require('./database');
const { unitOfBmsKey } = require('./bmsUnits');
const { logger } = require('./logger');
const databaseWork = require('./databaseWork');
const { createBackoff } = require('./pollBackoff');
const { TICK_S, createDueTracker } = require('./bmsInterval');
const backoff = createBackoff('BMS-wired');
const {
  buildModbusReadRequest,
  buildPollRanges,
  parseModbusReadResponse,
  frameByteCount,
} = require('./modbus-frame');
const jbd = require('./bms-decoders/jbd');
const jk = require('./bms-decoders/jk');
const jkModbus = require('./bms-decoders/jkModbus');
const jkCan = require('./bms-decoders/jkCan');
const pace = require('./bms-decoders/pace');

let bmsWiredPollInterval = null;
let bmsWiredPollingActive = false;

// Fixed Modbus-RTU read timeout in ms. Must stay a module-level constant
// literal so the setTimeout() delay is never derived from a user-controlled
// value (clears js/resource-exhaustion / CWE-400). Bounds the read wait to a
// sane ceiling independent of device config.
const MODBUS_RT_TIMEOUT_MS = 5000;

// Profile cache: id (filename without .json) → normalized profile object
let availableProfiles = new Map();

// ── Profile Loading (mirrors rs232.js loadRs232Profiles) ─────────────────

/** A profile file's content with its defaults filled in. */
function normalizeProfile(id, profile) {
  return {
    id,
    name: profile.name || id,
    protocol: profile.protocol || 'modbus-rtu',
    transport: profile.transport || 'rs232',
    defaults: profile.defaults || { baud: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
    metrics: profile.metrics || [],
    byte_order: profile.byte_order || null,
    default_unit_id: profile.default_unit_id || null,
    // Settings, for the profiles that list them (modules/registerSettings.js).
    identity: profile.identity || null,
    capabilities: profile.capabilities || null,
    writable_registers: profile.writable_registers || [],
  };
}

function loadBmsWiredProfiles() {
  const profilesDir = path.join(__dirname, '../profiles/rs232');
  availableProfiles = new Map();
  if (!fs.existsSync(profilesDir)) return;
  const files = fs.readdirSync(profilesDir).filter(f => f.endsWith('.json'));
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(profilesDir, file), 'utf8');
      const id = file.replace('.json', '');
      availableProfiles.set(id, normalizeProfile(id, JSON.parse(raw)));
    } catch (e) {
      logger.error(`BMS-wired: failed to parse RS232 profile ${file}: ${e.message}`);
    }
  }
  logger.info(`BMS-wired: loaded ${availableProfiles.size} profile(s).`);
}

// ── Profile Load-by-Id (used by the test + fields routes) ──────────────

/**
 * Load and normalize a single RS232 profile fresh from disk by id
 * (filename without .json). Mirrors the normalization in loadBmsWiredProfiles
 * but reads the file directly, so test/fields routes never depend on the
 * aggregate map being freshly populated.
 * @param {string} id — profile id (filename without .json)
 * @returns {object|null} normalized profile, or null if missing/unparseable
 */
function loadProfileById(id) {
  const safeId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return null;
  const profilePath = path.join(__dirname, '../profiles/rs232', `${safeId}.json`);
  if (!fs.existsSync(profilePath)) return null;
  try {
    return normalizeProfile(safeId, JSON.parse(fs.readFileSync(profilePath, 'utf8')));
  } catch (e) {
    logger.error(`BMS-wired: failed to parse profile ${safeId}: ${e.message}`);
    return null;
  }
}

// ── Serial Port Helpers (mirror rs232.js openSerialPort) ─────────────────

function openSerialPort(device, profile) {
  return new Promise((resolve, reject) => {
    const defaults = (profile && profile.defaults) || {};
    const port = new SerialPort({
      path: device.serial_path || defaultSerialPath(),
      baudRate: parseInt(device.baud, 10) || parseInt(defaults.baud, 10) || 9600,
      dataBits: parseInt(device.data_bits, 10) || parseInt(defaults.dataBits, 10) || 8,
      stopBits: parseInt(device.stop_bits, 10) || parseInt(defaults.stopBits, 10) || 1,
      parity: device.parity || defaults.parity || 'none',
      autoOpen: false,
    });

    port.open(err => {
      if (err) {
        if (err.message.includes('EACCES')) {
          reject(new Error(`Permission denied on ${device.serial_path}. Add user to 'dialout' group: sudo usermod -a -G dialout $USER`));
        } else if (err.message.includes('ENOENT')) {
          reject(new Error(`Port ${device.serial_path} not found. Check USB connection.`));
        } else {
          reject(err);
        }
      } else {
        resolve(port);
      }
    });
  });
}

function closeSerialPort(port) {
  return new Promise(resolve => {
    if (!port || !port.isOpen) return resolve();
    port.close(() => resolve());
  });
}

// ── Modbus-RTU Frame Read (mirror rs232.js readModbusRtuFrame) ────────────

/**
 * Write a Modbus-RTU frame to the port and read a single complete response
 * frame. Uses frameByteCount() to detect the full frame (3 + byteCount + 2).
 * @param {import('serialport').SerialPort} port
 * @param {Buffer} frame — a complete request frame (incl. CRC)
 * @param {number} timeoutMs
 * @returns {Promise<Buffer>} the complete response frame
 */
function readModbusRtuFrame(port, frame, timeoutMs = 5000) {
  // The timer delay must be a compile-time constant so it can never be
  // user-controlled. timeoutMs is accepted for caller compatibility but is
  // intentionally NOT used for the delay.
  const safeTimeout = MODBUS_RT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      port.removeAllListeners('data');
      reject(new Error('Modbus-RTU read timeout'));
    }, safeTimeout);

    port.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= 3) {
        const total = frameByteCount(buffer);
        if (total > 0 && buffer.length >= total) {
          clearTimeout(timer);
          port.removeAllListeners('data');
          resolve(buffer.slice(0, total));
          return;
        }
      }
      timer.refresh();
    });

    port.write(frame, err => {
      if (err) {
        clearTimeout(timer);
        port.removeAllListeners('data');
        reject(err);
      }
    });
  });
}

// ── Framed (non-Modbus) protocols: JBD and JK ─────────────────────────────

/**
 * Write a request and resolve with one complete reply frame, found with the
 * protocol's sync() (skip to the start marker) and frameLength().
 */
function readFramed(port, request, codec) {
  const safeTimeout = MODBUS_RT_TIMEOUT_MS; // constant delay (see readModbusRtuFrame)
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const done = (err, frame) => {
      clearTimeout(timer);
      port.removeAllListeners('data');
      if (err) reject(err); else resolve(frame);
    };
    const timer = setTimeout(() => done(new Error('No response from BMS')), safeTimeout);
    port.on('data', chunk => {
      buffer = codec.sync(Buffer.concat([buffer, chunk]));
      if (buffer.length > 4096) buffer = buffer.subarray(buffer.length - 4096);
      const total = codec.frameLength(buffer);
      if (total && buffer.length >= total) done(null, buffer.subarray(0, total));
      else timer.refresh();
    });
    port.write(request, err => { if (err) done(err); });
  });
}

/** JBD: basic info (0x03) then cell voltages (0x04). Retries once — some boards sleep. */
async function readJbd(port) {
  const ask = async cmd => {
    try {
      return await readFramed(port, jbd.buildRequest(cmd), jbd);
    } catch (err) {
      if (err.message !== 'No response from BMS') throw err;
      return readFramed(port, jbd.buildRequest(cmd), jbd); // first request can wake the BMS
    }
  };
  const basic = jbd.decodeBasic(jbd.parseFrame(await ask(jbd.CMD_BASIC), jbd.CMD_BASIC).data);
  let cells = {};
  try {
    cells = jbd.decodeCells(jbd.parseFrame(await ask(jbd.CMD_CELLS), jbd.CMD_CELLS).data);
  } catch (err) {
    logger.debug(`[bmsWired] JBD cell read failed: ${err.message}`);
  }
  return { ...basic, ...cells };
}

/** JK: one read-all request. */
async function readJk(port) {
  return jk.decode(jk.parseFrame(await readFramed(port, jk.buildRequest(), jk)));
}

/** PACE v25: read analog information for the pack at its DIP-switch address. */
async function readPace(port, device) {
  const address = Math.min(Math.max(parseInt(device && device.modbus_unit_id, 10) || 1, 0), 255);
  const { address: from, info } = pace.parseFrame(await readFramed(port, pace.buildRequest(address), pace));
  if (from !== address) throw new Error(`PACE: reply from address ${from}, expected ${address}`);
  return pace.decodeAnalog(info);
}

/** A JK board's address: 1 to 247 (0 makes the board the master of its own bus, so it answers nobody). */
const jkUnit = device => Math.min(Math.max(parseInt(device && device.modbus_unit_id, 10) || 1, 1), 247);
const jkClient = (port, device) => jkModbus.createClient((request, codec) => readFramed(port, request, codec), jkUnit(device));

const readJkModbus = (port, device) => jkModbus.readAll(jkClient(port, device));
const readJkCan = (port, device) => jkCan.read(port, parseInt(device && device.modbus_unit_id, 10) || 0);

const FRAMED_READERS = { jbd: readJbd, 'jk-rs485': readJk, 'jk-modbus': readJkModbus, 'jk-can': readJkCan, 'pace-v25': readPace };

// ── One user of a serial port at a time ───────────────────────────────────

const portQueue = new Map();   // serial path → the last job waiting for it

/** Runs job() once everything already waiting for this serial port is done: a poll, a test and a setting can coincide. */
function onPort(device, job) {
  const key = device.serial_path || defaultSerialPath();
  const run = (portQueue.get(key) || Promise.resolve()).then(job);
  const settled = run.catch(() => {});
  portQueue.set(key, settled);
  settled.then(() => { if (portQueue.get(key) === settled) portQueue.delete(key); });
  return run;
}

/**
 * Runs fn(client, profile) with a client for modules/registerSettings.js, all of it on one opening of the port.
 * Only for a battery whose profile lists settings.
 */
async function withRegisterClient(deviceName, fn) {
  let devices = [];
  try { devices = JSON.parse(getConfig('bms_devices') || '[]'); } catch { devices = []; }
  const device = devices.find(d => d && d.name === deviceName && d.transport === 'wired');
  if (!device || !device.enabled) return { error: 'Battery not found or turned off' };
  const profile = loadProfileById(device.profile);
  if (!profile || profile.protocol !== 'jk-modbus') return { error: 'This battery has no settings that can be changed' };
  return onPort(device, async () => {
    const port = await openSerialPort(device, profile);
    try { return await fn(jkClient(port, device), profile); } finally { await closeSerialPort(port); }
  });
}

/** Decode profile metrics from a map of register address to uint16 value. */
function decodeProfileRegisters(profile, registerData) {
  const result = {};
  for (const m of profile.metrics || []) {
    const addr = parseInt(m.register, 16);
    let raw = registerData[addr];
    if (raw === undefined) continue;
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
    result[m.field || m.name] = value;
  }
  return result;
}

// ── Device Poll (mirror rs232.js pollModbusRtuDevice, publish bms_*) ──────

/** Text stays text: a firmware version "15.40" is not the number 15.4. */
function store(metric, value, timestamp, unit) {
  if (typeof value === 'string') queueMetricWrite({ metric, value_text: value, value_type: 'string', timestamp, unit });
  else queueMetricValue(metric, value, timestamp, unit);
}

async function pollWiredDevice(device, profile) {
  const port = await openSerialPort(device, profile);
  try {
    databaseWork.assertCurrent();
    const framed = FRAMED_READERS[profile.protocol];
    if (framed) {
      const data = await framed(port, device);
      const now = Math.floor(Date.now() / 1000);
      const wiredMappings = device.mappings || {};
      let writeCount = 0;
      const listed = new Map(profile.metrics.map(m => [m.field || m.name, m]));
      if (!written.has(device.name)) written.set(device.name, {});
      for (const [key, value] of Object.entries(data)) {
        if (typeof value !== 'string' && !Number.isFinite(value)) continue;
        const metric = `bms_${device.name}_${key}`.replace(/[^a-zA-Z0-9_]/g, '_');
        const entry = listed.get(key) || {};
        if (entry.record && require('./dongle').unchangedSinceLastWrite(written.get(device.name), entry, metric, value)) continue;
        const unit = unitOfBmsKey(key) || entry.unit || (/^cell_voltage_\d+$/.test(key) ? 'V' : undefined);
        store(metric, value, now, unit);
        if (wiredMappings[key]) store(wiredMappings[key], value, now, unit);
        writeCount++;
      }
      logger.info(`BMS-wired poll ${device.name} (${profile.protocol}): ${writeCount} metrics`);
      return;
    }
    const unitId = device.modbus_unit_id || profile.default_unit_id || 5;
    const ranges = buildPollRanges(profile.metrics);
    const registerData = {};

    for (const range of ranges) {
      databaseWork.assertCurrent();
      const frame = buildModbusReadRequest(unitId, 0x03, range.start, range.count);
      const resp = await readModbusRtuFrame(port, frame, parseInt(device.timeout, 10) || 5000);
      const buf = parseModbusReadResponse(resp);
      if (buf.length < range.count * 2) {
        logger.warn(`[bmsWired] ${device.name}: short buffer at range ${range.start} (expected ${range.count} regs, got ${buf.length / 2})`);
      }
      const leSwap = profile.byte_order === 'le';
      for (let i = 0; i < range.count && i * 2 < buf.length; i++) {
        let v = buf.readUInt16BE(i * 2);
        if (leSwap) v = ((v & 0xFF) << 8) | (v >> 8);
        registerData[range.start + i] = v;
      }
    }

    const now = Math.floor(Date.now() / 1000);
    let writeCount = 0;
    const decoded = decodeProfileRegisters(profile, registerData);
    for (const m of profile.metrics) {
      const key = m.field || m.name;
      if (decoded[key] === undefined) continue;
      const value = decoded[key];
      const metricName = `bms_${device.name}_${key}`.replace(/[^a-zA-Z0-9_]/g, '_');
      const unit = m.unit || unitOfBmsKey(key) || undefined;   // the profile's own unit first
      queueMetricValue(metricName, value, now, unit);
      writeCount++;
      const wiredMappings = device.mappings || {};
      if (wiredMappings[key]) queueMetricValue(wiredMappings[key], value, now, unit);
    }
    logger.info(`BMS-wired poll ${device.name} (unit ${unitId}): ${writeCount} metrics`);
  } finally {
    await closeSerialPort(port);
  }
}

/**
 * Poll every enabled WIRED BMS device (transport === 'wired') and write its
 * metrics as bms_<deviceName>_<field>. On any per-device failure, the device is
 * logged and SKIPPED — the loop never throws. Each battery is read on its own interval
 * (bmsInterval.js). Bank aggregation is NOT done here; that stays central in bms.js.
 */
const due = createDueTracker();   // when each battery was last tried
const written = new Map();        // battery → what was last saved of the readings that hardly ever change (record: 'on_change')

async function pollBmsWired({ dueOnly = false } = {}) {
  if (bmsWiredPollingActive) {
    (dueOnly ? logger.debug : logger.warn)('BMS-wired poll skipped — previous cycle still running');
    return;
  }
  bmsWiredPollingActive = true;
  try {
    let devices;
    try {
      devices = JSON.parse(getConfig('bms_devices') || '[]');
    } catch (e) {
      logger.error(`BMS-wired: failed to parse bms_devices config: ${e.message}`);
      return;
    }
    if (!devices.length) return;

    for (const device of devices) {
      if (!databaseWork.isCurrent()) return;
      if (!device.enabled || device.transport !== 'wired') continue;
      // From the tick, only the batteries whose own read interval has passed.
      if (dueOnly && !due.isDue(device)) continue;
      if (!device.serial_path) {
        logger.warn(`BMS-wired ${device.name}: no serial_path set — skipping`);
        continue;
      }
      due.mark(device);   // the attempt counts, so a failing battery waits its interval too
      const profile = availableProfiles.get(device.profile);
      if (!profile) {
        logger.error(`BMS-wired ${device.name}: profile '${device.profile}' not found, so it is not read. Choose another in Settings`);
        continue;
      }
      // Devices on one serial port or RS485 bus are read in turn: one that
      // doesn't answer is tried less often so its timeouts don't hold up the rest.
      if (backoff.skip(device.name)) continue;
      try {
        await onPort(device, () => pollWiredDevice(device, profile));
        if (!databaseWork.isCurrent()) return;
        backoff.record(device.name, true);
      } catch (err) {
        if (!databaseWork.isCurrent()) return;
        backoff.record(device.name, false);
        logger.error(`BMS-wired poll error for ${device.name}: ${err.message}`);
      }
    }
  } finally {
    bmsWiredPollingActive = false;
  }
}

// ── Test / Fields (for the BMS-wired API routes) ───────────────────────

/**
 * Open a one-off test connection to a wired BMS device and read its registers
 * WITHOUT writing anything to the DB. Performs the same FC 0x03 reads and
 * register transforms as pollWiredDevice, then returns a flat
 * { <field>: value, ... } object (m.field preferred, else m.name).
 *
 * The device object mirrors the wired BMS device config:
 *   { serial_path, baud, data_bits, stop_bits, parity, modbus_unit_id,
 *     profile, timeout, name? }
 *
 * On failure it throws a clear Error (port not found / permission denied /
 * no response from unit N / short buffer). It DOES NOT swallow — the caller
 * (route) catches and surfaces the message.
 * @param {object} device — wired BMS device config (see body shape above)
 * @returns {Promise<object>} { <field>: value, ... }
 */
const testBmsWiredConnection = device => onPort(device, () => readOnce(device));

async function readOnce(device) {
  const profile = loadProfileById(device.profile);
  if (!profile) throw new Error(`Profile '${device.profile}' not found`);

  let port;
  try {
    port = await openSerialPort(device, profile);
  } catch (err) {
    const msg = err.message || String(err);
    if (/(EACCES|permission denied|dialout)/i.test(msg)) {
      throw new Error(`Serial permission denied — add user to dialout group (port ${device.serial_path || 'unknown'})`);
    }
    if (/(ENOENT|not found)/i.test(msg)) {
      throw new Error(`Port not found: ${device.serial_path || 'unknown'}`);
    }
    throw err;
  }

  try {
    const framed = FRAMED_READERS[profile.protocol];
    if (framed) return await framed(port, device);
    const unitId = device.modbus_unit_id || profile.default_unit_id || 5;
    const ranges = buildPollRanges(profile.metrics);
    if (!ranges.length) throw new Error('No poll ranges defined in profile');
    const registerData = {};

    for (const range of ranges) {
      databaseWork.assertCurrent();
      const frame = buildModbusReadRequest(unitId, 0x03, range.start, range.count);
      let resp;
      try {
        resp = await readModbusRtuFrame(port, frame, parseInt(device.timeout, 10) || 5000);
      } catch (err) {
        if (err.message === 'Modbus-RTU read timeout') {
          throw new Error(`No response from unit ${unitId}`);
        }
        throw err;
      }
      const buf = parseModbusReadResponse(resp);
      if (buf.length < range.count * 2) {
        throw new Error(`Short buffer at range ${range.start} (expected ${range.count} regs, got ${buf.length / 2})`);
      }
      const leSwap = profile.byte_order === 'le';
      for (let i = 0; i < range.count && i * 2 < buf.length; i++) {
        let v = buf.readUInt16BE(i * 2);
        if (leSwap) v = ((v & 0xFF) << 8) | (v >> 8);
        registerData[range.start + i] = v;
      }
    }

    return decodeProfileRegisters(profile, registerData);
  } finally {
    await closeSerialPort(port);
  }
}

/**
 * Return the metric descriptors for a wired BMS profile without opening any
 * serial port. Used by the front-end to render test rows.
 * @param {string} profileId — profile id (filename without .json)
 * @returns {Promise<Array<{field: string, label: string, unit: string}>>}
 */
async function getBmsWiredFields(profileId) {
  const profile = loadProfileById(profileId);
  if (!profile) return [];
  return (profile.metrics || []).map(m => ({
    field: m.field || m.name,
    label: m.label || m.name,
    unit: m.unit || '',
  }));
}

// ── Module Lifecycle API (mirror bms.js) ─────────────────────────────────

function startBmsWiredPolling() {
  if (bmsWiredPollInterval) clearInterval(bmsWiredPollInterval);
  loadBmsWiredProfiles();
  backoff.reset();
  due.reset();
  logger.info(`BMS-wired polling started: each battery on its own interval (default ${parseInt(getConfig('bms_poll_interval'), 10) || 30}s)`);
  const run = () => pollBmsWired({ dueOnly: true }).catch(err => logger.error('BMS-wired poll failed:', err.message));
  bmsWiredPollInterval = setInterval(run, TICK_S * 1000);
  run(); // immediate first run: every battery is due
}

function restartBmsWiredPolling() {
  startBmsWiredPolling();
}

function stopBmsWiredPolling() {
  if (bmsWiredPollInterval) {
    clearInterval(bmsWiredPollInterval);
    bmsWiredPollInterval = null;
  }
  // An in-flight serial operation retains exclusion until it settles.
}

// Load profiles eagerly so the map is available before the first poll.
loadBmsWiredProfiles();

module.exports = {
  startBmsWiredPolling,
  restartBmsWiredPolling,
  stopBmsWiredPolling,
  pollBmsWired,
  loadBmsWiredProfiles,
  testBmsWiredConnection,
  getBmsWiredFields,
  withRegisterClient,
  getProfileById: loadProfileById,
  decodeProfileRegisters,
  // Framed-protocol readers (JBD / JK) — exported for tests with a fake port.
  _readers: { readFramed, readJbd, readJk, readPace, readJkModbus, readJkCan, jkClient },
};
