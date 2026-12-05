'use strict';
const checks = require('./_checks');
/**
 * Every relative require() in the server code points at a file that exists.
 *
 * Many requires sit inside a route handler, so a wrong path only fails when someone presses the button that runs it.
 * That happened when the dongle routes moved from server.js to routes/: './modules/dongle/...' stayed as it was, and
 * every dongle "Test connection" answered "Internal server error". This reads each file and resolves each path from
 * the file's own folder, so a moved file with stale paths fails here instead.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FOLDERS = ['routes', 'services', 'modules', 'scripts'];

function jsFiles(folder) {
  const out = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) out.push(full);
    }
  };
  if (fs.existsSync(folder)) walk(folder);
  return out;
}

const files = [path.join(ROOT, 'server.js'), ...FOLDERS.flatMap(f => jsFiles(path.join(ROOT, f)))];
let resolved = 0;
for (const file of files) {
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(/\brequire\(\s*'(\.{1,2}\/[^']+)'\s*\)/g)) {
    const target = match[1];
    let ok = true;
    try { require.resolve(path.resolve(path.dirname(file), target)); } catch (_) { ok = false; }
    assert.ok(ok, `${path.relative(ROOT, file)} requires '${target}', which does not exist`);
    resolved++;
  }
}
assert.ok(resolved > 300, `found the relative requires (${resolved})`);
checks.done();
