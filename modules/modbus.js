/**
 * Modbus devices (Settings > Sources > Modbus): read over TCP, over a serial RS-485 port, or as RTU frames through
 * an RS485-to-Ethernet gateway.
 *
 * Each device uses a profile from profiles/*.json, which lists its registers. When the user mapped registers to
 * metrics, only those are read and saved under the chosen names; otherwise every register is read and saved as
 * prefix + the register's metric name. Registers are read in blocks (modules/modbusDecode.js).
 *
 * A device that doesn't answer is tried less often (modules/pollBackoff.js), so it doesn't hold up the rest.
 */
const fs = require('fs');
const path = require('path');
const ModbusRTU = require('modbus-serial');
const { logger } = require('./logger');
const { defaultSerialPath } = require('./serialDefaults');
const { createBackoff } = require('./pollBackoff');
const { getConfig, queueMetricValue } = require('./database');
const { PollResult } = require('./pollResult');
const { readRegisters } = require('./modbusDecode');
const { serialized } = require('./dongle/luxpowerSettings');

const backoff = createBackoff('Modbus');

// Filled by loadProfiles(). It is exported, so it is emptied and refilled in place rather than replaced.
let availableProfiles = [];

const written = new Map();   // device → what was last saved of the readings that hardly ever change (record: 'on_change')

/** Reads every profile in profiles/ (made on first start if missing). */
function loadProfiles() {
  const profilesDir = path.join(__dirname, '../profiles');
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
        // How the device speaks Modbus natively: 'rtu' (RS-485 port — reachable
        // over TCP only through an RS485-to-Ethernet gateway) or 'tcp'.
        connection: profile.connection === 'tcp' ? 'tcp' : 'rtu',
        // Defaults for every register: 'input' reads function 04; wordOrder 'lsw_first' puts the low word of a 32/64-bit value first.
        function: profile.function === 'input' ? 'input' : 'holding',
        wordOrder: profile.wordOrder === 'lsw_first' ? 'lsw_first' : 'msw_first',
        registers: profile.registers || [],
        // Text (a serial, a state's name) and how the device takes reads and writes. Only a profile that lists settings has these.
        max_read_words: profile.max_read_words,
        write_function: profile.write_function,
        identity: profile.identity,
        moved: profile.moved,   // corrected addresses (modules/profileMoves.js)
        capabilities: profile.capabilities,
        writable_registers: profile.writable_registers
      });
    } catch (e) { logger.error(`Failed to parse profile ${file}:`, e.message); }
  }
  console.log(`Loaded ${availableProfiles.length} Modbus profile(s).`);
}

/** Opens a connection to a device and sets its unit id and time-out. */
async function connectModbus(device) {
  const client = new ModbusRTU();
  const transport = device.transport || 'tcp';
  if (transport === 'serial') {
    const path_ = device.serial_path || defaultSerialPath();
    const baudRate = parseInt(device.serial_baud) || 9600;
    const dataBits = parseInt(device.serial_data_bits) || 8;
    const stopBits = parseInt(device.serial_stop_bits) || 1;
    const parity = device.serial_parity || 'none';
    await client.connectRTUBuffered(path_, { baudRate, dataBits, stopBits, parity });
  } else if (device.tcp_framing === 'rtu') {
    // Transparent RS485-to-Ethernet gateway: raw RTU frames (with CRC) over TCP.
    await client.connectTcpRTUBuffered(device.host, { port: parseInt(device.port) || 502 });
  } else {
    // modbus-serial names it connectTCP; connectTcp doesn't exist, so plain
    // Modbus TCP devices failed every poll with "not a function".
    await client.connectTCP(device.host, { port: parseInt(device.port) || 502 });
  }
  await client.setID(parseInt(device.unit) || 1);
  // modbus-serial has no timeout by default: a gateway that accepts the
  // connection but whose unit never answers left the poll waiting forever,
  // and every source polled after Modbus with it.
  client.setTimeout(Math.min(Math.max(parseInt(device.timeout) || 5000, 500), 30000));
  return client;
}

/**
 * Close without waiting on the other end. modbus-serial's close() waits for
 * the device to close its side too, and some never do, which left the poll
 * (and every source after it) waiting forever.
 */
function closeClient(client) {
  if (!client) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      try { client.destroy(() => {}); } catch (_) { /* already gone */ }
      resolve();
    }, 1000);
    try {
      client.close(() => { clearTimeout(timer); resolve(); });
    } catch (_) { clearTimeout(timer); resolve(); }
  });
}

/**
 * Runs fn(client) on a connection of its own and closes it. One at a time per port: a serial port can't be opened
 * twice, and a gateway mixes up answers, so a change waits for the poll that is under way (and the other way round).
 */
function withConnection(device, fn) {
  const port = device.transport === 'serial' ? device.serial_path || defaultSerialPath() : `${device.host}:${parseInt(device.port) || 502}`;
  return serialized(`modbus:${port}`, async () => {
    let client;
    try {
      client = await connectModbus(device);
      return await fn(client);
    } finally {
      await closeClient(client);
    }
  });
}

/** Writes one register with function 06, or one or several with 16 for a device whose profile says so (write_function). */
function writeWord(client, address, word, profile) {
  return profile && profile.write_function === 16 ? client.writeRegisters(address, [].concat(word)) : client.writeSingleRegister(address, word);
}

/** A device's display name in the log. */
const deviceLabel = device => device.name || device.host || device.serial_path;

function getProfileById(id) {
  return availableProfiles.find(p => p.id === id);
}

/** One poll of every enabled Modbus device, one after another. */
async function pollModbus() {
  const result = new PollResult();
  const modbusDevices = JSON.parse(getConfig('modbus_devices') || '[]');
  if (!modbusDevices.length) return result;

  for (const device of modbusDevices) {
    if (!device.enabled) continue;
    if (device.transport !== 'tcp' && device.transport !== 'serial') device.transport = 'tcp';   // older settings had none
    if (device.transport === 'tcp' && !device.host) continue;
    if (device.transport === 'serial' && !device.serial_path) continue;
    // Devices are read one after another (and serial ones share a port): one
    // that doesn't answer is tried less often so it doesn't hold up the rest.
    const key = deviceLabel(device);
    if (backoff.skip(key)) continue;

    const profile = getProfileById(device.profile);
    if (!profile) {
      result.fail(new Error(`Modbus profile '${device.profile}' not found`));
      logger.error(`Modbus profile '${device.profile}' not found.`);
      continue;
    }

    // The user's mappings are { metric name: register address }; turned round, they say what to call each register.
    // Without mappings every register in the profile is read.
    let addrToMetric = null;
    if (device.mappings) {
      addrToMetric = {};
      for (const [metric, addrStr] of Object.entries(device.mappings)) addrToMetric[addrStr] = metric;
    }
    const registersToPoll = addrToMetric
      ? profile.registers.filter(r => addrToMetric[String(r.address)] !== undefined)
      : profile.registers;
    if (!registersToPoll.length) {
      console.log(`Modbus poll (${deviceLabel(device)}): No mapped registers.`);
      continue;
    }

    const okBefore = result.attempted - result.errors.length;
    try {
      const nameOf = reg => (addrToMetric ? addrToMetric[String(reg.address)] : (device.prefix || '') + reg.metric);
      const read = await withConnection(device, client => readRegisters(client, registersToPoll, {
        function: profile.function,
        wordOrder: profile.wordOrder,
        maxWords: profile.max_read_words,
        nameOf,
      }));
      // Each block counts on its own, so one bad block doesn't count as the whole device failing.
      for (let n = 0; n < read.blocks - read.failed.length; n++) result.success();
      for (const f of read.failed) {
        result.fail(f.error);
        logger.error(`Modbus read error at ${f.start}:`, f.error.message);
      }
      const results = read.values;
      if (!written.has(key)) written.set(key, {});
      for (const reg of registersToPoll) {
        const name = nameOf(reg);
        if (reg.record && name in results && require('./dongle').unchangedSinceLastWrite(written.get(key), reg, name, results[name])) delete results[name];
      }

      const now = Math.floor(Date.now() / 1000);
      for (const [metric, value] of Object.entries(results)) {
        queueMetricValue(metric, value, now);
      }
      console.log(`Modbus poll (${deviceLabel(device)}): ${Object.keys(results).length} metrics.`);
      backoff.record(key, result.attempted - result.errors.length > okBefore);   // it answered if any block was read
    } catch (err) {
      result.fail(err);
      backoff.record(key, false);
      logger.error(`Modbus poll error for ${deviceLabel(device)}:`, err.message);
    }
  }
  return result;
}

/** Settings' Test button: connects and reads one register. */
async function testModbusConnection(device) {
  let client;
  try {
    client = await connectModbus(device);
    const resp = await client.readHoldingRegisters(256, 1); // common battery SOC address
    return { success: true, value: resp.data[0] };
  } finally {
    await closeClient(client);
  }
}

/**
 * Writes one register or coil (Controls page and automations). Refused unless raw register writes are switched on
 * (modules/deviceControls.js). A coil takes on/off; a register a whole number from 0 to 65535.
 */
async function executeModbusAction(deviceName, registerAddr, value, type) {
  const devices = JSON.parse(getConfig('modbus_devices') || '[]');
  const device = devices.find(d => d.name === deviceName);
  if (!device || !device.enabled) return { error: 'Modbus device not found or disabled' };
  // Modbus profiles list no settings, so any address here is a raw register write.
  const off = require('./deviceControls').writeRefusal({ raw: true });
  if (off) return { error: off };
  const { registerWord } = require('./dongle');
  const addr = registerWord(registerAddr);
  if (addr === null) return { error: 'Invalid register address' };
  let val = null;
  if (type === 'coil') {
    if (value === true || value === 1 || value === '1' || value === 'on' || value === 'true') val = 1;
    else if (value === false || value === 0 || value === '0' || value === 'off' || value === 'false') val = 0;
    if (val === null) return { error: 'A coil takes on or off' };
  } else {
    val = registerWord(value, { decimalOnly: true });
    if (val === null) return { error: 'The value must be a whole number from 0 to 65535' };
  }

  try {
    await withConnection(device, client => (type === 'coil' ? client.writeSingleCoil(addr, val) : writeWord(client, addr, val, getProfileById(device.profile))));
    return { success: true };
  } catch (e) {
    logger.error(`Modbus write error for ${deviceName}/register ${registerAddr}: ${e.message}`);
    return { error: e.message };
  }
}

/** Runs fn(client, profile) with a client for modules/registerSettings.js, all of it on one connection to the device. */
async function withRegisterClient(deviceName, fn) {
  const device = JSON.parse(getConfig('modbus_devices') || '[]').find(d => d.name === deviceName);
  if (!device || !device.enabled) return { error: 'Modbus device not found or disabled' };
  const profile = getProfileById(device.profile);
  if (!profile) return { error: 'This device has no profile' };
  return withConnection(device, client => fn({
    read: async address => (await client.readHoldingRegisters(address, 1)).data[0],
    write: (address, word) => writeWord(client, address, word, profile),
  }, profile));
}

module.exports = { loadProfiles, pollModbus, testModbusConnection, executeModbusAction, withRegisterClient, getProfileById, availableProfiles };
