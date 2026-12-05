/**
 * Tuya / Smart Life devices (Settings > Sources > Tuya), read and switched on the home network.
 *
 * The talking is done by Python scripts (modules/tuya_bridge.py with tinytuya on the network, modules/tuya_cloud.py for
 * the Smart Life sign-in), one run per request: this file runs them and reads their JSON answer. A device's local key never goes on a command line, which any local user could read; it
 * travels in the script's environment instead.
 *
 * Polling reads each device's data points (DPs, numbered values such as "1": true or "19": 2350) and saves them
 * under the metric names mapped to them. Smart Life sign-in (a QR code) fetches the devices and their keys.
 */
const path = require('path');
const { execFile } = require('child_process');
const { logger } = require('./logger');
const { getConfig, queueMetricValue } = require('./database');
const { PollResult } = require('./pollResult');

/**
 * Spawn a Python bridge script and return its parsed JSON output.
 * @param {string} script - absolute path to the Python script
 * @param {string[]} args  - positional arguments for the script
 * @param {{secrets?: Object<string,string>}} [options] secrets: values the script must not get on its command line
 *   (any local user can read a command line, not an environment): they go in the environment under these names, and the
 *   script reads them where an argument is the placeholder ENV_ARG
 * @returns {Promise<any>}  - parsed JSON (object or array)
 */
const ENV_ARG = '@env';
function runBridge(script, args, { secrets } = {}) {
  return new Promise((resolve, reject) => {
    logger.debug(`runBridge: python3 -u ${script} ${args[0]} (${args[1] ? args[1].substring(0,20) : ''}...)`);
    const env = secrets ? { ...process.env, ...secrets } : null;
    const options = { timeout: 60000, maxBuffer: 1024 * 1024, ...(env ? { env } : {}) };
    execFile(require('./pythonCommand').pythonCommand(), ['-u', script, ...args], options, (err, stdout, stderr) => {
      if (err) {
        // Many bridge scripts print structured JSON errors on stdout/stderr.
        const raw = (stdout || stderr || '').trim();
        try {
          const parsed = JSON.parse(raw);
          if (parsed.error) return reject(new Error(parsed.error));
        } catch (_) { /* not JSON — fall through to generic message */ }
        // Never echo the command line: it carries the device's local key.
        // Keep the last line of the Python output (the exception) instead.
        const lastLine = (text) => String(text || '').trim().split('\n').filter(Boolean).pop() || '';
        let detail = lastLine(stderr) || lastLine(stdout) || (err.killed ? 'timed out' : `exit code ${err.code}`);
        // And blank out anything key-like (an argument or secret of 8 characters or more) that the error repeats.
        for (const a of [...args.slice(1), ...Object.values(secrets || {})]) {
          if (a && String(a).length >= 8) detail = detail.split(String(a)).join('…');
        }
        return reject(new Error(`Tuya bridge ${args[0]} failed: ${detail}`));
      }
      // Log stderr for diagnostics (Python debug goes to stderr)
      if (stderr && stderr.trim()) {
        logger.debug(`Bridge stderr (${args[0]}): ${stderr.trim().slice(0, 10000)}`);
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (parseErr) {
        reject(new Error(`Invalid JSON from bridge: ${stdout.trim().slice(0, 200)}`));
      }
    });
  });
}

const incompleteWarned = new Map(); // device name → last warning time
const unreachable = new Map();      // device name → when it stopped answering
const INCOMPLETE_WARN_MS = 10 * 60 * 1000;

// Older Smart Life scans saved function codes ("switch_1") where the DP
// number ("1") belongs; the device can't be read or switched through those.
const CODE_DP_HELP = 'scan again in Settings → Sources → Tuya to get DP numbers';
const codeWarned = new Map();
function warnCodeDps(device, codes) {
  const name = device.name || device.dev_id;
  if (Date.now() - (codeWarned.get(name) || 0) < INCOMPLETE_WARN_MS) return;
  codeWarned.set(name, Date.now());
  logger.warn(`Tuya: "${name}" has function codes instead of DP numbers (${codes.join(', ')}); ${CODE_DP_HELP}.`);
}

/**
 * Poll every enabled Tuya device and save each mapped data point under its metric name.
 * Called on the 30-second polling cycle (services/PollingManager.js).
 */
async function pollTuyaDevices() {
  const result = new PollResult();
  let raw;
  try {
    raw = getConfig('tuya_devices');
  } catch (e) {
    logger.debug('Tuya: could not read tuya_devices config');
    result.fail(e);
    return result;
  }

  let devices;
  try {
    devices = JSON.parse(raw || '[]');
  } catch (e) {
    logger.error('Tuya: failed to parse tuya_devices config:', e.message);
    result.fail(e);
    return result;
  }

  if (!Array.isArray(devices) || !devices.length) return result;

  // An enabled device without its LAN IP or local key can't be polled. Say so
  // (once per device every 10 min) instead of skipping it silently, which left
  // its card on "No readings yet" with nothing in the log.
  const enabledDevices = [];
  for (const d of devices) {
    if (!d || !d.enabled) continue;
    const missing = [!d.dev_id && 'device ID', !d.address && 'LAN IP', !d.local_key && 'local key'].filter(Boolean);
    if (!missing.length) { enabledDevices.push(d); continue; }
    const name = d.name || d.dev_id || 'unnamed device';
    result.fail(new Error(`"${name}" has no ${missing.join(' or ')}`));
    const last = incompleteWarned.get(name) || 0;
    if (Date.now() - last > INCOMPLETE_WARN_MS) {
      incompleteWarned.set(name, Date.now());
      logger.warn(`Tuya: "${name}" is not polled: no ${missing.join(' or ')}. Set it on the device in Settings → Sources → Tuya (or scan again).`);
    }
  }
  if (!enabledDevices.length) return result;

  const bridgePath = path.join(__dirname, 'tuya_bridge.py');
  const now = Math.floor(Date.now() / 1000);

  const pollPromises = enabledDevices.map(async (device) => {
    const version = device.version || '3.3';
    try {
      const dps = await runBridge(bridgePath, [
        'poll', device.dev_id, device.address, ENV_ARG, version
      ], { secrets: { TUYA_LOCAL_KEY: device.local_key } });

      if (!dps || typeof dps !== 'object') {
        throw new Error(`Tuya poll (${device.name || device.dev_id}): no DPs returned`);
      }
      if (dps.error) throw new Error(String(dps.error));

      const dpsConfig = device.dps || {};
      let written = 0;
      const codes = Object.values(dpsConfig).filter(dp => !/^\d+$/.test(String(dp)));
      if (codes.length) warnCodeDps(device, codes);

      for (const [metricName, dpNumber] of Object.entries(dpsConfig)) {
        const dpKey = String(dpNumber);
        if (dps[dpKey] === undefined || dps[dpKey] === null) continue;
        queueMetricValue(metricName, dps[dpKey], now);
        written++;
      }

      logger.debug(
        `Tuya poll (${device.name || device.dev_id}): ${written} metrics from ${Object.keys(dps).length} DPs`
      );
      result.success();
    } catch (e) {
      result.fail(e);
      // Say it when a device stops answering and when it is back, not every
      // 30 s while it is off (a plug on the grid side during an outage).
      const name = device.name || device.dev_id;
      if (!unreachable.has(name)) {
        unreachable.set(name, Date.now());
        logger.warn(`Tuya: "${name}" is not answering (${device.address}): ${e.message}. Its controls show Unavailable once it has been quiet for 3 minutes.`);
      } else {
        logger.debug(`Tuya poll error for "${name}": ${e.message}`);
      }
      return;
    }
    const name = device.name || device.dev_id;
    if (unreachable.has(name)) {
      const mins = Math.round((Date.now() - unreachable.get(name)) / 60000);
      unreachable.delete(name);
      logger.info(`Tuya: "${name}" is answering again${mins ? ` after ${mins} min` : ''}`);
    }
  });

  await Promise.allSettled(pollPromises);
  return result;
}

/**
 * Generate a QR code token for Smart Life app scan login.
 * @param {string} uid - Smart Life User ID (e.g. "BaTuCAf")
 * @returns {Promise<{qr_token: string, qr_url: string}>}
 */
async function generateQrCode(uid) {
  const scriptPath = path.join(__dirname, 'tuya_cloud.py');
  return runBridge(scriptPath, ['generate-qr', uid]);
}

/**
 * Poll for Smart Life app scan result.
 * @param {string} qrToken - QR code token from generateQrCode
 * @param {string} uid - Smart Life User ID
 * @returns {Promise<{status: string, access_token?: string, ...}>}
 */
async function pollQrLogin(qrToken, uid) {
  const scriptPath = path.join(__dirname, 'tuya_cloud.py');
  return runBridge(scriptPath, ['poll-login', qrToken, uid]);
}

/**
 * Fetch devices using OAuth token from Smart Life login.
 * @param {object} tokenInfo - token info object from pollQrLogin
 * @returns {Promise<Array>}
 */
async function fetchDevicesOAuth(tokenInfo) {
  const scriptPath = path.join(__dirname, 'tuya_cloud.py');
  return runBridge(scriptPath, ['fetch-devices-oauth', ENV_ARG], { secrets: { TUYA_TOKEN_INFO: JSON.stringify(tokenInfo) } });
}

/**
 * Parse the free-form text output of `python3 -m tinytuya scan`.
 * Tries JSON first; falls back to regex extraction of Device ID + IP + Version.
 *
 * @param {string} stdout - raw stdout from the scan process
 * @returns {Array<{dev_id: string, ip: string, version: string}>}
 */
function parseScanOutput(stdout) {
  // 1. Try JSON (some tinytuya versions / wrappers emit structured output)
  try {
    const parsed = JSON.parse(stdout.trim());
    if (Array.isArray(parsed)) {
      return parsed.map(d => ({
        dev_id: d.id || d.dev_id || d.devId || '',
        ip: d.ip || '',
        version: d.version || d.ver || ''
      }));
    }
  } catch (_) { /* fall through */ }

  // 2. Regex fallback — typical tinytuya scan prints tabular rows like:
  //    Device ID: bf1234567890, IP: 192.168.1.100, Version: 3.3
  const devices = [];
  const lines = stdout.split('\n');

  for (const line of lines) {
    const idMatch  = line.match(/(?:Device\s*ID|ID|device_id|dev_id)[:=\s]+([a-zA-Z0-9]{10,})/i);
    const ipMatch  = line.match(/(?:IP|ip|address)[:=\s]+(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/i);

    if (idMatch && ipMatch) {
      const verMatch = line.match(/(?:Version|ver|v)[:=\s]+([\d.]+)/i);
      devices.push({
        dev_id: idMatch[1],
        ip: ipMatch[1],
        version: verMatch ? verMatch[1] : ''
      });
    }
  }

  return devices;
}

/**
 * Run a UDP broadcast scan for Tuya devices on the LAN.
 * Calls `python3 -m tinytuya scan` with a 25-second timeout.
 *
 * @returns {Promise<Array<{dev_id: string, ip: string, version: string}>>}
 */
/**
 * Discover Tuya devices on the LAN.
 *
 * @param {string} [subnet] - Optional subnet in CIDR notation (e.g. "192.168.0.0/24").
 *   When provided, scans every IP in the subnet via TCP probe to port 6668.
 *   When omitted, does a UDP broadcast scan (same-subnet only).
 * @returns {Promise<Array<{dev_id: string, ip: string, version: string}>>}
 */
async function discoverTuyaDevices(subnet) {
  if (subnet) {
    // Directed scan — probes every IP in the subnet via TCP 6668.
    // Works across routed subnets. Uses tuya_bridge.py discover action.
    const script = path.join(__dirname, 'tuya_bridge.py');
    return runBridge(script, ['discover', subnet]);
  }

  // UDP broadcast scan (original behaviour, same-subnet only)
  return new Promise((resolve, reject) => {
    const child = execFile(require('./pythonCommand').pythonCommand(), ['-m', 'tinytuya', 'scan'], { timeout: 30000 });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      if (stdout.trim()) {
        try {
          const devices = parseScanOutput(stdout);
          if (devices.length) return resolve(devices);
        } catch (_) { /* fall through */ }
      }
      reject(new Error('Discovery timed out — no Tuya devices replied within 25 seconds'));
    }, 25000);

    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', (data) => { stderr += data.toString(); });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code === 0 && stdout.trim()) {
        try {
          resolve(parseScanOutput(stdout));
        } catch (e) {
          reject(new Error(`Failed to parse scan output: ${e.message}`));
        }
      } else if (stderr.trim()) {
        reject(new Error(stderr.trim()));
      } else {
        reject(new Error(`Scan process exited with code ${code}`));
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to start tinytuya scan: ${err.message}`));
    });
  });
}

/**
 * Probe a single Tuya device to verify LAN connectivity.
 *
 * @param {{dev_id: string, address: string, local_key: string, version?: string}} device
 * @returns {Promise<{success: boolean, dps?: object, error?: string}>}
 */
async function testTuyaDevice({ dev_id, address, local_key, version } = {}) {
  if (!dev_id || !address || !local_key) {
    return { success: false, error: 'Device ID, IP, and Local Key are required' };
  }

  const bridgePath = path.join(__dirname, 'tuya_bridge.py');
  const ver = version || '3.3';

  try {
    return await runBridge(bridgePath, ['test', dev_id, address, ENV_ARG, ver], { secrets: { TUYA_LOCAL_KEY: local_key } });
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/**
 * Batch-verify all Tuya device connections.
 * Tests each device's LAN connectivity and reports success/failure per device.
 *
 * @param {Array<{dev_id: string, address: string, local_key: string, version?: string, name?: string}>} devices
 * @returns {Promise<Array<{name: string, dev_id: string, success: boolean, dps?: object, error?: string}>>}
 */
async function verifyAllTuyaDevices(devices) {
  const results = [];
  for (const device of devices) {
    if (!device.dev_id || !device.address || !device.local_key) {
      results.push({ name: device.name || device.dev_id || 'unknown', dev_id: device.dev_id, success: false, error: 'Missing dev_id/address/local_key' });
      continue;
    }
    try {
      const res = await testTuyaDevice(device);
      results.push({ name: device.name || device.dev_id, dev_id: device.dev_id, ...res });
    } catch (e) {
      results.push({ name: device.name || device.dev_id, dev_id: device.dev_id, success: false, error: e.message });
    }
  }
  return results;
}

async function executeTuyaAction(deviceId, dpId, value) {
  const devices = JSON.parse(getConfig('tuya_devices') || '[]');
  // Lookup by NAME or dev_id (spec T4.x)
  const device = devices.find(d => d && (d.name === deviceId || d.dev_id === deviceId));
  if (!device || !device.enabled) return { error: 'Tuya device not found or disabled' };
  if (!device.local_key || !device.address) return { error: 'Tuya device missing local_key or IP' };
  if (!/^\d+$/.test(String(dpId))) return { error: `"${dpId}" is a function code, not a DP number: ${CODE_DP_HELP}` };

  // Never send the literal string 'undefined' — default to true (toggle) when missing
  const actionValue = (value === undefined || value === null) ? true : value;
  const version = device.version || '3.3';

  try {
    // Spec arg order: set <dev_id> <address> <local_key> <version> <dp_number> <value>
    const result = await runBridge(path.join(__dirname, 'tuya_bridge.py'), [
      'set', device.dev_id, device.address, ENV_ARG, version, String(dpId), String(actionValue)
    ], { secrets: { TUYA_LOCAL_KEY: device.local_key } });
    return result;
  } catch (e) {
    logger.error(`Tuya action error for ${deviceId}/DP${dpId}: ${e.message}`);
    return { error: e.message };
  }
}

module.exports = { pollTuyaDevices, generateQrCode, pollQrLogin, fetchDevicesOAuth, discoverTuyaDevices, testTuyaDevice, verifyAllTuyaDevices, executeTuyaAction };
