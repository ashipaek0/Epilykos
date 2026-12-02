#!/usr/bin/env node
'use strict';
const checks = require('./_checks');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'public/js/ws-manager.js'), 'utf8');
const script = source.replace(/^export /gm, '');
const sockets = [];
const timers = [];
const errors = [];
const debug = [];
class StubWebSocket {
  constructor(url) { this.url = url; sockets.push(this); }
  close() {}
}
const context = {
  window: { location: { protocol: 'http:', host: 'example.test' } },
  WebSocket: StubWebSocket,
  console: { error: (...args) => errors.push(args), debug: (...args) => debug.push(args), warn() {} },
  setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
  clearTimeout() {}, Math,
  indexedDB: {}, navigator: {}, document: {}, self: {}
};
vm.runInNewContext(script, context);
let openCount = 0;
context.connectWebSocket({ onMessage() {}, onOpen() { openCount++; } });
const first = sockets[0];
const rawEvent = { type: 'error', target: first };
first.onerror(rawEvent);
first.onerror(rawEvent);
assert.strictEqual(errors.length, 1, 'errors in one outage are logged once');
assert.strictEqual(errors[0].length, 1, 'log is one concise string, not an event');
assert.strictEqual(errors[0][0], '[WSManager] Connection failed; retrying');
first.onclose();
// Each attempt also has a 5 s limit of its own (CONNECT_TIMEOUT_MS); the reconnect is the other timer.
const retries = timers.filter(t => t.delay !== 5000);
assert.strictEqual(retries.length, 1, 'close still schedules reconnect');
assert.strictEqual(retries[0].delay >= 1000 && retries[0].delay < 1300, true);
retries[0].fn();
const second = sockets[1];
second.onopen();
assert.strictEqual(openCount, 1, 'onOpen callback runs when the WebSocket opens');
second.onerror(rawEvent);
assert.strictEqual(errors.length, 2, 'open resets suppression for a later outage');
assert.deepStrictEqual(errors[1], ['[WSManager] Connection failed; retrying']);
console.log('PASS ws-error-reporting: outage logging and reconnect behavior');
checks.done();
