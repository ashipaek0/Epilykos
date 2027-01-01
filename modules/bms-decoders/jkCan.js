'use strict';
/**
 * JK-BMS CAN protocol (Jikong's document V2.1, 250 kbit/s), through a USB CAN adapter that speaks "slcan" (Lawicel): it
 * shows up as an ordinary serial port and sends each frame as a line of text, so no CAN driver is needed.
 *
 *   t2F48...\r   a frame with a standard ID: 3 hex digits, the length, the bytes     T18F128F48...\r   an extended one: 8
 *
 * The board sends everything by itself, so nothing is asked: the adapter is listened to for a little over two rounds of
 * the slowest frame (cell voltages, once a second). A frame's ID is the one below plus the board's address. Numbers are
 * little-endian, except in the charger request.
 *
 * Reading only. The document's one command (0x18F0F428, charge / discharge / balance) carries no address, so every pack
 * on the bus would act on it.
 *
 * @module bms-decoders/jkCan
 */
const { alarmText, cellSummary, signedPower } = require('./jkModbus');

const START = ['C\r', 'S5\r', 'O\r'];   // close, 250 kbit/s, open
const STOP = 'C\r';
const LISTEN_MS = 2300;

const ID = { status: 0x2F4, cellRange: 0x4F4, tempRange: 0x5F4, warnings: 0x7F4 };
const EXT = { capacity: 0x18F128F4, temps: 0x18F228F4, faults: 0x18F328F4, info: 0x18F428F4, switches: 0x18F528F4, charger: 0x1806E5F4 };
const CELLS = [0, 1, 2, 3, 4, 5, 6].map(n => 0x18E028F4 + n * 0x10000);
// An ID's last byte is F4 plus the address; 0xF4 to 0xFF leaves room for addresses 0 to 11.
const BASES = new Set([...Object.values(ID), ...Object.values(EXT), ...CELLS]);
const MAX_ADDRESS = 11;

// Warnings with a level (1 serious, 2 important, 3 general): [bit, name].
const WARNINGS = [[0, 'Cell voltage high'], [2, 'Cell voltage low'], [8, 'Cells far apart'], [10, 'Discharge current high'], [12, 'Charge current high'],
  [14, 'Temperature high'], [16, 'Temperature low'], [20, 'Charge low'], [28, 'Internal communication fault']];
const LEVELS = ['', 'serious', 'important', 'general'];

const round = (v, d = 3) => parseFloat(v.toFixed(d));

/** One line from the adapter → { id, data }, or null for anything that is not a whole data frame. */
function parseLine(line) {
  const m = /^(?:t([0-9a-fA-F]{3})|T([0-9a-fA-F]{8}))([0-8])([0-9a-fA-F]*)$/.exec(line);
  if (!m || m[4].length < m[3] * 2) return null;
  return { id: parseInt(m[1] || m[2], 16), data: Buffer.from(m[4].slice(0, m[3] * 2), 'hex') };
}

/** Frames by pack: Map(address → { base ID: latest data }). Frames that are not the board's are left out. */
function byAddress(frames) {
  const packs = new Map();
  for (const { id, data } of frames) {
    for (let address = 0; address <= MAX_ADDRESS; address++) {
      if (!BASES.has(id - address)) continue;
      if (!packs.has(address)) packs.set(address, {});
      packs.get(address)[id - address] = data;
      break;
    }
  }
  return packs;
}

/** The pack to read: the only one there is, or the one with the address asked for. */
function pickPack(packs, wanted) {
  if (!packs.size) throw new Error("Nothing heard from a JK BMS. Check the wiring, and that the BMS's CAN protocol is JK BMS CAN (250K)");
  if (packs.size === 1) return [...packs.values()][0];
  if (packs.has(wanted)) return packs.get(wanted);
  throw new Error(`Several JK packs are on this bus (addresses ${[...packs.keys()].sort((a, b) => a - b).join(', ')}), and none is ${wanted}. Give each pack its own address from 1 up`);
}

/** One pack's frames → readings, by the names the other battery readers use. */
function decode(f) {
  const out = {};
  const frame = (id, length) => (f[id] && f[id].length >= length ? f[id] : null);
  let b = frame(ID.status, 5);
  if (b) {
    out.voltage = round(b.readUInt16LE(0) * 0.1, 1);
    out.current = round(b.readUInt16LE(2) * 0.1 - 400, 1);
    out.power = signedPower(out.voltage, out.current);
    out.battery_charging = out.current > 0 ? 1 : 0;
    out.battery_level = b[4];
  }
  const cells = {};
  CELLS.forEach((id, n) => {
    const d = f[id];
    for (let i = 0; d && i + 1 < d.length; i += 2) if (d.readUInt16LE(i) > 0) cells[n * 4 + i / 2 + 1] = round(d.readUInt16LE(i) * 0.001);
  });
  for (const [n, v] of Object.entries(cells)) out[`cell_voltage_${n}`] = v;
  if (Object.keys(cells).length) { out.cell_count = Object.keys(cells).length; Object.assign(out, cellSummary(cells)); }
  else if ((b = frame(ID.cellRange, 6))) {
    Object.assign(out, { max_cell_voltage: round(b.readUInt16LE(0) * 0.001), max_voltage_cell: b[2], min_cell_voltage: round(b.readUInt16LE(3) * 0.001), min_voltage_cell: b[5] });
    out.delta_voltage = round(out.max_cell_voltage - out.min_cell_voltage);
  }
  if ((b = frame(ID.tempRange, 5))) out.temperature = b[4] - 50;
  if ((b = frame(EXT.temps, 6))) {
    for (let i = 0; i < 5; i++) {
      if (!((b[0] >> i) & 1) || b[i + 1] === 0xFF) continue;
      out[i === 2 ? 'temp_mosfet' : `temp_${i + 1}`] = b[i + 1] - 50;   // the third is the board's MOSFETs
    }
  }
  if ((b = frame(EXT.capacity, 8))) {
    out.cycle_charge = round(b.readUInt16LE(0) * 0.1, 1);
    out.actual_capacity = round(b.readUInt16LE(2) * 0.1, 1);
    out.total_charge = round(b.readUInt16LE(4) * 0.1, 1);
    out.cycles = b.readUInt16LE(6);
  }
  if ((b = frame(EXT.info, 7))) { out.runtime = b.readUInt32LE(0); out.heater_current = round(b.readUInt16LE(4) * 0.001); out.battery_health = b[6]; }
  if ((b = frame(EXT.switches, 1))) ['chrg_mosfet', 'dischrg_mosfet', 'balancer', 'heater', 'charger_plugged'].forEach((name, i) => { out[name] = (b[0] >> i) & 1; });
  if ((b = frame(EXT.faults, 3))) {
    const bits = b.readUIntLE(0, 3) & ((1 << 18) - 1);
    Object.assign(out, { problem_code: bits, problem: bits ? 1 : 0, alarms: alarmText(bits) });
  }
  // Sent only while there is a warning, and the charger request only while a charger is plugged in.
  b = frame(ID.warnings, 4);
  const bits = b ? b.readUInt32LE(0) : 0;
  out.warnings = WARNINGS.map(([bit, name]) => { const level = (bits >>> bit) & 3; return level ? `${name} (${LEVELS[level]})` : ''; }).filter(Boolean).join(', ') || 'OK';
  if ((b = frame(EXT.charger, 4))) { out.requested_charge_voltage = round(b.readUInt16BE(0) * 0.1, 1); out.requested_charge_current = round(b.readUInt16BE(2) * 0.1, 1); }
  return out;
}

/** Opens the channel, listens, closes it again, and resolves with the chosen pack's readings. */
async function read(port, address) {
  const frames = [];
  let rest = '';
  const onData = chunk => {
    const lines = (rest + chunk.toString('latin1')).split(/[\r\x07]/);   // \x07 is the adapter's "no"
    rest = lines.pop().slice(-64);
    for (const line of lines) { const fr = parseLine(line.trim()); if (fr) frames.push(fr); }
  };
  const send = text => new Promise((resolve, reject) => { port.write(Buffer.from(text, 'latin1'), e => (e ? reject(e) : resolve())); });
  port.on('data', onData);
  try {
    for (const cmd of START) await send(cmd);
    await new Promise(r => { setTimeout(r, LISTEN_MS); });
    await send(STOP);
  } finally { port.removeListener('data', onData); }
  return decode(pickPack(byAddress(frames), address));
}

module.exports = { parseLine, byAddress, pickPack, decode, read };
