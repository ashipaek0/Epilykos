/**
 * Solarman V5 Transport — TCP client for polling inverter WiFi dongles.
 *
 * Protocol: proprietary Solarman V5 framing around Modbus RTU payloads.
 * Port: 8899 (default). Requires logger serial number for authentication.
 *
 * Opens a fresh TCP connection per poll — dongles are unstable with persistent connections.
 *
 * @module dongle/solarmanV5
 */
const net = require('net');
const {
  buildModbusReadRequest, parseModbusReadResponse, buildModbusWriteRequest, buildModbusWriteMultipleRequest, parseModbusWriteResponse,
} = require('../modbus-frame');
const { serialized } = require('./luxpowerSettings');

class SolarmanV5Transport {
  /**
   * @param {object} instance — dongle config { host, port, serial_number, modbus_unit_id }
   */
  constructor(instance) {
    this.host = instance.host;
    this.port = instance.port || 8899;
    this.serial = Buffer.alloc(4);
    this.serial.writeUInt32LE(parseInt(instance.serial_number), 0);
    this.unitId = instance.modbus_unit_id || 1;
    this.seqByte = Math.floor(Math.random() * 256);
  }

  /**
   * Read holding registers from the dongle.
   * @param {number} startAddr — register address (decimal)
   * @param {number} count — number of registers
   * @returns {Promise<Buffer>} register data (2 bytes per register)
   */
  readRegisters(startAddr, count) {
    return this._exchange(buildModbusReadRequest(this.unitId, 3, startAddr, count), buf => parseModbusReadResponse(this._modbusReply(buf, 5)));
  }

  /**
   * Write a single holding register, with FC 0x06, or FC 0x10 for a device whose profile says so (write_function: 16).
   * @param {number} startAddr — register address (decimal)
   * @param {number} value — 16-bit value to write
   */
  writeRegister(startAddr, value, writeFunction = 6) {
    const build = writeFunction === 16 ? buildModbusWriteMultipleRequest : buildModbusWriteRequest;
    return this._exchange(build(this.unitId, startAddr, value), buf => parseModbusWriteResponse(this._modbusReply(buf, 8)));
  }

  /** Sends one Modbus frame and gives parse() the whole answer. One at a time per stick: polling and a change share it. */
  _exchange(modbusFrame, parse) {
    return serialized(`solarman:${this.host}:${this.port}`, () => new Promise((resolve, reject) => {
      const socket = new net.Socket();
      let answer = Buffer.alloc(0);
      const finish = (settle, value) => { clearTimeout(timeout); socket.destroy(); settle(value); };
      const timeout = setTimeout(() => finish(reject, new Error('timeout')), 8000);

      socket.connect(this.port, this.host, () => socket.write(this._buildV5Frame(modbusFrame)));
      socket.on('data', chunk => {
        answer = Buffer.concat([answer, chunk]);
        // The header says how long the frame is: a chunk that happens to end in the end marker may not be all of it.
        const whole = answer.length < 13 ? Infinity : 13 + answer.readUInt16LE(1);
        if (answer.length < whole) return;
        try { finish(resolve, parse(answer.subarray(0, whole))); } catch (e) { finish(reject, e); }
      });
      socket.on('error', err => finish(reject, err));
      socket.on('close', () => finish(reject, new Error('connection closed before the answer')));
    }));
  }

  /** Wrap a Modbus RTU frame in a Solarman V5 frame */
  _buildV5Frame(modbusRtuFrame) {
    const payloadLen = 15 + modbusRtuFrame.length;
    const buf = Buffer.alloc(11 + payloadLen + 2);

    buf[0] = 0xA5;
    buf.writeUInt16LE(payloadLen, 1);
    buf.writeUInt16LE(0x4510, 3);
    buf.writeUInt8(this.seqByte, 5);
    buf.writeUInt8(0x00, 6);
    this.serial.copy(buf, 7);

    buf[11] = 0x02;              // frame type (inverter)
    buf.writeUInt16LE(0, 12);    // sensor type
    buf.writeUInt32LE(0, 14);    // working time
    buf.writeUInt32LE(0, 18);    // power on time
    buf.writeUInt32LE(0, 22);    // offset time

    modbusRtuFrame.copy(buf, 26);

    buf[buf.length - 2] = this._v5Checksum(buf);
    buf[buf.length - 1] = 0x15;

    this.seqByte = (this.seqByte + 1) & 0xFF;
    return buf;
  }

  /** The Modbus RTU frame inside a Solarman V5 answer. minLength: the shortest whole frame of this kind. */
  _modbusReply(buf, minLength) {
    if (buf[0] !== 0xA5) throw new Error('missing start marker');
    if (buf[buf.length - 1] !== 0x15) throw new Error('missing end marker');
    if (buf[buf.length - 2] !== this._v5Checksum(buf)) throw new Error('checksum mismatch');

    const controlCode = buf.readUInt16LE(3);
    if (controlCode !== 0x1510) throw new Error(`unexpected control code: 0x${controlCode.toString(16)}`);

    const frame = buf.slice(25, 11 + buf.readUInt16LE(1));
    // Deye sticks may add two zero bytes after the CRC.
    const padded = frame.length > minLength && frame[frame.length - 1] === 0x00 && frame[frame.length - 2] === 0x00;
    return padded ? frame.slice(0, -2) : frame;
  }

  /** Solarman V5 checksum: XOR sum of bytes 0x01 to end (excl start, checksum, end marker) */
  _v5Checksum(buf) {
    let sum = 0;
    for (let i = 1; i < buf.length - 2; i++) sum = (sum + buf[i]) & 0xFF;
    return sum;
  }
}

module.exports = { SolarmanV5Transport };
