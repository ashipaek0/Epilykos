'use strict';
/**
 * Inverters read over Bluetooth GATT, such as the Phocos Any-Grid (profile protocol 'ble-gatt').
 *
 * The profile lists the device's "blocks": GATT characteristics whose bytes are little-endian 16-bit words. A poll
 * reads every block (the ones that rarely change, such as identity and ratings, only every Nth poll), and the
 * profile's fields then point into those words (modules/dongle.js).
 *
 * For the Phocos (decoder 'phocos-pswh') this also works out the model from its identity and ratings, decodes its
 * settings, and changes a setting through the Bluetooth helper (modules/ble.js). A setting can only be changed on a
 * model whose limits are known; each value is checked against those limits first.
 */
const ble = require('../ble');

const queues = new Map();              // Bluetooth address → the work queued for it
const models = new Map();              // Bluetooth address → the model read with the settings
const availableSettings = new Map();   // Bluetooth address → the settings the device reported

/** Runs `operation` once the work already queued for this device is done: one conversation with a device at a time. */
function serialized(address, operation) {
  const prior = queues.get(address) || Promise.resolve();
  const result = prior.then(operation, operation);
  const tail = result.catch(() => {});
  queues.set(address, tail);
  return result.finally(() => {
    if (queues.get(address) === tail) queues.delete(address);
  });
}

/** A block's bytes as 16-bit little-endian words. */
function wordsLE(buffer) {
  const words = [];
  for (let offset = 0; offset + 1 < buffer.length; offset += 2) words.push(buffer.readUInt16LE(offset));
  return words;
}

/** The word a reference like 'live[8]' points at (block 'live', word 8), or undefined. */
function valueAt(data, reference) {
  const match = /^([A-Za-z0-9_]+)\[(\d+)\]$/.exec(String(reference));
  if (!match || !Array.isArray(data[match[1]])) return undefined;
  return data[match[1]][Number(match[2])];
}

/** Text from a block's bytes, without trailing zero bytes and spaces. */
function bytes(raw, start, end) {
  return raw.toString('ascii', start, end).replace(/\0+$/g, '').trim();
}

/** Firmware versions, serial number and model code, and the ratings (output volts, hertz and watts, battery volts). */
function decodeIdentity(raws, profile) {
  const byId = Object.fromEntries((profile.blocks || []).map((block, index) => [block.id, raws[index]]));
  const firmware = byId.identity_firmware;
  const serialModel = byId.identity_serial;
  const rating = byId.ratings;
  const result = {};
  if (firmware) result.firmware = { firmware: bytes(firmware, 3, 11), bleFirmware: bytes(firmware, 12, 20) };
  if (serialModel) result.serial = { serial: bytes(serialModel, 0, 18), modelId: bytes(serialModel, 19, 20) };
  if (rating) {
    const rawWords = wordsLE(rating);
    result.ratings = {
      outputVoltage: rawWords[2] / 10,
      outputFrequency: rawWords[3] / 10,
      outputPower: rawWords[6],
      batteryVoltage: rawWords[7] / 10,
      rawWords
    };
  }
  return result;
}

/**
 * One poll's blocks as data: each block's words (by block id), identity and ratings, the profile's derived values
 * (sums and products of words), the raw bytes as hex, and for the Phocos its model, settings and estimates.
 * A block of the wrong length is an error, unless it is optional (then it is left out and noted).
 */
function decodeBlocks(profile, raws) {
  const data = {};
  const originalRaws = raws;
  const readDiagnostics = raws.diagnostics || [];
  const omittedBlocks = [];
  raws = raws.slice();
  (profile.blocks || []).forEach((block, index) => {
    const raw = raws[index];
    const tooShort = block.minimumLength && raw && raw.length < block.minimumLength;
    const wrongSize = block.length && raw && raw.length !== block.length;
    if (raw && (tooShort || wrongSize)) {
      if (!block.optional) throw new Error(`invalid ${block.id} payload length`);
      omittedBlocks.push({ id: block.id, reason: 'invalid payload length', length: raw.length });
      raws[index] = null;
      return;
    }
    if (!raw) return;
    data[block.id] = wordsLE(raw);
    if (block.id === 'status') data.operating_mode = raw.toString('ascii', 12, 13);   // one letter: see MODES
  });
  const identity = decodeIdentity(raws, profile);
  data.identity = { ...(identity.firmware || {}), ...(identity.serial || {}) };
  if (identity.ratings) data.ratings = identity.ratings;
  data.raw = Object.fromEntries((profile.blocks || []).map((block, index) => {
    return [block.id, originalRaws[index] ? Buffer.from(originalRaws[index]).toString('hex') : null];
  }));
  data.derived = {};
  for (const derived of profile.derived || []) {
    const refs = derived.sum || derived.product;
    if (!refs) continue;
    const values = refs.map(reference => valueAt(data, reference));
    if (!values.every(value => typeof value === 'number')) continue;
    data.derived[derived.name] = derived.sum
      ? values.reduce((sum, value) => sum + value, 0)
      : values.reduce((product, value) => product * value, 1);
  }
  if (profile.decoder === 'phocos-pswh') {
    const model = modelFrom(raws, profile.blocks);
    data.identity = { ...data.identity, model };
    data.operating_mode_label = MODES[data.operating_mode] || (data.operating_mode ? 'Unknown' : undefined);
    const settings = decodeSettings(profile, profile.blocks, raws, model);
    // The settings' values (leaving out the two bytes whose meaning isn't known).
    data.settings = Object.fromEntries(Object.entries(settings.values)
      .filter(([id]) => !['force_equalization', 'unresolved_boolean_byte_5'].includes(id))
      .map(([id, entry]) => [id, entry.value]));
    // Battery volts (in 0.01 V), charge and discharge current: net current and power, and charging power.
    const voltage = valueAt(data, 'live[8]'), charge = valueAt(data, 'live[9]'), discharge = valueAt(data, 'status[2]');
    if ([voltage, charge, discharge].every(Number.isFinite)) {
      data.derived.battery_net_current = charge - discharge;
      data.derived.battery_net_power = voltage / 100 * (charge - discharge);
      data.derived.battery_charging_power = voltage / 100 * charge;
    }
    const output = valueAt(data, 'live[5]'), pv = data.derived.pv_power;
    if ([output, pv, data.derived.battery_net_power].every(Number.isFinite)) {
      // Estimate only: ignores conversion losses. Positive is grid import.
      data.derived.estimated_grid_power = output + data.derived.battery_net_power - pv;
    }
    // The fault bytes, as they are and packed the way the app does it (which isn't confirmed to be right).
    const statusIndex = profile.blocks.findIndex(b => b.id === 'status');
    const status = raws[statusIndex];
    if (status && status.length >= 12) {
      data.fault_bytes = status.subarray(8, 12).toString('hex');
      data.app_fault_word = status.readUInt16LE(8) + (status.readUInt16LE(10) << 8);
    }
    // What the Test button shows: where the layout came from, what was read, and how sure each field is.
    data.diagnostics = {
      source: 'PhocosLink 2.1.4 static analysis',
      hardwareValidated: false,
      sampledAt: new Date().toISOString(),
      identity: data.identity,
      reads: readDiagnostics,
      omittedBlocks,
      layouts: profile.blocks.map((b, i) => ({ id: b.id, length: originalRaws[i]?.length ?? null })),
      fieldConfidence: Object.fromEntries(profile.fields.map(f => [f.name, f.confidence || 'app_confirmed'])),
      faults: {
        rawHex: data.fault_bytes ?? null,
        appPackedWord: data.app_fault_word ?? null,
        interpretation: 'unverified: app overlaps two words with an 8-bit shift',
      },
    };
  }
  return data;
}

// The operating mode letter in the status block.
const MODES = { P: 'Power on', S: 'Standby', L: 'Utility / grid', B: 'Battery / off-grid', F: 'Fault', H: 'Power saving', D: 'Shutdown', C: 'Charge', Y: 'Bypass', E: 'ECO' };

/**
 * A setting with the limits that apply to this model: its lowest and highest value, and the values the app allows
 * (charge currents in steps of 10 A, and so on). Used for what the Controls page offers and to check a change before
 * it is sent; the Bluetooth helper checks the same limits again before writing.
 * The 8 kW / 48 V model has no limits of its own in the app: it takes the 5 kW ones (80 A), which can only be
 * stricter than its real ratings, never looser.
 */
function modelSetting(setting, model) {
  const v = model.nominalVoltage;
  const currentValues = [2, ...Array.from({ length: model.watts === 6500 ? 12 : 8 }, (_, i) => (i + 1) * 10)];
  const dischargeValues = [0, ...Array.from({ length: v === 48 ? 10 : 13 }, (_, i) => 30 + i * 10)];
  const bounds = {
    max_charging_current: [2, model.watts === 6500 ? 120 : 80],
    max_utility_charging_current: [2, model.watts === 6500 ? 120 : 80],
    float_voltage: [v, v === 24 ? 32 : 64],
    boost_voltage: [v, v === 24 ? 32 : 64],
    disconnect_voltage: [v === 24 ? 18.8 : 37.5, v === 24 ? 27 : 54],
    recharge_voltage: [v === 24 ? 22 : 44, v === 24 ? 28.5 : 57],
    discharge_current: [0, v === 48 ? 120 : 150]
  }[setting.id];
  const result = { ...setting };
  if (bounds) [result.min, result.max] = bounds;
  if (['max_charging_current', 'max_utility_charging_current'].includes(setting.id)) result.allowed = currentValues;
  if (setting.id === 'discharge_current') result.allowed = dischargeValues;
  if (setting.id === 'battery_type') result.allowed = Array.from({ length: v === 24 ? 7 : 8 }, (_, i) => i);
  if (setting.id === 'output_voltage') {
    result.allowed = model.acVoltage === 120 ? [110, 120, 127] : model.acVoltage === 230 ? [220, 230, 240] : [];
  }
  return result;
}

// The names the unit's display and the app give each value.
const ENUMS = {
  input_range: { 0: 'APL', 1: 'UPS' },
  output_priority: { 0: 'USB', 1: 'SUB', 2: 'SBU' },
  charger_priority: { 1: 'Solar first (CSO)', 2: 'Solar and Utility (SNU)', 3: 'Only Solar (OSO)' },
  battery_type: { 0: 'AGM', 1: 'Flooded', 2: 'User defined', 3: 'Pylontech', 4: 'BYD', 5: 'WeCo', 6: 'MODBUS RTU RS-485', 7: 'Any-Cell' },
  output_mode: { 0: 'Single', 1: 'Parallel', 2: '3P1', 3: '3P2', 4: '3P3', 5: '2P1', 6: '2P2-120', 7: '2P2-180' }
};

// The on/off settings in block 2a0d's first word, bit 0 first.
const FLAGS = ['record_fault_codes', 'alarm_source_interrupted', 'lcd_backlight', 'restart_overtemperature', 'restart_overload', 'lcd_auto_return', 'solar_feed_grid', 'overload_bypass', 'buzzer', 'battery_equalization'];

// The numbers in block 2a0c: [byte offset, width in bytes, scale, unit].
const NUMBERS_2A0C = {
  output_voltage: [0, 2, 1, 'V'],
  output_frequency: [2, 2, 0.1, 'Hz'],
  max_charging_current: [4, 1, 1, 'A'],
  max_utility_charging_current: [5, 1, 1, 'A'],
  float_voltage: [6, 2, 0.1, 'V'],
  boost_voltage: [8, 2, 0.1, 'V'],
  disconnect_voltage: [10, 2, 0.1, 'V'],
  recharge_voltage: [12, 2, 0.1, 'V'],
};
// The one-byte choices in block 2a0c: [setting, byte offset].
const CHOICES_2A0C = [['input_range', 16], ['output_priority', 17], ['charger_priority', 18], ['battery_type', 19]];
// Whole numbers in block 2a0d: [setting, byte offset].
const NUMBERS_2A0D = [['equalization_duration', 6], ['equalization_interval', 8], ['equalization_timeout', 12], ['boost_duration', 16]];

const NO_WRITE_PROFILE = 'No validated write profile for this model/rating; telemetry remains read-only';

function u16(raw, offset) { return raw.readUInt16LE(offset); }

function settingEntry(id, value, unit, label) {
  return { value, ...(unit ? { unit } : {}), ...(label ? { label } : {}), writable: false };
}

/** Why a setting can't be changed on this device, or null when it can. */
function writeBlockedReason(setting, model, values) {
  if (!(model && model.supported)) {
    return model?.readSupported ? NO_WRITE_PROFILE : 'Unknown or unsupported model/rating combination';
  }
  if (setting.writable !== true) return setting.reason || 'Setting is read-only or unsupported by the transaction backend';
  if (values[setting.id] == null) return 'Setting value unavailable';
  return null;
}

/**
 * The Phocos settings, from blocks 2a0c, 2a0d and 2a0e: each value (with its unit or name), where its meaning comes
 * from (provenance), and for each setting the profile lists whether it can be changed on this model, and why not.
 */
function decodeSettings(profile, blocks, raws, model) {
  const raw = Object.fromEntries(blocks.map((block, index) => [block.id, raws[index] ? Buffer.from(raws[index]).toString('hex') : null]));
  const byCharacteristic = Object.fromEntries(blocks.map((block, index) => [block.characteristic, raws[index]]));
  const values = {};
  const provenance = { settings_2a0c: {}, settings_2a0d: {}, settings_2a0e: {} };
  const c = byCharacteristic['2a0c'], d = byCharacteristic['2a0d'], e = byCharacteristic['2a0e'];

  if (c) {
    for (const [id, [offset, width, scale, unit]] of Object.entries(NUMBERS_2A0C)) {
      const word = width === 1 ? c[offset] : u16(c, offset);
      // Divided by 1/scale rather than times scale: 2305 / 10 is exactly 230.5, 2305 × 0.1 isn't.
      values[id] = settingEntry(id, word / (1 / scale), unit);
      provenance.settings_2a0c[id] = 'app_confirmed';
    }
    for (const [id, offset] of CHOICES_2A0C) {
      const value = c[offset], label = ENUMS[id]?.[value];
      values[id] = { ...settingEntry(id, value, '', label), known: label !== undefined };
      provenance.settings_2a0c[id] = 'app_confirmed';
    }
  }

  if (d) {
    const flags = u16(d, 0);
    FLAGS.forEach((id, bit) => {
      values[id] = settingEntry(id, Boolean(flags & (1 << bit)));
      provenance.settings_2a0d[id] = 'app_confirmed';
    });
    values.output_mode = { ...settingEntry('output_mode', d[2], '', ENUMS.output_mode[d[2]]), known: ENUMS.output_mode[d[2]] !== undefined };
    // Two bytes whose meaning isn't known: shown as they are, never written.
    values.force_equalization = { rawByte: d[14], confidence: 'unknown', writable: false };
    values.unresolved_boolean_byte_5 = { value: d[5], booleanValue: Boolean(d[5]), confidence: 'unknown', writable: false };
    provenance.settings_2a0d.output_mode = 'app_confirmed';
    provenance.settings_2a0d.force_equalization = 'app_byte_access_semantics_not_read_confirmed';
    provenance.settings_2a0d.unresolved_boolean_byte_5 = 'unknown_semantics';
    for (const [id, offset] of NUMBERS_2A0D) {
      values[id] = settingEntry(id, u16(d, offset), '');
      provenance.settings_2a0d[id] = 'app_confirmed';
    }
    values.equalization_voltage = settingEntry('equalization_voltage', u16(d, 10) / 100, 'V');
    provenance.settings_2a0d.equalization_voltage = 'app_confirmed_read_only';
  }

  if (e) {
    values.discharge_current = settingEntry('discharge_current', e[1], 'A');
    provenance.settings_2a0e.discharge_current = 'app_confirmed';
  }

  const knownModel = Boolean(model && model.supported);
  const capabilities = (profile.settings || []).map(s => {
    let setting = { ...s };
    if (model?.supported) setting = modelSetting(s, model);
    // The names the unit's display and the app give each value (CSO / SNU / OSO …), for the controls page.
    if (setting.type === 'enum' && ENUMS[setting.id]) setting = { ...setting, labels: { ...ENUMS[setting.id] } };
    return {
      ...setting,
      writable: s.writable === true && knownModel && values[s.id] != null,
      blockedReason: writeBlockedReason(s, model, values),
    };
  });
  for (const cap of capabilities) if (values[cap.id]) values[cap.id].writable = cap.writable;
  return { available: Boolean(c && d), values, raw, provenance, model: model || null, capabilities };
}

/**
 * The model, from the identity (model code: byte 19) and the ratings (AC volts, battery volts, watts).
 * Readable: a 24 or 48 V model at 120 or 230 V AC. Settings can be changed only on the ratings whose limits are
 * known: model 1 or 9 at 24 V 3 kW, 48 V 5 kW or 8 kW, or (model 9) 48 V 6.5 kW.
 */
function modelFrom(raws, blocks) {
  const byId = Object.fromEntries(blocks.map((b, i) => [b.id, raws[i]]));
  const serial = byId.identity_serial, rating = byId.ratings;
  if (!serial || !rating) {
    return { supported: false, readSupported: false, writeSupported: false, reason: 'identity or ratings unavailable' };
  }
  if (serial.length < 20 || rating.length < 16) {
    return { supported: false, readSupported: false, writeSupported: false, reason: 'short identity or ratings' };
  }
  const modelId = bytes(serial, 19, 20);
  const words = wordsLE(rating);
  const acVoltage = words[2] / 10, nominalVoltage = words[7] / 10, watts = words[6];
  const knownRating = (nominalVoltage === 24 && watts === 3000)
    || (nominalVoltage === 48 && (watts === 5000 || watts === 8000 || (modelId === '9' && watts === 6500)));
  const supported = (modelId === '1' || modelId === '9') && knownRating && [120, 230].includes(acVoltage);
  return {
    modelId, nominalVoltage, watts, acVoltage, supported,
    writeSupported: supported,
    readSupported: [24, 48].includes(nominalVoltage) && Number.isFinite(watts) && watts > 0 && [120, 230].includes(acVoltage),
    ...(supported ? {} : { reason: 'No validated writable profile for this model/rating combination' }),
  };
}

/** The wrong length for a settings block (2a0e may be longer than the profile says; the others must match). */
function wrongSettingsLength(block, raw) {
  if (block.minimumLength && raw.length < block.minimumLength) return true;
  if (!block.length) return false;
  return block.characteristic === '2a0e' ? raw.length < block.length : raw.length !== block.length;
}

class BleGattTransport {
  /** `deps` replaces the Bluetooth calls in tests. */
  constructor(instance, profile, deps = {}) {
    const address = String(instance.ble_address || instance.host || '').trim().toUpperCase();
    if (!ble.isValidAddress(address)) throw new Error('invalid Bluetooth address');
    if (!profile || !Array.isArray(profile.blocks) || !profile.blocks.length) throw new Error('profile has no Bluetooth blocks');
    this.address = address;
    this.profile = profile;
    this.read = deps.read || ble.gattRead;
    this.change = deps.change || ble.phocosGattChange;
    // Blocks with "every": N (identity, ratings, settings) rarely change: read
    // them every Nth poll and reuse the last copy in between, so each poll on
    // a shared adapter stays short. A settings read or change re-reads them.
    this._polls = 0;
    this._cached = new Map();
    this._refresh = true;
  }

  _read(blocks) {
    const wanted = blocks.map(block => ({ service: block.service, characteristic: block.characteristic, ...(block.optional ? { optional: true } : {}) }));
    return this.read(this.address, wanted);
  }

  /** This poll's bytes for every block: read now if due, else the copy kept from an earlier poll. */
  async _pollRaws() {
    const blocks = this.profile.blocks;
    const due = blocks.map(b => !(b.every > 1) || this._refresh || !this._cached.has(b.id) || this._polls % b.every === 0);
    const wanted = blocks.filter((b, i) => due[i]);
    const fresh = wanted.length ? await this._read(wanted) : [];
    this._polls++;
    this._refresh = false;
    let k = 0;
    const raws = blocks.map((b, i) => {
      if (!due[i]) return this._cached.get(b.id);
      const raw = fresh[k++];
      if (b.every > 1) {
        if (raw) this._cached.set(b.id, raw);
        else this._cached.delete(b.id);
      }
      return raw;
    });
    Object.defineProperty(raws, 'diagnostics', { value: fresh.diagnostics || [] });
    return raws;
  }

  /** One poll: every block, decoded. Fails when a required block, or every block, couldn't be read. */
  poll() {
    return serialized(this.address, async () => {
      const raws = await this._pollRaws();
      const data = decodeBlocks(this.profile, raws);
      this.profile.blocks.forEach((block, i) => {
        if (!raws[i] && !block.optional) throw new Error(`required block unavailable: ${block.id}`);
      });
      if (!this.profile.blocks.some((block, i) => raws[i])) throw new Error('no data read from device');
      return data;
    });
  }

  /** Reads the settings (and the identity and ratings, to know the model and its limits). */
  settings() {
    return serialized(this.address, async () => {
      this._refresh = true;   // the next poll reads identity and settings again
      const blocks = [...this.profile.settingBlocks || [], ...this.profile.blocks.filter(b => ['identity_serial', 'ratings'].includes(b.id))];
      const raws = await this._read(blocks);
      for (let i = 0; i < blocks.length; i++) {
        if (!raws[i] && ['2a0c', '2a0d'].includes(blocks[i].characteristic)) throw new Error(`required block unavailable: ${blocks[i].id}`);
        if (raws[i] && wrongSettingsLength(blocks[i], raws[i])) throw new Error(`invalid ${blocks[i].id} payload length`);
      }
      const model = modelFrom(raws, blocks);
      models.set(this.address, model);
      const result = decodeSettings(this.profile, blocks, raws, model);
      availableSettings.set(this.address, new Set(Object.keys(result.values)));
      result.diagnostics = { reads: raws.diagnostics || [], hardwareValidated: false, model };
      return result;
    });
  }

  /**
   * Changes one setting from `expected` (what the page last read) to `value`. Refused (nothing is sent) unless the
   * settings were read first, the model's limits are known, and both values are within them. A write that timed out
   * may still have been made: that is reported as 'sent_unverified'.
   */
  changeSetting({ id, expected, value }) {
    return serialized(this.address, async () => {
      this._refresh = true;
      const refuse = reason => ({ ok: false, status: 'refused', reason });
      let setting = (this.profile.settings || []).find(item => item.id === id);
      if (!setting || setting.writable !== true || typeof setting.field !== 'string') return refuse(setting?.reason || 'unsupported setting');
      const model = models.get(this.address);
      if (!model?.supported) {
        return refuse(model?.readSupported ? NO_WRITE_PROFILE : 'Unknown or unsupported model/rating combination; read settings identity first');
      }
      const available = availableSettings.get(this.address);
      if (available && !available.has(id)) return refuse('Setting value unavailable; read settings first');
      setting = modelSetting(setting, model);

      const valid = v => {
        if (setting.type === 'boolean') return typeof v === 'boolean';
        if (typeof v !== 'number' || !Number.isFinite(v)) return false;
        if (setting.allowed && !setting.allowed.includes(v)) return false;
        if (setting.min !== undefined && (v < setting.min || v > setting.max)) return false;
        if (setting.step && Math.abs(v / setting.step - Math.round(v / setting.step)) > 1e-8) return false;
        return true;
      };
      if (!valid(value) || !valid(expected)) return refuse('expected/value outside catalogue type or range');
      if (typeof this.change !== 'function') return refuse('GATT transaction backend unavailable');

      try {
        return await this.change(this.address, { characteristic: setting.characteristic, field: setting.field, expected, value });
      } catch (err) {
        if (err?.code === 'timeout') return { ok: false, status: 'sent_unverified', reason: 'transaction timed out; write may have been sent' };
        throw err;
      }
    });
  }
}

/**
 * What the Bluetooth Test shows so the model code can be checked by eye: the
 * serial, the code the profile reads (byte 19 of 2a02) and the byte before it,
 * which older code read, plus the ratings and whether writes are allowed.
 */
function identityCheck(data) {
  const hex = data && data.raw && data.raw.identity_serial;
  if (!hex) return null;
  const buf = Buffer.from(hex, 'hex');
  // A byte as hex, and as a character when it is a printable one.
  const at = i => {
    if (i >= buf.length) return null;
    const printable = buf[i] >= 0x20 && buf[i] < 0x7f;
    return { index: i, hex: buf[i].toString(16).padStart(2, '0'), char: printable ? String.fromCharCode(buf[i]) : null };
  };
  const model = (data.identity && data.identity.model) || {};
  return {
    serial: (data.identity && data.identity.serial) || '',
    modelCode: (data.identity && data.identity.modelId) || '',
    byte18: at(18), byte19: at(19), rawHex: hex,
    nominalVoltage: model.nominalVoltage, watts: model.watts, acVoltage: model.acVoltage,
    writable: !!model.writeSupported, readSupported: !!model.readSupported,
  };
}

/** The names of a setting's values ({ value: name }), or undefined for a setting without names. */
function enumLabels(id) { return ENUMS[id] ? { ...ENUMS[id] } : undefined; }

module.exports = { BleGattTransport, decodeBlocks, wordsLE, identityCheck, enumLabels };
