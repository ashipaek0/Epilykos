/**
 * Serial (RS232 / RS485) devices: Settings > Sources > RS232.
 *
 * Each device uses a profile from profiles/rs232/, and the profile's `protocol` says how it is read:
 *
 *   ASCII query and reply   Voltronic / Axpert (QPIGS...) and Phocos: send each command with its CRC, accept a
 *                           reply only when its CRC checks out, split it into fields
 *   binary                  SolaX AA55, through a decoder in modules/rs232-decoders/
 *   modbus-rtu              read register ranges (function 03)
 *   vedirect-streaming      Victron VE.Direct: the device talks on its own; the port stays open and every complete
 *                           block of lines is saved
 *
 * With mappings ({ metric name: field key }) only the mapped fields are saved, under those names; without, every
 * field is saved under the profile's names. A device that keeps failing is tried less often, never dropped.
 */
const fs = require('fs');
const path = require('path');
const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const { defaultSerialPath } = require('./serialDefaults');
const { getConfig, queueMetricValue } = require('./database');
const phocosAscii = require('./rs232-decoders/phocos-ascii');
const voltronicAscii = require('./rs232-decoders/voltronic-ascii');
const { logger } = require('./logger');
const databaseWork = require('./databaseWork');
const { createBackoff } = require('./pollBackoff');
const { PollResult } = require('./pollResult');
const { buildModbusReadRequest, buildPollRanges, parseModbusReadResponse, frameByteCount } = require('./modbus-frame');

const backoff = createBackoff('RS232');

// Filled by loadRs232Profiles(). It is exported, so it is emptied and refilled in place rather than replaced.
let availableProfiles = [];

// Streaming connections: device_name → { port, parser, device, profile }
const streamingConnections = new Map();

// Per-device consecutive failure counters
const failCounts = new Map();

// How long to wait for a reply. Fixed numbers on purpose: a time-out taken from the settings could be set huge and
// tie up the poll (code scanning flags it as CWE-400).
const QUERY_TIMEOUT_MS = 3000;
const MODBUS_RT_TIMEOUT_MS = 5000;

// Voltronic and Phocos replies carry a CRC. For them a reply is used only when it is whole and its CRC checks out:
// what is left in the port is cleared before each command, a reply cut off by the time-out is not read, and a command
// that gets no good reply is asked once more. A USB-serial adapter can glitch the line when the port opens, so the
// first command waits a moment.
const CHECKED_ASCII = new Set(['phocos-ascii', 'voltronic-qpigs']);
const SETTLE_AFTER_OPEN_MS = 200;
const RETRY_PAUSE_MS = 300;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// Some Voltronic units (clones, old firmware) send replies without a CRC. A port is read that way only once it has
// sent NO_CRC_AFTER of them in a row, each one line of plain text, and none with a CRC in between; from then on until
// a restart. The Settings test and baud detection read such a reply at once, since they store nothing.
const NO_CRC_AFTER = 3;
const noCrcPorts = new Map();   // serial path → { strikes, plain }
function noCrcState(key) {
  if (!noCrcPorts.has(key)) noCrcPorts.set(key, { strikes: 0, plain: false });
  return noCrcPorts.get(key);
}
/** Whether replies without a CRC are read from this serial path. */
const readsWithoutCrc = key => !!(key && noCrcPorts.get(key) && noCrcPorts.get(key).plain);

/** Reads every profile in profiles/rs232/ (made on first start if missing). */
function loadRs232Profiles() {
  const profilesDir = path.join(__dirname, '../profiles/rs232');
  if (!fs.existsSync(profilesDir)) {
    fs.mkdirSync(profilesDir, { recursive: true });
    return;
  }
  const files = fs.readdirSync(profilesDir).filter(f => f.endsWith('.json'));
  availableProfiles.length = 0;
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(profilesDir, file), 'utf8');
      const profile = JSON.parse(raw);
      availableProfiles.push({
        id: file.replace('.json', ''),
        name: profile.name || file,
        protocol: profile.protocol || 'unknown',
        description: profile.description || null,
        transport: profile.transport || 'rs232',
        defaults: profile.defaults || { baud: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
        commands: profile.commands || [],
        fields: profile.fields || [],
        metrics: profile.metrics || [],
        byte_order: profile.byte_order || null,
        default_unit_id: profile.default_unit_id || null,
        decoder: profile.decoder || null,
        frame_format: profile.frame_format || null,
        call_order: profile.call_order || null,
        profile_file: profile.profile_file || null,
        placeholder: profile.placeholder === true,
      });
    } catch (e) {
      logger.error(`Failed to parse RS232 profile ${file}:`, e.message);
    }
  }
  logger.info(`Loaded ${availableProfiles.length} RS232 profile(s).`);

  // Once all are loaded: profiles that borrow another's commands get them.
  resolveAliases();
}

/** A profile with `profile_file` uses that profile's commands and fields (the same protocol under another name). */
function resolveAliases() {
  for (const profile of availableProfiles) {
    if (profile.profile_file) {
      const targetId = profile.profile_file.replace('.json', '');
      const target = availableProfiles.find(p => p.id === targetId);
      if (target && target !== profile) {
        profile.commands = target.commands;
        profile.fields = target.fields;
        profile.frame_format = target.frame_format;
        profile.call_order = target.call_order;
        profile.decoder = profile.decoder || target.decoder;
      }
    }
  }
}

// ── Serial Port Helpers ─────────────────────────────────────────────────

/** The port settings a device was saved with (9600 8N1 when it has none). */
function serialOptions(device) {
  return {
    path: device.serial_path || defaultSerialPath(),
    baudRate: parseInt(device.baud) || 9600,
    dataBits: parseInt(device.data_bits) || 8,
    stopBits: parseInt(device.stop_bits) || 1,
    parity: device.parity || 'none',
  };
}

/** Opens a device's port, with a plain explanation for the two usual failures (permissions, unplugged). */
async function openSerialPort(device) {
  return new Promise((resolve, reject) => {
    const port = new SerialPort({ ...serialOptions(device), autoOpen: false });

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

async function closeSerialPort(port) {
  return new Promise(resolve => {
    if (!port || !port.isOpen) return resolve();
    port.close(() => resolve());
  });
}

// ── Default Frame Detection ─────────────────────────────────────────────

/** Whether `buffer` holds a whole reply yet, for the protocols that don't bring their own check. */
function defaultFrameDetect(buffer, profile) {
  if (buffer.length < 4) return false;
  // Phocos ASCII: "(" … CRC CR, complete only when the CRC checks out
  if (profile.protocol === 'phocos-ascii') return phocosAscii.isCompleteFrame(buffer);
  // Voltronic / Axpert: "(" … CRC CR, possibly after stray bytes; complete only when the CRC checks out
  if (profile.protocol === 'voltronic-qpigs') return voltronicAscii.isCompleteFrame(buffer);
  // Other Voltronic-style ASCII: response ends with \r
  if (profile.protocol === 'voltronic-ascii') {
    const text = buffer.toString('utf8');
    return text.endsWith('\r');
  }
  // SolaX AA55 binary: frame[2] contains total length
  if (profile.protocol === 'solax-aa55' && buffer.length >= 3) {
    return buffer.length >= buffer[2] + 3; // header(2) + size(1) + payload + checksum(2)
  }
  // Modbus RTU: total frame len = 3 + byteCount(buf[2]) + 2
  if (profile.protocol === 'modbus-rtu' && buffer.length >= 3) {
    return buffer.length >= frameByteCount(buffer);
  }
  return false;
}

// ── Query/Response Cycle (Poll-Based Protocols) ─────────────────────────

/** Drops whatever is waiting in the port (a late reply, noise), so it can't be read as part of the next reply. */
function clearPort(port) {
  return new Promise(resolve => {
    if (!port || typeof port.flush !== 'function') return resolve();
    try { port.flush(() => resolve()); } catch (_) { resolve(); }
  });
}

/**
 * Sends one query and collects the reply until it is complete. Each chunk that arrives restarts the wait. On a
 * time-out, whatever arrived is returned (an error only if nothing did), except for replies that carry a CRC
 * (CHECKED_ASCII): a cut-off one is an error, never data. Those ports are cleared before the query goes out.
 * `timeoutMs` is ignored: the wait is always QUERY_TIMEOUT_MS (see above).
 *
 * Voltronic replies without a CRC (see NO_CRC_AFTER): `key` is the serial path the port's history is kept under, and
 * `trial` takes such a reply at once (a one-off read that stores nothing). A port that is read that way gets its reply
 * as soon as the CR arrives; until then, such a reply only counts towards switching over.
 */
async function queryDevice(port, query, profile, timeoutMs = 3000, { key = null, trial = false } = {}) {
  const safeTimeout = QUERY_TIMEOUT_MS;
  const checked = CHECKED_ASCII.has(profile.protocol);
  const voltronic = profile.protocol === 'voltronic-qpigs' && !profile.isCompleteFrame;
  const plainOk = voltronic && (trial || readsWithoutCrc(key));
  if (checked) await clearPort(port);
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      port.removeAllListeners('data');
      if (buffer.length > 0 && !checked) {
        resolve(buffer); // return partial buffer on timeout
      } else if (buffer.length > 0 && voltronic && key && voltronicAscii.plainFrameStart(buffer) !== -1) {
        // A whole line of text, but no CRC: one more towards reading this port without one.
        const state = noCrcState(key);
        state.strikes++;
        if (state.strikes >= NO_CRC_AFTER) {
          state.plain = true;
          logger.warn(`RS232 ${key}: the inverter sends its replies without a checksum (CRC), so they are now read without one. ` +
            'A damaged reply from a bad cable or adapter can no longer be told from a good one: if readings jump about, check the cable.');
          resolve(buffer);
        } else {
          const err = new Error(`RS232 reply had no CRC (${state.strikes} of ${NO_CRC_AFTER} before reading such replies)`);
          err.code = 'VOLTRONIC_NO_CRC';
          reject(err);
        }
      } else if (buffer.length > 0) {
        if (voltronic && key) noCrcState(key).strikes = 0;
        reject(new Error(`RS232 reply incomplete or its CRC did not match (${buffer.length} bytes)`));
      } else {
        reject(new Error('RS232 read timeout'));
      }
    }, safeTimeout);

    port.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const detectFn = profile.isCompleteFrame || defaultFrameDetect;
      const done = detectFn(buffer, profile) || (plainOk && voltronicAscii.plainFrameStart(buffer) !== -1);
      if (done && voltronic && key && voltronicAscii.isCompleteFrame(buffer) && !readsWithoutCrc(key)) noCrcState(key).strikes = 0;
      if (done) {
        clearTimeout(timer);
        port.removeAllListeners('data');
        resolve(buffer);
      } else {
        timer.refresh();
      }
    });

    port.write(query, err => {
      if (err) {
        clearTimeout(timer);
        port.removeAllListeners('data');
        reject(err);
      }
    });
  });
}

// ── Decoder Implementations ─────────────────────────────────────────────

/**
 * What one reply token becomes for a field. Plain fields are numbers (parseFloat × scale).
 * Derived fields point at a token with `source` (the field's own `index` stays its
 * unique mapping key) and may use: `strip` (drop a leading label), `slice`
 * ([from, to) of the token), `bit` (the character of a status string such as
 * "00010110", counted from the right as b0; `invert` flips it), `lookup`
 * (token → label), `char` (like `bit`, but counted from the left as 0, for a warning string such as Voltronic's
 * QPIWS "a0a1…a35"), `rest` (every token from `source` on, joined), `datetime` (YYYYMMDDHHMMSS →
 * "YYYY-MM-DD HH:MM:SS") and `type: 'text'`. Returns undefined when there is no value.
 */
function decodeAsciiResponse(buffer, cmd, mappings) {
  function fieldValue(fieldDef, token) {
    let t = token;
    if (fieldDef.strip && t.startsWith(fieldDef.strip)) t = t.slice(fieldDef.strip.length);
    if (Array.isArray(fieldDef.slice)) t = t.slice(fieldDef.slice[0], fieldDef.slice[1]);
    if (fieldDef.datetime) {
      const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(t);
      return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : undefined;
    }
    if (fieldDef.bit !== undefined || fieldDef.char !== undefined) {
      const ch = fieldDef.char !== undefined ? t[fieldDef.char] : t[t.length - 1 - fieldDef.bit];
      if (ch !== '0' && ch !== '1') return undefined;
      return (ch === '1') !== (fieldDef.invert === true) ? 1 : 0;
    }
    if (fieldDef.lookup) {
      if (fieldDef.lookup[t] !== undefined) return fieldDef.lookup[t];
      return fieldDef.type === 'text' ? `Unknown (${t})` : undefined;
    }
    if (fieldDef.type === 'text') return t === '' ? undefined : t;
    let raw = parseFloat(t);
    if (isNaN(raw)) return undefined;
    if (fieldDef.scale) raw *= fieldDef.scale;
    return raw;
  }

  // The reply is one line of fields: drop its prefix (such as '('), then split on the delimiter (a tab by default).
  const text = buffer.toString('utf8').trim();
  const prefix = cmd.response?.prefix || '';
  let dataStr = text;
  if (prefix && text.startsWith(prefix)) {
    dataStr = text.slice(prefix.length);
  }
  const delimiter = cmd.response?.delimiter || '\t';
  const fields = dataStr.split(delimiter);

  // A parallel unit that is not there answers with a zero serial number: nothing to read.
  if (cmd.absentWhenZero !== undefined && /^0*$/.test((fields[cmd.absentWhenZero] || '').trim())) return {};

  const keyToMetric = reverseMappings(mappings);
  const results = {};
  for (const fieldDef of cmd.fields || []) {
    const idx = fieldDef.index;
    const src = fieldDef.source !== undefined ? fieldDef.source : idx;
    if (src >= fields.length || src < 0) continue;
    const token = fieldDef.rest ? fields.slice(src).map(t => t.trim()).filter(Boolean).join(', ') : fields[src].trim();
    const raw = fieldValue(fieldDef, token);
    if (raw === undefined) continue;
    // A field is keyed '<command>:<index>'. With mappings, only mapped fields are kept, under the mapped name.
    if (keyToMetric) {
      const key = `${cmd.name}:${idx}`;
      if (keyToMetric[key] !== undefined) results[keyToMetric[key]] = raw;
    } else {
      results[fieldDef.metric] = raw;
    }
  }
  return results;
}

/** Turns mappings ({ metric name: field key }) round, to say what each field is called; null without mappings. */
function reverseMappings(mappings) {
  if (!mappings) return null;
  const keyToMetric = {};
  for (const [metric, key] of Object.entries(mappings)) keyToMetric[key] = metric;
  return keyToMetric;
}

/**
 * One VE.Direct block ({ label: text }, such as { V: '12800', I: '-1500' }) as metrics. Millivolts and milliamps
 * become volts and amps; values are rounded to 3 decimals. With mappings, fields are keyed by their label.
 */
function decodeVedirectFrame(frame, profile, mappings) {
  const keyToMetric = reverseMappings(mappings);
  const results = {};
  for (const fieldDef of profile.fields || []) {
    const raw = frame[fieldDef.label];
    if (raw === undefined) continue;
    let val = parseFloat(raw);
    if (isNaN(val)) continue;
    if (fieldDef.scale) val *= fieldDef.scale;
    if (fieldDef.type === 'millivolt') val *= 0.001;
    if (fieldDef.type === 'milliamp') val *= 0.001;
    if (keyToMetric) {
      const key = fieldDef.label;
      if (keyToMetric[key] !== undefined) results[keyToMetric[key]] = parseFloat(val.toFixed(3));
    } else {
      const metricName = fieldDef.metric_prefix
        ? `${fieldDef.metric_prefix}_${fieldDef.metric}`
        : fieldDef.metric;
      results[metricName] = parseFloat(val.toFixed(3));
    }
  }
  return results;
}

// ── Dispatch to decoder based on profile ────────────────────────────────

/** A profile's own decoder, from modules/rs232-decoders/ (the profile names the file). */
function decoderOf(profile) {
  return require(path.join(__dirname, 'rs232-decoders', profile.decoder));
}

/** A reply as { metric: value }, decoded the way the profile's protocol needs. */
function decodeResponse(rawResponse, cmd, profile, mappings, { allowPlain = false } = {}) {
  if (profile.protocol === 'vedirect-streaming') {
    return decodeVedirectFrame(rawResponse, profile, mappings);
  }
  // Binary protocols (SolaX AA55) use a custom decoder
  if (profile.decoder) {
    try {
      return decoderOf(profile).decodeResponse(rawResponse, cmd, profile, mappings);
    } catch (err) {
      logger.error(`RS232 decoder '${profile.decoder}' error:`, err.message);
      return {};
    }
  }
  // Phocos and Voltronic: check the CRC, then read the fields like any other ASCII reply
  if (profile.protocol === 'phocos-ascii') {
    return decodeAsciiResponse(Buffer.from('(' + phocosAscii.unwrap(rawResponse) + '\r'), cmd, mappings);
  }
  if (profile.protocol === 'voltronic-qpigs') {
    return decodeAsciiResponse(Buffer.from('(' + voltronicAscii.unwrap(rawResponse, { allowPlain }) + '\r'), cmd, mappings);
  }
  // Default: ASCII field-index decoder (Voltronic, Infinisolar, etc.)
  return decodeAsciiResponse(rawResponse, cmd, mappings);
}

/** The bytes to send for a command (an empty buffer means nothing to send). */
function encodeQuery(cmd, device, profile) {
  if (profile.protocol === 'solax-aa55' && profile.decoder) {
    try {
      return decoderOf(profile).encodeQuery(cmd, profile);
    } catch (err) {
      logger.error(`RS232 encoder '${profile.decoder}' error:`, err.message);
      return Buffer.alloc(0);
    }
  }
  if (profile.protocol === 'phocos-ascii') return phocosAscii.encodeQuery(cmd);
  // Voltronic / Axpert: the command, its CRC and CR (a trailing CR or LF in the profile's query is dropped)
  if (profile.protocol === 'voltronic-qpigs') return voltronicAscii.encodeQuery(cmd);
  // Default: send command string as-is
  return Buffer.from(cmd.query || '');
}

// ── Computed fields ─────────────────────────────────────────────────────

/**
 * Fields a profile works out from the others, for a value the device does not report (Phocos Any-Grid has no AC
 * input power): a command with `computed: true` and no query, whose fields each have `terms`, signed products of other
 * fields of the same poll by their profile name: { sign: 1 | -1, of: ['battery_voltage', 'battery_charge_current'] }.
 * A computed field can use the ones above it. It is mapped like any other field (`<command>:<index>`), and works from
 * every reading of the poll, mapped or not. A field whose inputs are not all there is left out.
 * @param {object} profile
 * @param {Record<string, number>} raw profile field name → value, from every reply of this poll
 * @param {Record<string, string>|null} mappings metric name → `<command>:<index>`, or null for the profile's names
 * @returns {Record<string, number>} metric name → value
 */
function computeFields(profile, raw, mappings) {
  const out = {};
  const values = { ...raw };
  const keyToMetric = mappings ? Object.fromEntries(Object.entries(mappings).map(([metric, key]) => [key, metric])) : null;
  for (const cmd of profile.commands || []) {
    if (!cmd.computed) continue;
    for (const f of cmd.fields || []) {
      if (!Array.isArray(f.terms) || !f.terms.length) continue;
      let total = 0, ok = true;
      for (const term of f.terms) {
        const factors = (term.of || []).map(name => values[name]);
        if (!factors.length || !factors.every(v => typeof v === 'number' && Number.isFinite(v))) { ok = false; break; }
        total += (term.sign === -1 ? -1 : 1) * factors.reduce((a, b) => a * b, 1);
      }
      if (!ok) continue;
      const value = Math.round(total * 10) / 10;
      values[f.metric] = value;
      const metric = keyToMetric ? keyToMetric[`${cmd.name}:${f.index}`] : f.metric;
      if (metric !== undefined) out[metric] = value;
    }
  }
  return out;
}

// ── Poll Orchestration ──────────────────────────────────────────────────

/** One poll of every enabled RS232 device, one after another. */
async function pollRs232() {
  const result = new PollResult();
  const devices = JSON.parse(getConfig('rs232_devices') || '[]');
  if (!devices.length) return result;

  for (const device of devices) {
    if (!device.enabled) continue;

    // A device that keeps failing is tried less often, never dropped: it used
    // to stop being polled after 10 failures until the app restarted, so a
    // cable unplugged for a few minutes lost the device for good.
    if (backoff.skip(device.name)) continue;

    const profile = availableProfiles.find(p => p.id === device.profile);
    if (!profile) {
      result.fail(new Error(`RS232 profile '${device.profile}' not found`));
      logger.error(`RS232 profile '${device.profile}' not found`);
      continue;
    }

    try {
      if (profile.protocol === 'vedirect-streaming') {
        await pollStreamingDevice(device, profile);
        // Opening a stream is asynchronous; it is not a successful read yet.
        if (!streamingConnections.get(device.name)?.port.isOpen) {
          result.fail(new Error(`RS232 stream '${device.name}' is not open`));
          continue;
        }
      } else if (profile.protocol === 'modbus-rtu') {
        await pollModbusRtuDevice(device, profile);
      } else {
        await pollQueryDevice(device, profile);
      }
      failCounts.set(device.name, 0);
      backoff.record(device.name, true);
      result.success();
    } catch (err) {
      result.fail(err);
      backoff.record(device.name, false);
      handlePollError(device, err);
    }
  }
  return result;
}

// How many times each query device has been polled, and each command's
// back-off, for commands that need asking only now and then (`every`:
// settings and ratings change rarely) or that may not be there (`optional`).
const pollCounts = new Map();
const commandStates = new Map();   // "device|command" → { until }

/**
 * Is this command due on the Nth poll (0 first)?
 *  - `every: 20` asks on the 1st, 21st, 41st … poll.
 *  - `optional` commands (a unit that is not there, a query an older firmware
 *    does not answer) wait out their back-off, and a device that maps fields
 *    asks only the optional commands it has mapped something from.
 */
function commandDue(cmd, count, state = {}, mappings = null) {
  const every = Number(cmd && cmd.every);
  if (every > 1 && count % every !== 0) return false;
  if (cmd && cmd.optional) {
    if (state.until !== undefined && count < state.until) return false;
    if (mappings && !Object.values(mappings).some(key => typeof key === 'string' && key.startsWith(cmd.name + ':'))) return false;
  }
  return true;
}

/** An optional command failed, or its unit is absent: do not ask again for a while (`retry_every` polls, default 20). */
function backOff(cmd, count, state) {
  state.until = count + (Number(cmd.retry_every) > 0 ? Number(cmd.retry_every) : 20);
}

/** Query-and-reply devices: sends each command that is due, in the profile's order, and saves what came back. */
async function pollQueryDevice(device, profile) {
  const port = await openSerialPort(device);
  const checked = CHECKED_ASCII.has(profile.protocol);
  try {
    if (checked) { await pause(SETTLE_AFTER_OPEN_MS); await clearPort(port); }   // a USB-serial adapter can glitch the line on open
    const results = {};
    const hasComputed = (profile.commands || []).some(c => c.computed);
    const raw = {};   // profile field name → value, every reply of this poll (computed fields work from these)
    const count = pollCounts.get(device.name) || 0;
    pollCounts.set(device.name, count + 1);

    const order = profile.call_order || profile.commands.map(c => c.name);
    for (const cmdName of order) {
      const cmd = profile.commands.find(c => c.name === cmdName);
      if (!cmd) continue;
      const stateKey = `${device.name}|${cmd.name}`;
      const state = commandStates.get(stateKey) || {};
      commandStates.set(stateKey, state);
      if (cmd.computed) continue;   // worked out below, from the replies
      if (!commandDue(cmd, count, state, device.mappings)) continue;
      const queryBuffer = encodeQuery(cmd, device, profile);
      if (queryBuffer.length === 0) continue;
      let parsed;
      try {
        // A reply with a CRC that doesn't come, or doesn't check out, is asked for once more (not a NAK: the inverter
        // answered, and would answer the same again).
        const key = device.serial_path;
        const ask = async () => {
          const rawResponse = await queryDevice(port, queryBuffer, profile, parseInt(device.timeout) || 5000, { key });
          return { rawResponse, value: decodeResponse(rawResponse, cmd, profile, device.mappings, { allowPlain: readsWithoutCrc(key) }) };
        };
        let got;
        try { got = await ask(); } catch (err) {
          if (!checked || err.code === 'VOLTRONIC_NAK') throw err;
          logger.debug(`RS232 ${device.name}: ${cmd.name} ${err.message}; asking again`);
          await pause(RETRY_PAUSE_MS);
          got = await ask();
        }
        const rawResponse = got.rawResponse;
        parsed = got.value;
        // Computed fields need the profile's names for every field, mapped or not.
        if (hasComputed) Object.assign(raw, decodeResponse(rawResponse, cmd, profile, null, { allowPlain: readsWithoutCrc(device.serial_path) }));
      } catch (err) {
        if (!cmd.optional) throw err;
        backOff(cmd, count, state);
        logger.debug(`RS232 ${device.name}: optional ${cmd.name} not answered (${err.message}); asking again in ${cmd.retry_every || 20} polls`);
        continue;
      }
      // A unit that is not there answers with a zero serial number: its readings are not data.
      if (cmd.absentWhenZero !== undefined && !Object.keys(parsed).length) backOff(cmd, count, state);
      Object.assign(results, parsed);
    }
    if (hasComputed) Object.assign(results, computeFields(profile, raw, device.mappings));

    const now = Math.floor(Date.now() / 1000);
    for (const [metric, value] of Object.entries(results)) {
      queueMetricValue(metric, value, now);
    }
    logger.info(`RS232 poll ${device.name}: ${Object.keys(results).length} metrics`);
  } finally {
    await closeSerialPort(port);
  }
}

// ── Modbus-RTU Register Poll (Profile protocol 'modbus-rtu') ───────────────

/**
 * Write a Modbus-RTU frame to the port and read a single complete response frame.
 * Uses frameByteCount() to detect the full frame (3 + byteCount + 2).
 * @param {import('serialport').SerialPort} port
 * @param {Buffer} frame — a complete request frame (incl. CRC)
 * @param {number} timeoutMs
 * @returns {Promise<Buffer>} the complete response frame
 */
async function readModbusRtuFrame(port, frame, timeoutMs = 5000) {
  // `timeoutMs` is ignored: the wait is always MODBUS_RT_TIMEOUT_MS (see QUERY_TIMEOUT_MS above).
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

/**
 * Reads one range of registers into `registerData` ({ address: 16-bit word }). Words are big-endian on the wire; a
 * profile with byte_order 'le' has each word's bytes swapped.
 */
async function readRegisterRange(port, device, profile, unitId, range, registerData) {
  const frame = buildModbusReadRequest(unitId, 0x03, range.start, range.count);
  const resp = await readModbusRtuFrame(port, frame, parseInt(device.timeout) || 5000);
  const buf = parseModbusReadResponse(resp);
  const swapBytes = profile.byte_order === 'le';
  for (let i = 0; i < range.count && i * 2 < buf.length; i++) {
    let v = buf.readUInt16BE(i * 2);
    if (swapBytes) v = ((v & 0xFF) << 8) | (v >> 8);
    registerData[range.start + i] = v;
  }
  return buf;
}

/**
 * Poll a Modbus-RTU device: read each range of registers the profile's metrics need (function 03), then work out
 * each metric from its register(s): a bit, signed, 32 or 64 bits wide, times its scale.
 */
async function pollModbusRtuDevice(device, profile) {
  const port = await openSerialPort(device);
  try {
    const unitId = device.modbus_unit_id || profile.default_unit_id || 5;
    const registerData = {};
    for (const range of buildPollRanges(profile.metrics)) {
      const buf = await readRegisterRange(port, device, profile, unitId, range, registerData);
      if (buf.length < range.count * 2) {
        logger.warn(`[rs232] ${device.name}: short buffer at range ${range.start} (expected ${range.count} regs, got ${buf.length / 2})`);
      }
    }

    const metrics = {};
    const units = {};
    const prefix = device.prefix || '';
    const regToMetric = reverseMappings(device.mappings || null);

    for (const m of profile.metrics) {
      const addr = parseInt(m.register, 16);
      let raw = registerData[addr];
      if (raw === undefined) continue;

      let metricName;
      if (regToMetric) {
        const key = m.register;
        if (regToMetric[key] !== undefined) metricName = regToMetric[key];
        else continue;
      } else {
        metricName = prefix + m.name;
      }

      if (m.bit !== undefined) raw = (raw >> m.bit) & 1;
      if (m.type === 'int16') raw = raw > 0x7FFF ? raw - 0x10000 : raw;
      if (m.type === 'uint32' || m.type === 'int32') {
        // Two registers; most significant first unless word_order says 'lsb_first'.
        const lo = m.word_order === 'lsb_first' ? addr : addr + 1;
        const hi = m.word_order === 'lsb_first' ? addr + 1 : addr;
        raw = ((registerData[hi] || 0) << 16) | (registerData[lo] || 0);
        if (m.type === 'int32' && raw > 0x7FFFFFFF) raw -= 0x100000000;
      }
      if (m.type === 'uint64') {
        // Four registers, least significant first.
        raw = ((registerData[addr + 3] || 0) * 0x1000000000000)
            + ((registerData[addr + 2] || 0) * 0x100000000)
            + ((registerData[addr + 1] || 0) << 16)
            + (registerData[addr] || 0);
      }

      const value = parseFloat((raw * (m.scale || 1)).toFixed(4));
      metrics[metricName] = value;
      if (m.unit) units[metricName] = m.unit;
    }

    const now = Math.floor(Date.now() / 1000);
    for (const [name, val] of Object.entries(metrics)) queueMetricValue(name, val, now);
    logger.info(`RS232 Modbus-RTU poll ${device.name}: ${Object.keys(metrics).length} metrics`);
  } finally {
    await closeSerialPort(port);
  }
}

// ── Streaming Protocol Handling (Victron VE.Direct) ─────────────────────

// A VE.Direct device sends a block of 'LABEL<tab>value' lines every second, ending with a 'Checksum' line. Its
// port stays open; the poller only reopens it when it closed. After an error it is retried 3 times, 10 s apart.
const streamingSetupInProgress = new Set();
const streamingRetries = new Map();
const streamingRetryTimers = new Map();
let streamingGeneration = 0;   // bumped at shutdown, so callbacks from older connections do nothing
const MAX_STREAMING_RETRIES = 3;

/** Opens a VE.Direct port and saves every complete block it sends. */
function setupStreamingConnection(device, profile) {
  if (!databaseWork.isCurrent() || streamingSetupInProgress.has(device.name)) return;
  teardownStreamingConnection(device.name);
  streamingSetupInProgress.add(device.name);

  const port = new SerialPort({
    path: device.serial_path,
    baudRate: parseInt(device.baud) || 19200,
    dataBits: 8, stopBits: 1, parity: 'none',
  });

  const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));
  let currentFrame = {};
  const generation = streamingGeneration;
  const connection = { port, parser, device, profile };
  // Whether this is still the device's connection (not one replaced, shut down, or from before a restore).
  const active = () => generation === streamingGeneration
    && streamingConnections.get(device.name) === connection
    && databaseWork.isCurrent();

  parser.on('data', line => {
    if (!active()) return;
    line = line.trim();
    if (!line) return;

    const [key, ...valParts] = line.split('\t');
    const value = valParts.join('\t');

    if (key === 'Checksum') {
      const metrics = decodeVedirectFrame(currentFrame, profile, device.mappings);
      if (Object.keys(metrics).length > 0) {
        const now = Math.floor(Date.now() / 1000);
        for (const [metric, val] of Object.entries(metrics)) {
          queueMetricValue(metric, val, now);
        }
      }
      currentFrame = {};
    } else {
      currentFrame[key] = value;
    }
  });

  port.on('error', err => {
    if (!active()) return;
    logger.error(`RS232 streaming ${device.name} error: ${err.message}`);
    streamingSetupInProgress.delete(device.name);
    streamingConnections.delete(device.name);
    try { port.close(); } catch (_) {}
    const retries = streamingRetries.get(device.name) || 0;
    if (retries < MAX_STREAMING_RETRIES) {
      streamingRetries.set(device.name, retries + 1);
      const timer = setTimeout(() => {
        if (streamingRetryTimers.get(device.name) !== timer) return;
        streamingRetryTimers.delete(device.name);
        if (generation !== streamingGeneration || !databaseWork.isCurrent() || streamingConnections.has(device.name)) return;
        setupStreamingConnection(device, profile);
      }, 10000);
      streamingRetryTimers.set(device.name, timer);
    } else {
      logger.error(`RS232 streaming ${device.name}: max retries (${MAX_STREAMING_RETRIES}) reached, giving up`);
    }
  });

  port.on('close', () => {
    if (!active()) return;
    streamingConnections.delete(device.name);
    streamingSetupInProgress.delete(device.name);
  });

  streamingConnections.set(device.name, connection);
}

function teardownStreamingConnection(name) {
  if (streamingRetryTimers.has(name)) {
    clearTimeout(streamingRetryTimers.get(name));
    streamingRetryTimers.delete(name);
  }
  streamingSetupInProgress.delete(name);
  const conn = streamingConnections.get(name);
  if (conn) {
    streamingConnections.delete(name);
    try { conn.port.close(); } catch (e) { /* ignore */ }
  }
}

/** The poller's part for a streaming device: (re)open its port if it isn't open. */
function pollStreamingDevice(device, profile) {
  const conn = streamingConnections.get(device.name);
  if (!conn || !conn.port.isOpen) {
    if (!streamingSetupInProgress.has(device.name)) {
      setupStreamingConnection(device, profile);
    }
  }
}

// ── Error Handling ──────────────────────────────────────────────────────

/** Logs a failed poll; louder after 3 and 5 failures in a row. */
function handlePollError(device, err) {
  const count = (failCounts.get(device.name) || 0) + 1;
  failCounts.set(device.name, count);

  if (count >= 5) {
    logger.error(`RS232 ${device.name}: ${count} consecutive failures — ${err.message}`);
  } else if (count >= 3) {
    logger.warn(`RS232 ${device.name}: ${count} consecutive failures — ${err.message}`);
  } else {
    logger.warn(`RS232 ${device.name}: poll failed — ${err.message}`);
  }
}

// ── Baud Rate Auto-Detection ────────────────────────────────────────────

/** Tries the usual speeds until the profile's first command gets a reply that decodes. */
async function detectBaudRate(serialPath, profile) {
  const FALLBACK_BAUDS = [2400, 4800, 9600, 19200, 38400, 57600, 115200];
  for (const baud of FALLBACK_BAUDS) {
    try {
      const port = await openSerialPort({
        serial_path: serialPath,
        baud,
        data_bits: profile.defaults?.dataBits || 8,
        stop_bits: profile.defaults?.stopBits || 1,
        parity: profile.defaults?.parity || 'none',
      });
      const cmd = profile.commands[0];
      if (!cmd) { await closeSerialPort(port); continue; }
      const query = encodeQuery(cmd, {}, profile);   // with its CRC, as a poll sends it
      if (!query.length) { await closeSerialPort(port); continue; }
      if (CHECKED_ASCII.has(profile.protocol)) await pause(SETTLE_AFTER_OPEN_MS);
      const response = await queryDevice(port, query, profile, 2000, { trial: true });
      await closeSerialPort(port);
      const parsed = decodeResponse(response, cmd, profile, undefined, { allowPlain: true });
      if (Object.keys(parsed).length > 0) {
        return baud;
      }
    } catch (e) { /* try next baud */ }
  }
  throw new Error('Could not auto-detect baud rate for ' + serialPath);
}

// ── Test / Port Listing ─────────────────────────────────────────────────

/** Settings' Test button: one read, in the way the profile's protocol needs. */
async function testRs232Connection(device) {
  const profile = availableProfiles.find(p => p.id === device.profile);
  if (!profile) throw new Error(`Profile '${device.profile}' not found`);

  if (profile.protocol === 'vedirect-streaming') {
    // The device talks on its own: opening the port is the test.
    const port = await openSerialPort(device);
    await new Promise(r => setTimeout(r, 2000));
    await closeSerialPort(port);
    return { success: true, message: 'Port opened successfully' };
  }

  if (profile.protocol === 'modbus-rtu') {
    const port = await openSerialPort(device);
    try {
      const unitId = device.modbus_unit_id || profile.default_unit_id || 5;
      const ranges = buildPollRanges(profile.metrics);
      if (!ranges.length) throw new Error('No poll ranges defined in profile');
      // The first range only, and single-register metrics only: enough to show the device answers.
      const registerData = {};
      await readRegisterRange(port, device, profile, unitId, ranges[0], registerData);
      const metrics = {};
      for (const m of profile.metrics) {
        const addr = parseInt(m.register, 16);
        let raw = registerData[addr];
        if (raw === undefined) continue;
        if (m.type === 'int16') raw = raw > 0x7FFF ? raw - 0x10000 : raw;
        metrics[m.name] = parseFloat((raw * (m.scale || 1)).toFixed(4));
      }
      return { success: true, metrics };
    } finally {
      await closeSerialPort(port);
    }
  }

  const port = await openSerialPort(device);
  try {
    const cmd = profile.commands[0];
    if (!cmd) throw new Error('No commands defined in profile');
    const query = encodeQuery(cmd, device, profile);
    if (CHECKED_ASCII.has(profile.protocol)) await pause(SETTLE_AFTER_OPEN_MS);   // as a poll does
    const raw = await queryDevice(port, query, profile, parseInt(device.timeout) || 5000, { trial: true });
    const parsed = decodeResponse(raw, cmd, profile, undefined, { allowPlain: true });
    // A Voltronic unit that sends no CRC: say so, since a poll then needs a few replies before it reads them.
    const noCrc = profile.protocol === 'voltronic-qpigs' && voltronicAscii.frameStart(raw) === -1;
    return { success: true, metrics: parsed, ...(noCrc ? { note: 'This inverter sends its replies without a checksum (CRC). Polling reads them after the first few, and logs a warning when it does.' } : {}) };
  } finally {
    await closeSerialPort(port);
  }
}

let lastScanError = null;   // so a scan that fails the same way every time is logged once

/** The serial ports this machine has, for the settings page's port list. */
async function getAvailablePorts() {
  try {
    const ports = await SerialPort.list();
    lastScanError = null;
    return ports.map(p => ({
      path: p.path,
      manufacturer: p.manufacturer || 'Unknown',
      vendorId: p.vendorId || '',
      productId: p.productId || '',
      friendlyName: `[${p.path}] ${p.manufacturer || 'Unknown adapter'}`,
    }));
  } catch (err) {
    if (err.message !== lastScanError) logger.warn(`RS232 port scan failed (udevadm missing?): ${err.message}`);
    lastScanError = err.message;
    return [];
  }
}

// ── Graceful Shutdown ───────────────────────────────────────────────────

async function shutdownRs232() {
  logger.info('RS232 shutdown: closing all streaming connections');
  streamingGeneration++;
  for (const timer of streamingRetryTimers.values()) clearTimeout(timer);
  streamingRetryTimers.clear();
  streamingRetries.clear();
  for (const name of [...streamingConnections.keys()]) teardownStreamingConnection(name);
  streamingSetupInProgress.clear();
  logger.info('RS232 shutdown complete');
}

// ── Restart Streaming (for settings save) ───────────────────────────────

function restartRs232Streaming() {
  const devices = JSON.parse(getConfig('rs232_devices') || '[]');
  for (const device of devices) {
    if (!device.enabled) continue;
    const profile = availableProfiles.find(p => p.id === device.profile);
    if (profile && profile.protocol === 'vedirect-streaming') {
      setupStreamingConnection(device, profile);
    }
  }
}

// ── Device actions (Controls page and automations) ──────────────────────

function getProfileById(id) {
  return availableProfiles.find(p => p.id === id) || null;
}

/**
 * Sends a command from the device's profile, with `value` filled into its template (as two hex digits). Refused
 * unless raw writes are switched on (modules/deviceControls.js).
 */
function executeRS232Action(deviceName, commandName, value) {
  const devices = JSON.parse(getConfig('rs232_devices') || '[]');
  const device = devices.find(d => d.name === deviceName);
  if (!device || !device.enabled) return { error: 'RS232 device not found or disabled' };
  // RS232 profiles list no checked settings yet: a command sent to the device is a raw write.
  const off = require('./deviceControls').writeRefusal({ raw: true });
  if (off) return { error: off };

  const profile = getProfileById(device.profile);
  const cmd = profile?.commands?.find(c => c.name === commandName);
  if (!cmd) return { error: `Command "${commandName}" not found in profile` };

  try {
    const port = new SerialPort(serialOptions(device));
    const bytes = buildWriteCommand(cmd, value);
    port.write(bytes);

    // Give the bytes time to leave before closing.
    return new Promise((resolve) => {
      setTimeout(() => {
        port.close();
        resolve({ success: true });
      }, 500);
    });
  } catch (e) {
    logger.error(`RS232 write error for ${deviceName}/${commandName}: ${e.message}`);
    return { error: e.message };
  }
}

function buildWriteCommand(cmd, value) {
  const hex = cmd.template.replace('{value}', value.toString(16).padStart(2, '0'));
  return Buffer.from(hex.replace(/\s/g, ''), 'hex');
}

/**
 * Writes bytes to a device's port as they are, then closes it. Refused unless raw writes are switched on.
 *
 * @param {string} deviceId — device name in the rs232_devices config
 * @param {string|number[]|Buffer} commandBytes — hex string like '0102' or byte array [0x01, 0x02]
 * @returns {Promise<{success: true}|{error: string}>}
 */
function executeRs232Action(deviceId, commandBytes) {
  return new Promise((resolve) => {
    try {
      const devices = JSON.parse(getConfig('rs232_devices') || '[]');
      const device = devices.find(d => d.name === deviceId);
      if (!device || !device.enabled) {
        return resolve({ error: 'RS232 device not found or disabled' });
      }
      const off = require('./deviceControls').writeRefusal({ raw: true });
      if (off) return resolve({ error: off });
      if (commandBytes === undefined || commandBytes === null || commandBytes === '') {
        return resolve({ error: 'No command bytes provided' });
      }

      let buf;
      if (Buffer.isBuffer(commandBytes)) {
        buf = commandBytes;
      } else if (Array.isArray(commandBytes)) {
        buf = Buffer.from(commandBytes);
      } else if (typeof commandBytes === 'string') {
        const hex = commandBytes.replace(/\s/g, '');
        if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
          return resolve({ error: 'Invalid hex string' });
        }
        buf = Buffer.from(hex, 'hex');
      } else {
        return resolve({ error: 'commandBytes must be a hex string, byte array, or Buffer' });
      }

      const port = new SerialPort(serialOptions(device));

      port.on('error', (err) => {
        logger.error(`RS232 raw write error for ${deviceId}: ${err.message}`);
        resolve({ error: err.message });
      });

      port.write(buf, (err) => {
        if (err) {
          logger.error(`RS232 raw write error for ${deviceId}: ${err.message}`);
          try { port.close(); } catch (e) { /* ignore */ }
          return resolve({ error: err.message });
        }
        port.close();
        resolve({ success: true });
      });
    } catch (e) {
      logger.error(`RS232 raw write error for ${deviceId}: ${e.message}`);
      resolve({ error: e.message });
    }
  });
}

// The profile-command action under a name that can't be confused with the raw-bytes one above.
const executeRs232ProfileAction = executeRS232Action;

module.exports = {
  readsWithoutCrc,
  loadRs232Profiles,
  computeFields,
  pollRs232,
  testRs232Connection,
  getAvailablePorts,
  shutdownRs232,
  restartRs232Streaming,
  detectBaudRate,
  executeRS232Action,
  executeRs232Action,
  executeRs232ProfileAction,
  getProfileById,
  commandDue,
  backOff,
  availableProfiles,   // the same array, refilled in place by loadRs232Profiles
};
