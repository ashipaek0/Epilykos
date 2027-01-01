'use strict';
/**
 * The Bluetooth battery types offered in Settings (public/settings.js).
 * - they are the types of the library version that is installed: a new version may add or drop some;
 * - every one gets through the server's and the helper's check of a type's name;
 * - a saved type is the one selected, also when the list does not know it.
 */
const checks = require('./_checks');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const source = read('public/settings.js');
const from = source.indexOf('const BMS_TYPES_COMMON'), to = source.indexOf('function renderBmsDevice');
const escapeHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const { types, options } = vm.runInNewContext(`${source.slice(from, to)}; ({ types: [...BMS_TYPES_COMMON, ...BMS_TYPES_OTHER], options: bmsTypeOptions })`, { escapeHtml });

// aiobmsble 0.29.0 has 49 modules ending in _bms, one of them (dummy_bms) for its own tests. On a new version, list them
// again (ls aiobmsble/bms/*_bms.py), update public/settings.js, and then these two lines.
assert.match(read('modules/ble/requirements.txt'), /^aiobmsble==0\.29\.0$/m);
assert.equal(types.length, 48);

const allowed = new RegExp(/const BMS_TYPE_RE = \/(.+)\/;/.exec(read('modules/bms.js'))[1]);
for (const [type, label] of types) {
  assert.match(type, allowed);
  assert.ok(label && type !== 'dummy_bms');
}
assert.equal(new Set(types.map(t => t[0])).size, types.length, 'no type twice');
assert.equal(new Set(types.map(t => t[1])).size, types.length, 'no name twice');

const selected = html => [...html.matchAll(/value="([^"]*)" selected/g)].map(m => m[1]);
assert.deepEqual(selected(options('')), ['']);
assert.deepEqual(selected(options(undefined)), ['']);
assert.deepEqual(selected(options('renogy_bms')), ['renogy_bms']);
assert.deepEqual(selected(options('future_bms')), ['future_bms']);
assert.equal((options('').match(/<option /g) || []).length, 49);
assert.ok(options('"><b>').includes('&quot;>&lt;b>'));

console.log('# bms-type-list: all passed');
checks.done();
