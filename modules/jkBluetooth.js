'use strict';
/**
 * The settings of a JK-BMS over Bluetooth, for the Controls page.
 *
 * A JK board's settings frame holds the same bytes, in the same places, as the settings Jikong documents for RS485
 * Modbus (0x1000 onwards, profiles/rs232/jk-bms-modbus.json), and its device info frame the same as 0x1400 onwards.
 * So the names, limits and warnings come from that profile, and modules/registerSettings.js does the checking, as it does
 * for RS485. Only changing one differs: each setting has a command number of its own. Jikong does not publish those; they
 * are from syssi/esphome-jk-bms, which uses them on real boards.
 *
 * Boards with software before 11 number some commands differently (0x25 is the short-circuit delay there and the
 * pre-charge time on newer ones), and software 3 and older stores its settings in another form. So every change first
 * asks the board what it is, on the connection it is sent over (cmd_jk_settings in modules/ble/ble_helper.py).
 *
 * @module jkBluetooth
 */
const { getConfig } = require('./database');
const registerSettings = require('./registerSettings');

// name: [command before software 11, command from 11 on, bytes sent]. No number: that board can't do it.
const COMMANDS = {
  balancing: [0x1F, 0x1F, 4],
  recommended_charge_voltage: [0, 0x09, 4], recommended_float_voltage: [0, 0x0A, 4], charging_float_mode: [0, 0x30, 4],
  charge_voltage_time: [0, 0xB3, 1], float_voltage_time: [0, 0xB4, 1],
  balance_trigger: [0x06, 0x06, 4], balance_start_voltage: [0x26, 0x22, 4], max_balance_current: [0x13, 0x13, 4],
  cell_overvoltage: [0x04, 0x04, 4], cell_overvoltage_recovery: [0x05, 0x05, 4],
  cell_undervoltage: [0x02, 0x02, 4], cell_undervoltage_recovery: [0x03, 0x03, 4], power_off_voltage: [0x0B, 0x0B, 4],
  soc_100_voltage: [0, 0x07, 4], soc_0_voltage: [0, 0x08, 4],
  max_charge_current: [0x0C, 0x0C, 4], charge_overcurrent_delay: [0x0D, 0x0D, 4], charge_overcurrent_release: [0x0E, 0x0E, 4],
  max_discharge_current: [0x0F, 0x0F, 4], discharge_overcurrent_delay: [0x10, 0x10, 4], discharge_overcurrent_release: [0x11, 0x11, 4],
  short_circuit_delay: [0x25, 0x21, 4], short_circuit_release: [0x12, 0x12, 4],
  charge_overtemperature: [0x14, 0x14, 4], charge_overtemperature_recovery: [0x15, 0x15, 4],
  discharge_overtemperature: [0x16, 0x16, 4], discharge_overtemperature_recovery: [0x17, 0x17, 4],
  charge_undertemperature: [0x18, 0x18, 4], charge_undertemperature_recovery: [0x19, 0x19, 4],
  cell_count: [0x1C, 0x1C, 4], design_capacity: [0x20, 0x20, 4], precharge_time: [0, 0x25, 4],
  smart_sleep: [0, 0x2D, 4], smart_sleep_voltage: [0, 0x01, 4], smart_sleep_time: [0, 0x39, 1],
  heating: [0, 0x27, 4], display_always_on: [0, 0x2B, 4], timed_log: [0, 0x2F, 4], parallel_limit_off: [0, 0x2E, 4],
  temperature_sensors_ignored: [0, 0x28, 4], shared_port: [0, 0x2A, 4],
};
// Left out: the dry contacts and the buzzer (only what switches them has a command, not at which value), the clock (it
// can't be read back), and the special charger and GPS cut-off (nothing confirms how their commands behave).

const FLAGS = 0x1114;          // the one 16-bit register; the others read as one word are two separate bytes
const TIMES = 0x1504;          // kept in the device info frame
const SNAPSHOT_MS = 20000;     // "Read all" asks for some forty settings: one connection answers them all
const MIN_MAJOR = 4, NEW_MAJOR = 11;

const snapshots = new Map();   // address -> { at, promise }

const majorOf = version => parseInt(version, 10) || 0;

/** The settings of a board with this software, as registerSettings takes them, each with its `command` and `bytes`. */
function settingsFor(software) {
  const major = majorOf(software);
  if (major < MIN_MAJOR) return [];
  const column = major >= NEW_MAJOR ? 1 : 0;
  const all = require('../profiles/rs232/jk-bms-modbus.json').writable_registers;
  const names = new Set(all.map(w => w.name).filter(n => COMMANDS[n] && COMMANDS[n][column]));
  const known = list => [].concat(list || []).filter(n => names.has(n));
  const out = all.filter(w => names.has(w.name)).map(w => {
    const entry = { ...w, below: known(w.below), above: known(w.above), command: COMMANDS[w.name][column], bytes: COMMANDS[w.name][2] };
    if (w.name === 'shared_port') entry.caution = 'If Epilykos or the inverter uses this port, changing it cuts that connection.';
    return entry;
  });
  return out;
}

/** The profile registerSettings works with. The client checks the board itself (refusal), so there is no identity. */
const profileFor = software => ({ writable_registers: settingsFor(software) });

/** What the board said about itself the last time it was polled, or null. */
const infoOf = address => require('./ble').jkInfo(address);

/** The listed settings of a pack, as the Controls page shows them: none until a poll has said which board it is. */
function descriptorsFor(address) {
  const info = infoOf(address);
  return info ? settingsFor(info.software_version).map(registerSettings.descriptor) : [];
}

function readU32(settings, at) { return settings.readUInt32LE(at); }

/** Why nothing may be changed on this board, or null. */
function boardRefusal(snap) {
  const { model, software_version: software, settings } = snap;
  if (majorOf(software) < MIN_MAJOR) return `Its software (${software || 'unknown'}) is too old: it stores its settings in another form. Use the JK app.`;
  // Settings that make no sense mean this frame is not laid out as expected, and a change could land anywhere.
  const cells = readU32(settings, 0x6C), high = readU32(settings, 0x0C), low = readU32(settings, 0x04);
  if (cells < 2 || cells > 32 || high < 1200 || high > 4400 || low < 1000 || low >= high) {
    return `The settings of this board (${model || 'unknown model'}, software ${software}) don't read as expected, so they can't be changed from here.`;
  }
  return null;
}

/** Whether the board lists a command as one it takes. Boards that list nothing are taken to accept them all. */
function takes(commands, command) {
  const mask = Buffer.from(commands || '', 'hex');
  return !mask.some(b => b) || !!((mask[command >> 3] || 0) & (1 << (command & 7)));
}

function createClient(address, snapshot) {
  let snap = snapshot;
  const load = async () => { if (!snap) snap = await fetchSnapshot(address, { fresh: true }); return snap; };
  return {
    async read(register, words = 1) {
      const { settings, times } = await load();
      if (register === TIMES) return times.readUInt16BE(0);
      const at = register - 0x1000;
      if (words === 2) return readU32(settings, at);
      return register === FLAGS ? settings.readUInt16LE(at) : settings.readUInt16BE(at);
    },
    /** `word` is the whole register; only the setting's own bits are sent. */
    async write(_register, _word, w, word) {
      const { model, software_version: software } = await load();
      const mask = w.mask || 0xFFFFFFFF;
      const value = ((word & mask) >>> 0) >>> (31 - Math.clz32(mask & -mask));
      snap = null;   // whatever happens, what was read before no longer counts
      snapshots.delete(address);
      snap = decodeSnapshot(await require('./ble').jkSettings(address, { command: w.command, length: w.bytes, value, model, software }));
      snapshots.set(address, { at: Date.now(), promise: Promise.resolve(snap) });
    },
    async refusal(w) {
      const s = await load();
      return boardRefusal(s) || (takes(s.commands, w.command) ? null : 'This board does not have this setting.');
    },
  };
}

function decodeSnapshot(raw) { return { ...raw, settings: Buffer.from(raw.settings, 'hex'), times: Buffer.from(raw.times, 'hex') }; }

/** The board's settings: read now, or for a mere look the ones read a moment ago. */
function fetchSnapshot(address, { fresh = false } = {}) {
  const held = snapshots.get(address);
  if (!fresh && held && Date.now() - held.at < SNAPSHOT_MS) return held.promise;
  const entry = { at: Date.now() };
  entry.promise = require('./ble').jkSettings(address).then(raw => { entry.at = Date.now(); return decodeSnapshot(raw); });
  entry.promise.catch(() => { if (snapshots.get(address) === entry) snapshots.delete(address); });
  snapshots.set(address, entry);
  return entry.promise;
}

/** Runs fn(client, profile) for a Bluetooth JK battery by its name. `fresh`: don't go by settings read earlier. */
async function withRegisterClient(deviceName, fn, { fresh = false } = {}) {
  const devices = JSON.parse(getConfig('bms_devices') || '[]');
  const device = devices.find(d => d && d.enabled && d.address && d.name === deviceName);
  if (!device) throw new Error('Battery not found or turned off');
  const address = String(device.address).trim().toUpperCase();
  const snap = await fetchSnapshot(address, { fresh });
  const listed = infoOf(address);
  if (listed && majorOf(listed.software_version) !== majorOf(snap.software_version)) throw new Error('The board\'s software has changed. Reload this page after its next reading.');
  return fn(createClient(address, snap), profileFor(snap.software_version));
}

module.exports = { COMMANDS, settingsFor, descriptorsFor, withRegisterClient, boardRefusal, takes };
