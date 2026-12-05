/**
 * Dongle routes (mounted at /api). Signed-in only.
 *
 *   GET  /dongle/profiles               the bundled dongle profiles (a summary of each)
 *   GET  /dongle/profile/:id            one profile, whole
 *   GET  /dongle/profile/:id/entities   what that profile can read, for picking metrics
 *   POST /dongle/test                   try a connection, over Bluetooth (a MAC address) or the network (host and port)
 *   GET  /dongle/status                 each configured dongle: on or off, when it last answered, failures in a row
 *
 * A network test only dials the internet or the home network, never this machine or link-local addresses (where
 * cloud metadata lives). A hostname is resolved first and the address it resolved to is the one dialled, so DNS
 * can't be switched to somewhere else between the check and the connection.
 *
 * @module routes/dongle
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns');
const { logger } = require('../modules/logger');
const { getConfig } = require('../modules/database');
const { isAuthenticated } = require('../modules/sessionAuth');
const { isBlockedIp, isValidHostname } = require('../modules/utils');
const entityCatalog = require('../modules/entityCatalog');
const { bundledProfilePath } = require('../modules/bundledProfiles');

// The transports in modules/dongle/ are required inside the handlers, so their Bluetooth and network code only
// loads when a test runs.

const router = express.Router();

/** A bundled dongle profile by id, or null when there is no such profile. */
function readProfile(id) {
  const file = bundledProfilePath('dongles', id);
  return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

/** The two serial numbers a LuxPower dongle needs. An older setup kept one serial number, used for both. */
function luxpowerSerials(body) {
  return {
    dongle_serial: String(body.dongle_serial || body.serial_number || '').trim(),
    inverter_serial: String(body.inverter_serial || body.serial_number || '').trim(),
  };
}

// ── Profiles ────────────────────────────────────────────────────────

router.get('/dongle/profiles', isAuthenticated, (req, res) => {
  try {
    const profilesDir = path.join(__dirname, '..', 'profiles', 'dongles');
    if (!fs.existsSync(profilesDir)) return res.json([]);
    const profiles = fs.readdirSync(profilesDir).filter(f => f.endsWith('.json')).map(f => {
      const raw = JSON.parse(fs.readFileSync(path.join(profilesDir, f), 'utf8'));
      return {
        id: f.replace('.json', ''),
        name: raw.name,
        transport: raw.transport,
        requires_serial: raw.requires_serial,
        default_port: raw.default_port,
        default_unit_id: raw.default_unit_id,
        protocol: raw.protocol,
        capabilities: raw.capabilities,
        mapping: raw.mapping,
        connection: raw.connection,
        read_only: raw.read_only === true,
        default_poll_interval: raw.default_poll_interval,
      };
    });
    res.json(profiles);
  } catch (err) {
    logger.error('Error listing dongle profiles:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.use('/dongle/profile', isAuthenticated);

router.get('/dongle/profile/:id', (req, res) => {
  try {
    const profile = readProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });
    res.json(profile);
  } catch (err) {
    logger.error('Error loading dongle profile:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// What a profile can read, worked out from the profile alone (modules/entityCatalog.js): nothing is created or saved.
router.get('/dongle/profile/:id/entities', (req, res) => {
  try {
    const profile = readProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });
    res.json(entityCatalog.dongleProfileEntities(profile));
  } catch (err) {
    logger.error('Error loading dongle profile entities:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Test connection: Bluetooth ──────────────────────────────────────
// The target is a MAC address, not a network host, so the network guard below doesn't apply.

/** A read-only Bluetooth profile (e.g. Phocos Any-Grid): one poll of its blocks. */
async function testBleGatt(req, res) {
  let profile = null;
  try { profile = readProfile(req.body.profile); } catch (_) { /* answered below */ }
  if (!profile) return res.status(400).json({ error: 'Profile not found' });

  const { BleGattTransport, identityCheck } = require('../modules/dongle/bleGatt');
  let bt;
  try { bt = new BleGattTransport({ ble_address: req.body.ble_address || req.body.host }, profile); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  try {
    const data = await bt.poll();
    const blocksRead = (profile.blocks || []).filter(b => Array.isArray(data[b.id])).length;
    const output = profile.fields.find(f => f.name === 'output_power');
    const watts = output ? require('../modules/dongle').getByPathForTest(data, output.path) : undefined;
    return res.json({
      success: true,
      raw: `${blocksRead}/${profile.blocks.length} blocks read${watts !== undefined ? ` — output ${watts} W` : ''}`,
      diagnostics: data.diagnostics,
      values: data.raw,
      identity: data.identity,
      identityCheck: identityCheck(data),
    });
  } catch (err) {
    logger.warn(`[dongle] Bluetooth test failed for ${bt.address}: ${err.message}`);
    return res.status(502).json({ error: err.message });
  }
}

/** A LuxPower dongle over Bluetooth: the same frames as over the network. */
async function testBleLuxpower(req, res) {
  const { BleLuxpowerTransport } = require('../modules/dongle/bleLuxpower');
  let bt;
  try {
    bt = new BleLuxpowerTransport({
      ble_address: req.body.ble_address || req.body.host,
      ble_write_mode: req.body.ble_write_mode,
      protocol: req.body.protocol,
      ...luxpowerSerials(req.body),
    });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  try {
    // Input registers 0-39: the operating state, battery voltage (register 4, in 0.1 V) and charge (register 5).
    const data = await bt.readRegisters(0, 40, 0x04);
    const volts = (data.readUInt16LE(8) / 10).toFixed(1);
    const percent = data.readUInt16LE(10) & 255;
    return res.json({
      success: true,
      raw: `${data.readUInt16LE(0)} — battery ${volts} V, ${percent} %`,
      diagnostics: bt.diagnostics,
      ...await require('../modules/dongle/luxpowerModel').identityDiagnostic(bt),
    });
  } catch (err) {
    logger.warn(`[dongle] Bluetooth test failed for ${bt.address}: ${err.message}`);
    return res.status(502).json({ error: err.message, diagnostics: bt.diagnostics });
  }
}

/** Modbus over Bluetooth: reads one register. */
async function testBleModbus(req, res) {
  const { BleModbusTransport } = require('../modules/dongle/bleModbus');
  let bt;
  try {
    bt = new BleModbusTransport({
      ble_address: req.body.ble_address || req.body.host,
      ble_write_uuid: req.body.ble_write_uuid,
      ble_notify_uuid: req.body.ble_notify_uuid,
      modbus_unit_id: req.body.modbus_unit_id || 1,
    });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  try {
    const data = await bt.readRegisters(0x0100, 1);
    return res.json({ success: true, raw: data.readUInt16BE(0) });
  } catch (err) {
    logger.warn(`[dongle] Bluetooth test failed for ${bt.address}: ${err.message}`);
    return res.status(502).json({ error: err.message });
  }
}

// ── Test connection: network ────────────────────────────────────────

/**
 * Whether a network test must not dial this address.
 *
 * Allowed: public addresses and the home network (10/8, 172.16/12, 192.168/16), where inverters live.
 * Refused: this machine (127/8, ::1), link-local (169.254/16, which includes cloud metadata, and fe80::/10),
 * private IPv6 (fc00::/7) and the "any" addresses 0.0.0.0 and ::. isBlockedIp(ip, true) refuses all of those
 * except private IPv6, which is checked here.
 */
function isRefusedTestAddress(ip) {
  if (isBlockedIp(ip, true)) return true;
  if (net.isIP(ip) !== 6) return false;
  const firstGroup = String(ip).toLowerCase().split(':')[0];
  if (!/^[0-9a-f]{1,4}$/.test(firstGroup)) return false;
  return (parseInt(firstGroup, 16) & 0xfe00) === 0xfc00;
}

/**
 * Checks a test's host and port, and returns where to dial: `{ host, port }` (port is null when none was given)
 * or `{ error }`. A hostname is resolved here, and every address it resolves to must be allowed; the first one is
 * dialled.
 */
async function networkTarget(host, port) {
  const name = String(host).trim();
  const isAddress = Boolean(net.isIP(name));
  if (isAddress) {
    if (isRefusedTestAddress(name.toLowerCase())) return { error: 'Host is not allowed' };
  } else {
    if (!isValidHostname(name)) return { error: 'Invalid host' };
    const lowered = name.toLowerCase();
    if (lowered === 'localhost' || lowered.endsWith('.local')) return { error: 'Host is not allowed' };
  }

  const parsedPort = Number.parseInt(port, 10);
  const safePort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : null;
  if (port !== undefined && port !== null && port !== '' && safePort === null) return { error: 'Invalid port' };

  if (isAddress) return { host: name, port: safePort };
  let addresses;
  try { addresses = await dns.promises.lookup(name, { all: true, verbatim: true }); }
  catch (_) { return { error: 'Invalid host' }; }
  if (!addresses || addresses.length === 0) return { error: 'Invalid host' };
  if (addresses.some(a => isRefusedTestAddress(a.address))) return { error: 'Host is not allowed' };
  return { host: addresses[0].address, port: safePort };
}

/** A LuxPower dongle on the network: reads the operating state, and the inverter's model if it can. */
async function testLuxpowerTcp(req, res, host, port) {
  const serials = luxpowerSerials(req.body);
  if (!serials.dongle_serial || !serials.inverter_serial) {
    return res.status(400).json({ error: 'Dongle serial and inverter serial are required for luxpower-tcp' });
  }
  const { LuxpowerTcpTransport } = require('../modules/dongle/luxpowerTcp');
  let dongle;
  try {
    dongle = new LuxpowerTcpTransport({
      host,
      port: port || 8000,
      ...serials,
      timeout_ms: 5000,
      tls_policy: req.body.tls_policy,
      protocol: req.body.protocol,
    });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  try {
    // Input register 0 (the operating state). LuxPower sends little-endian words (see the luxpower-geta profile).
    const data = await dongle.readRegisters(0, 1, 0x04);
    res.json({
      success: true,
      raw: data.readUInt16LE(0),
      diagnostics: dongle.diagnostics,
      ...await require('../modules/dongle/luxpowerModel').identityDiagnostic(dongle),
    });
  } catch (err) {
    res.status(502).json({ error: err.message, diagnostics: dongle.diagnostics });
  } finally {
    dongle.stop();
  }
}

/** Every network dongle: Felicity (JSON), LuxPower, Solarman V5 and plain Modbus TCP (the default). */
async function testNetworkDongle(req, res) {
  const { host, port, serial_number, modbus_unit_id, transport } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });
  const target = await networkTarget(host, port);
  if (target.error) return res.status(400).json({ error: target.error });

  try {
    if (transport === 'felicity-tcp') {
      const { FelicityTcpTransport } = require('../modules/dongle/felicityTcp');
      const data = await new FelicityTcpTransport({ host: target.host, port: target.port || 53970 }).poll();
      const count = data.realtime ? Object.keys(data.realtime).length : 0;
      return res.json({ success: true, raw: `JSON OK — ${count} realtime keys` });
    }
    if (transport === 'luxpower-tcp') return await testLuxpowerTcp(req, res, target.host, target.port);

    let dongle;
    if (transport === 'solarman-v5') {
      const { SolarmanV5Transport } = require('../modules/dongle/solarmanV5');
      dongle = new SolarmanV5Transport({ host: target.host, port: target.port || 8899, serial_number, modbus_unit_id: modbus_unit_id || 1 });
    } else {
      const { ModbusTcpTransport } = require('../modules/dongle/modbusTcp');
      dongle = new ModbusTcpTransport({ host: target.host, port: target.port || 502, modbus_unit_id: modbus_unit_id || 1 });
    }
    const data = await dongle.readRegisters(0x0100, 1);
    res.json({ success: true, raw: data.readUInt16BE(0) });
  } catch (err) {
    logger.warn(`[dongle] test connection failed to ${target.host}: ${err.message}`);
    res.status(500).json({ error: 'Internal server error' });
  }
}

router.use('/dongle/test', isAuthenticated);
router.post('/dongle/test', async (req, res) => {
  const { transport } = req.body;
  if (transport === 'ble-gatt') return testBleGatt(req, res);
  if (transport === 'ble-luxpower') return testBleLuxpower(req, res);
  if (transport === 'ble-modbus') return testBleModbus(req, res);
  return testNetworkDongle(req, res);
});

// ── Status ──────────────────────────────────────────────────────────

router.use('/dongle/status', isAuthenticated);
router.get('/dongle/status', (req, res) => {
  try {
    const raw = getConfig('dongle_config');
    if (!raw || raw === '[]') return res.json([]);
    res.json(JSON.parse(raw).map(dongle => ({
      name: dongle.name,
      enabled: dongle.enabled,
      transport: dongle.transport,
      lastSeen: dongle.lastSeen || null,
      consecutiveFails: dongle.consecutiveFails || 0,
    })));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
