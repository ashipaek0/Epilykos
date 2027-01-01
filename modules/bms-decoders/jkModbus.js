'use strict';
/**
 * JK-BMS "RS485 Modbus" protocol (Jikong's document V1.1, 2024): the JK-PB inverter boards, and JK-B / JK-BD boards
 * whose serial port is set to that protocol. 115200 8N1, functions 0x03 and 0x10 only.
 *
 * Not ordinary Modbus: an address counts BYTES, so the next register is two addresses on (cell 1 is at 0x1200, cell 2
 * at 0x1202). The count in a request is still in 16-bit words, and the reply holds them without gaps. Values are
 * big-endian, high word first. Where a register holds two bytes, the document names the high one first.
 *
 *   0x1000  settings, 32 bits each      0x1200  readings      0x1400  what the board is      0x1600  commands
 *
 * The byte addressing, the two-byte registers and the alarm bits were checked against syssi/esphome-jk-bms
 * (esp32-jk-pb-modbus-example.yaml), which is used on real boards. Reading names match the other battery readers.
 *
 * @module bms-decoders/jkModbus
 */
const { modbusCrc16, buildModbusReadRequest, buildModbusWriteMultipleRequest } = require('../modbus-frame');

// Alarm bits, from 0. The CAN protocol sends the first 18 in the same order.
const ALARMS = ['Balance wire resistance too high', 'MOSFET too hot', 'Cell count does not match', 'Current sensor fault', 'Cell over-voltage',
  'Pack over-voltage', 'Charge over-current', 'Charge short circuit', 'Charging too hot', 'Charging too cold', 'Internal communication fault',
  'Cell under-voltage', 'Pack under-voltage', 'Discharge over-current', 'Discharge short circuit', 'Discharging too hot', 'Charge MOSFET fault',
  'Discharge MOSFET fault', 'GPS disconnected', 'Change the password', 'Discharge failed to turn on', 'Battery too hot', 'Temperature sensor fault', 'Parallel module fault'];
const BALANCE = ['Off', 'Charging cells', 'Discharging cells'];
const MAX_CELLS = 32;

const round = (v, d = 3) => parseFloat(v.toFixed(d));
const PAUSE_MS = 30;   // the board needs the bus quiet between two requests

/** The alarm bits as text: "Cell over-voltage, Charging too hot", or "OK". */
function alarmText(bits) {
  const names = [];
  for (let i = 0; i < 32; i++) if ((bits >>> i) & 1) names.push(ALARMS[i] || `Alarm ${i}`);
  return names.join(', ') || 'OK';
}

/**
 * How to find one reply in the bytes that arrive, for bmsWired's readFramed: bytes before it (another pack's reply, line
 * noise) are skipped. `tail` is what the reply's third byte must be for a read: the number of bytes asked for.
 */
function replyOf(unit, fn, tail) {
  const starts = (b, i) => b[i] === unit && (i + 1 >= b.length || b[i + 1] === (fn | 0x80)
    || (b[i + 1] === fn && (tail === undefined || i + 2 >= b.length || b[i + 2] === tail)));
  return {
    sync(buf) {
      for (let i = 0; i < buf.length; i++) if (starts(buf, i)) return buf.subarray(i);
      return Buffer.alloc(0);
    },
    frameLength(buf) {
      if (buf.length < 3) return null;
      if (buf[1] & 0x80) return 5;
      return fn === 0x03 ? buf[2] + 5 : 8;
    },
  };
}

function check(frame) {
  const end = frame.length - 2;
  if (modbusCrc16(frame.subarray(0, end)) !== frame.readUInt16LE(end)) throw new Error('JK: checksum mismatch');
  if (frame[1] & 0x80) throw new Error(`Modbus exception ${frame[2]}`);
  return frame;
}

/**
 * A client for one board on an open port.
 * @param {(request: Buffer, codec: object) => Promise<Buffer>} exchange  sends a request, resolves with one reply
 * @param {number} unit  the board's address
 */
function createClient(exchange, unit) {
  let last = 0;
  const send = async (request, codec) => {
    const wait = last + PAUSE_MS - Date.now();
    if (wait > 0) await new Promise(r => { setTimeout(r, PAUSE_MS); });
    try { return check(await exchange(request, codec)); } finally { last = Date.now(); }
  };
  const readBytes = async (address, words) => (await send(buildModbusReadRequest(unit, 0x03, address, words), replyOf(unit, 0x03, words * 2))).subarray(3, 3 + words * 2);
  return {
    readBytes,
    /** A 16-bit register, or with words = 2 a 32-bit one, as an unsigned number (for modules/registerSettings.js). */
    read: async (address, words = 1) => (await readBytes(address, words)).readUIntBE(0, words * 2),
    write: async (address, words) => { await send(buildModbusWriteMultipleRequest(unit, address, words), replyOf(unit, 0x10)); },
  };
}

/** The highest and lowest cell, how far apart they are and the average, from { cell number: volts }. */
function cellSummary(cells) {
  const entries = Object.entries(cells);
  if (!entries.length) return {};
  entries.sort((a, b) => b[1] - a[1]);
  const [high, low] = [entries[0], entries[entries.length - 1]];
  return { max_cell_voltage: high[1], max_voltage_cell: Number(high[0]), min_cell_voltage: low[1], min_voltage_cell: Number(low[0]),
    delta_voltage: round(high[1] - low[1]), average_cell_voltage: round(entries.reduce((a, e) => a + e[1], 0) / entries.length) };
}

/** Power with the sign of the current: the board reports it without one. */
const signedPower = (voltage, current) => round(voltage * current, 1);

/**
 * Everything the board reports, from the blocks it answered: at(address) → a reader for that address, or null.
 * Returns the readings by name; a block that is missing (an older firmware) only leaves its own out.
 */
function decode(blocks) {
  const at = (address, size) => {
    const b = blocks.find(x => address >= x.address && address + size <= x.address + x.data.length);
    return b ? [b.data, address - b.address] : null;
  };
  const u8 = a => { const p = at(a, 1); return p ? p[0][p[1]] : undefined; };
  const u16 = a => { const p = at(a, 2); return p ? p[0].readUInt16BE(p[1]) : undefined; };
  const s16 = a => { const p = at(a, 2); return p ? p[0].readInt16BE(p[1]) : undefined; };
  const u32 = a => { const p = at(a, 4); return p ? p[0].readUInt32BE(p[1]) : undefined; };
  const s32 = a => { const p = at(a, 4); return p ? p[0].readInt32BE(p[1]) : undefined; };
  const text = (a, n) => { const p = at(a, n); return p ? p[0].toString('latin1', p[1], p[1] + n).split('\0')[0].replace(/[^\x20-\x7E]/g, '').trim() : ''; };
  const out = {};
  const put = (name, v, scale = 1, digits = 3) => { if (v !== undefined) out[name] = round(v * scale, digits); };

  // Cells: the board says which of the 32 places hold one.
  const present = u32(0x1240) || 0;
  const cells = {};
  for (let i = 0; i < MAX_CELLS; i++) {
    const mv = u16(0x1200 + i * 2);
    if (mv > 0 && (!present || (present >>> i) & 1)) cells[i + 1] = round(mv * 0.001);
  }
  for (const [n, v] of Object.entries(cells)) out[`cell_voltage_${n}`] = v;
  Object.assign(out, cellSummary(cells));
  let worst = null;
  for (const n of Object.keys(cells)) {
    const r = u16(0x124A + (n - 1) * 2);
    if (r !== undefined && (!worst || r > worst.r)) worst = { r, n: Number(n) };
  }
  if (worst) { out.max_wire_resistance = worst.r; out.max_wire_resistance_cell = worst.n; }

  put('voltage', u32(0x1290), 0.001);
  put('current', s32(0x1298), 0.001);
  if (out.voltage !== undefined && out.current !== undefined) out.power = signedPower(out.voltage, out.current);
  if (out.current !== undefined) out.battery_charging = out.current > 0 ? 1 : 0;
  put('battery_level', u8(0x12A7));
  put('battery_health', u8(0x12B8));
  put('cycle_charge', s32(0x12A8), 0.001);
  put('actual_capacity', u32(0x12AC), 0.001);
  put('design_capacity', u32(0x107C), 0.001);
  put('cycles', u32(0x12B0));
  put('total_charge', u32(0x12B4), 0.001);
  put('cell_count', u32(0x106C));
  put('runtime', u32(0x12BC));

  // Switches as they are now: a protection can hold one open while its setting is on.
  put('chrg_mosfet', u8(0x12C0));
  put('dischrg_mosfet', u8(0x12C1));
  put('precharge', u8(0x12B9));
  const balance = u8(0x12A6);
  if (balance !== undefined) { out.balancer = balance ? 1 : 0; out.balance_state = BALANCE[balance] || `Unknown (${balance})`; }
  put('balance_current', s16(0x12A4), 0.001);
  put('heater', u8(0x12D1));
  put('heater_current', s16(0x12E6), 0.001);
  put('charger_plugged', u8(0x12EF));

  // Temperatures. One byte says which sensors are fitted (bit 0 is the board's own, always there once it is filled in).
  const fitted = u8(0x12D0);
  const temp = (name, address, bit) => {
    const v = s16(address);
    if (v === undefined || v < -500 || v > 2000) return;
    if (fitted & 1 && !((fitted >> bit) & 1)) return;
    out[name] = round(v * 0.1, 1);
  };
  temp('temp_mosfet', 0x128A, 0);
  [0x129C, 0x129E, 0x12F8, 0x12FA, 0x12FC].forEach((a, i) => temp(`temp_${i + 1}`, a, i + 1));
  const temps = [1, 2, 3, 4, 5].map(n => out[`temp_${n}`]).filter(t => t !== undefined);
  if (temps.length) out.temperature = round(temps.reduce((a, t) => a + t, 0) / temps.length, 1);

  const alarms = u32(0x12A0);
  if (alarms !== undefined) Object.assign(out, { problem_code: alarms, problem: alarms ? 1 : 0, alarms: alarmText(alarms) });

  for (const [name, address, size] of [['model', 0x1400, 16], ['hardware_version', 0x1410, 8], ['software_version', 0x1418, 8]]) {
    const t = text(address, size);
    if (t) out[name] = t;
  }
  put('power_on_count', u32(0x1424));
  return out;
}

// Blocks to read: [address, words]. None spans a gap in the document, and none is longer than the cell block.
const NEEDED = [[0x1200, 32], [0x128A, 32]];
const EXTRA = [[0x1240, 2], [0x124A, 32], [0x106C, 2], [0x107C, 2], [0x12CA, 4], [0x12E6, 1], [0x12EE, 1], [0x12F8, 3], [0x1400, 20]];

/** One full read. The main readings must answer; an older firmware may refuse some of the rest. */
async function readAll(client) {
  const blocks = [];
  for (const [address, words] of NEEDED) blocks.push({ address, data: await client.readBytes(address, words) });
  for (const [address, words] of EXTRA) {
    try { blocks.push({ address, data: await client.readBytes(address, words) }); }
    catch (e) { if (!/modbus exception/i.test(e.message)) throw e; }
  }
  return decode(blocks);
}

module.exports = { ALARMS, alarmText, replyOf, createClient, cellSummary, signedPower, decode, readAll };
