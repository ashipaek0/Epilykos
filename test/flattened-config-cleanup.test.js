'use strict';
const checks = require('./_checks');
/**
 * Leftover flattened settings (modules/database.js removeFlattenedConfigKeys): rows named like
 * "dongle_config[0][baud]", written by an early Settings save, are removed when the database opens;
 * real settings, the device lists included, are kept.
 */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epilykos-flattened-config-'));
process.chdir(tmp);
const database = require('../modules/database');

database.initializeDatabase();
const db = database.getDb();
const put = db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)');
const leftovers = ['dongle_config[0][enabled]', 'dongle_config[0][profile]', 'dongle_config[0][baud]',
  'rs232_devices[0][custom_path]', 'rs232_devices[0][name]', 'bms_devices[0][poll_interval]', 'odd]'];
for (const k of leftovers) put.run(k, k.endsWith('[enabled]') ? 'true' : 'x');
put.run('dongle_config', '[]');
put.run('rs232_devices', JSON.stringify([{ name: 'Inv', enabled: true, profile: 'p', serial_path: '/dev/ttyUSB0' }]));
put.run('dashboard_title', 'Home');
db.close();

database.initializeDatabase();
const keys = new Set(database.getDb().prepare('SELECT key FROM config').all().map(r => r.key));
for (const k of leftovers) assert.ok(!keys.has(k), `${k} removed`);
assert.strictEqual(database.getConfig('dongle_config'), '[]');
assert.strictEqual(JSON.parse(database.getConfig('rs232_devices'))[0].serial_path, '/dev/ttyUSB0', 'the real device list is kept');
assert.strictEqual(database.getConfig('dashboard_title'), 'Home');

// Opening again with nothing to remove changes nothing.
database.getDb().close();
database.initializeDatabase();
assert.strictEqual(database.getConfig('dashboard_title'), 'Home');

console.log('ok - flattened settings left by an early Settings save are removed on start; real settings are kept');
checks.done();
