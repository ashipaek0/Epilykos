'use strict';
const checks = require('./_checks');
// The profile checker: what it rejects, and that every shipped Modbus profile passes it.
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const { checkProfile } = require('../modules/profileCheck');

const reg = (o) => Object.assign({ metric: 'pv_power', address: 1, type: 'uint16', scale: 1, unit: 'W', label: 'PV power' }, o);
const good = (regs) => ({ name: 'Test', connection: 'rtu', defaultUnitId: 1, registers: regs || [reg()] });
const errs = (p) => checkProfile(p).filter(f => f.level === 'error');
const has = (p, re) => checkProfile(p).some(f => re.test(f.message));

assert.deepEqual(checkProfile(good()), [], 'a clean profile has no findings');
assert.ok(errs(null).length && errs([]).length, 'not an object');
assert.ok(has({ ...good(), name: ' ' }, /needs a name/));
assert.ok(has({ ...good(), connection: 'serial' }, /"rtu".*"tcp"/));
assert.ok(has({ ...good(), defaultUnitId: 0 }, /1 to 247/));
assert.ok(has({ ...good(), defaultUnitId: 1.5 }, /1 to 247/));
assert.ok(has({ ...good(), status: 'great' }, /status, when given/));
assert.equal(errs({ ...good(), status: 'unverified', source: 'Vendor protocol v1.2' }).length, 0, 'status and source are allowed');
assert.ok(has({ ...good(), registers: [] }, /at least one/));
assert.ok(has({ ...good(), function: 'coil' }, /holding.*input/));
assert.ok(has({ ...good(), wordOrder: 'backwards' }, /msw_first/));
assert.equal(errs({ ...good(), function: 'input', wordOrder: 'lsw_first' }).length, 0, 'profile-level function and word order');
assert.ok(has(good([reg({ function: 'x' })]), /function must be/));
assert.ok(has(good([reg({ type: 'uint32', word_order: 'x' })]), /word_order must be/));
assert.equal(checkProfile(good([reg({ word_order: 'lsw_first' })])).find(f => /only matters for 32/.test(f.message)).level, 'warn', 'word order on a 16-bit value');
assert.equal(errs(good([reg({ type: 'uint32', word_order: 'lsw_first', function: 'input' })])).length, 0);
// Holding and input registers are separate address spaces: the same number may appear in both.
assert.equal(errs(good([reg({ metric: 'a', address: 5 }), reg({ metric: 'b', address: 5, function: 'input' })])).length, 0);
assert.ok(has(good([reg({ metric: 'a', address: 5, function: 'input' }), reg({ metric: 'b', address: 5, function: 'input' })]), /shares address/));
assert.ok(has({ ...good([reg({ metric: 'a', type: 'uint32', address: 5 }), reg({ metric: 'b', address: 6 })]), function: 'input' }, /inside/), 'profile-level function applies to the overlap check');

assert.ok(has(good([reg({ metric: 'PV Power' })]), /lower-case/));
assert.ok(has(good([reg(), reg({ address: 2 })]), /already used/), 'duplicate metric names');
assert.ok(has(good([reg({ type: 'float' })]), /type must be one of/));
assert.ok(has(good([reg({ address: -1 })]), /0 to 65535/));
assert.ok(has(good([reg({ address: 70000 })]), /0 to 65535/));
assert.ok(has(good([reg({ address: '33000' })]), /0 to 65535/), 'an address given as text');
assert.ok(has(good([reg({ scale: 0 })]), /non-zero/));
assert.ok(has(good([reg({ scale: '0.1' })]), /non-zero number/));
assert.ok(has(good([reg({ label: '' })]), /label/));
assert.ok(has(good([reg({ unit: undefined })]), /unit must be text/));
assert.equal(checkProfile(good([reg({ scale: 100000 })])).find(f => /unusual/.test(f.message)).level, 'warn', 'odd scale is a warning');
assert.equal(checkProfile(good([reg({ unit: 'furlongs' })])).find(f => /not one the app knows/.test(f.message)).level, 'warn');
assert.ok(has(good([reg({ colour: 'red' })]), /not a field the poller reads/));

// 32-bit values cover the next register; 64-bit the next three.
assert.ok(has(good([reg({ type: 'int32', metric: 'a', address: 10 }), reg({ metric: 'b', address: 11 })]), /inside/));
assert.ok(has(good([reg({ type: 'uint64', metric: 'a', address: 10 }), reg({ metric: 'b', address: 13 })]), /inside/));
assert.equal(errs(good([reg({ type: 'uint64', metric: 'a', address: 10 }), reg({ metric: 'b', address: 14 })])).length, 0);
assert.ok(has(good([reg({ metric: 'a', address: 5 }), reg({ metric: 'b', address: 5 })]), /shares address/), 'two metrics at one address');
assert.equal(errs(good([reg({ type: 'uint32', metric: 'a', address: 10 }), reg({ metric: 'b', address: 12 })])).length, 0, 'a neighbour right after the pair is fine');

// Text entries say how many registers they cover, and take part in the overlap check.
assert.equal(checkProfile(good([reg({ type: 'ascii', count: 5, address: 3 }), reg({ metric: 'b', address: 8 })])).length, 0);
assert.ok(has(good([reg({ type: 'ascii' })]), /needs count/));
assert.ok(has(good([reg({ metric: 'a', type: 'hex', count: 3, address: 3 }), reg({ metric: 'b', address: 5 })]), /inside/));

// Settings: a mistake in one reaches a real device.
const setting = (o) => Object.assign({ name: 'limit', register: '0x00E6', label: 'Limit', description: 'What it does.', kind: 'value', min: 0, max: 10, step: 1, scale: 1 }, o);
const withSettings = (list, o) => ({ ...good(), identity: { register: 0, allowed: { 1: 'x' }, name: 'x' }, write_function: 16, writable_registers: list, ...o });
assert.equal(checkProfile(withSettings([setting()])).length, 0);
assert.ok(has(withSettings([setting()], { identity: undefined }), /must say what the device identifies as/));
assert.ok(has(withSettings([setting()], { write_function: 5 }), /6 or 16/));
assert.ok(has(withSettings([setting({ max: undefined })]), /min, max, step and scale/));
assert.ok(has(withSettings([setting({ kind: 'bitfield' })]), /needs mask/));
assert.ok(has(withSettings([setting({ kind: 'enum' })]), /needs options/));
assert.ok(has(withSettings([setting({ kind: 'time_hhmm', step_minutes: 7 })]), /divide an hour/));
assert.ok(has(withSettings([setting({ step_minutes: 5 })]), /divide an hour/));
{
  const entry = o => ({ ...good().registers[0], ...o });
  const regs = list => ({ ...good(), registers: list });
  const split = entry({ metric: 'total', address: 78, type: 'uint32', gap: 1 });
  assert.equal(checkProfile(regs([split, entry({ metric: 'between', address: 79, type: 'uint16' })])).length, 0, 'what lies between is not the total\'s');
  assert.ok(has(regs([split, entry({ metric: 'inside', address: 80, type: 'uint16' })]), /shares address 80/));
  assert.ok(has(regs([entry({ type: 'uint16', gap: 1 })]), /gap is for/));
  assert.ok(has(regs([entry({ type: 'uint32', mask: 15 })]), /mask is for/));
}
assert.ok(has(withSettings([setting({ register: 'x' })]), /address from 0 to 65535/));
assert.ok(has(withSettings([setting({ description: '' })]), /label and a description/));
assert.ok(has(withSettings([setting({ below: 'gone' })]), /not in the list/));
assert.ok(has(withSettings([setting(), setting()]), /name of its own/));

// Every shipped Modbus profile passes, with no allowances.
const KNOWN = {};
const dir = path.join(__dirname, '..', 'profiles');
let n = 0;
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
  const found = errs(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  const allowed = KNOWN[f] || [];
  const left = found.filter(x => !allowed.some(re => re.test(x.where)));
  assert.deepEqual(left, [], `${f} should pass the profile checker`);
  n++;
}
assert.ok(n >= 14, 'looked at the shipped profiles');
console.log('ok - profile checker');
checks.done();
