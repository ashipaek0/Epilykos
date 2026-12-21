'use strict';
/**
 * API tokens: how scripts and agents (Hermes, Claude Code, Home Assistant, cron jobs) use the API
 * without the admin password or a browser session (Settings → Security → API tokens).
 *
 * A request sends `Authorization: Bearer ekt_…`. A valid token stands in for a signed-in session on
 * /api/* only, and skips the CSRF checks, which protect cookies a browser sends by itself; a browser
 * never sends this header by itself. A bad or revoked token gets 401 and is never treated as signed out.
 *
 * Each token has one scope:
 *   read      GET and HEAD, and checking or dry-running an automation in API v1 (they change nothing).
 *   control   read, plus automations, device settings through their profile limits, switch and
 *             selector actions, and dismissing notices (in API v1: automations and device settings).
 *             Counts as the Controls unlock, so changing devices still needs "Allow device changes"
 *             on the Controls page.
 *   admin     everything a signed-in session can do, except the list below.
 * Never allowed with any token: managing tokens, the admin password, two-step sign-in, signing in or
 * out, the setup wizard, downloading a backup, restoring, the Controls switches and unlock, raw
 * register writes, SSH, shutdown and factory reset, the network port and Wi-Fi, remote access,
 * remote backup settings and updates, saving the whole set of dashboards, and publishing a dashboard draft or
 * putting back an earlier dashboard. Those stay with someone who knows the password.
 *
 * Only a SHA-256 hash of each token is kept (a token is 256 random bits, so a slow hash adds nothing).
 * The token itself is shown once, when it is made. They are kept in data/api-tokens.json, not the
 * database, like two-step sign-in: restoring an older backup must not bring back a revoked token,
 * and a backup file passed to someone else must not carry working ones.
 *
 * @module modules/apiTokens
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { syncFd } = require('./fsSync');
const { logger } = require('./logger');

const PREFIX = 'ekt_';
const TOKEN_PATTERN = /^ekt_[A-Za-z0-9_-]{43}$/;
const SCOPES = ['read', 'control', 'admin'];
const MAX_TOKENS = 25;
const MAX_NAME = 40;
const TOUCH_EVERY_MS = 60 * 1000;   // "last used" is saved at most this often per token

// Paths are relative to /api, lower case, without a trailing slash (Express matches routes
// case-insensitively and ignores one trailing slash, so the checks must too).
const NEVER = [
  /^\/tokens(\/|$)/,
  /^\/login(\/|$)/, /^\/logout$/, /^\/wizard(\/|$)/, /^\/two-step(\/|$)/,
  /^\/backup(\/|$)/, /^\/restore(\/|$)/, /^\/restore-jobs(\/|$)/, /^\/snapshots\/restore(\/|$)/,
  /^\/controls\/(unlock|lock|switches|raw-write)$/,
  /^\/system\/(ssh(\/|$)|shutdown$|factory-reset$|port$|wifi-setup$)/,
  // A dashboard an agent drafted goes live only when a person publishes it (modules/dashboardDrafts.js).
  /^\/v1\/dashboard-drafts\/[^/]+\/publish$/, /^\/v1\/dashboard-history\/[^/]+\/restore$/
];
// Read-only for every token: writes here stay with the password.
// The whole set of dashboards is read-only too: an agent drafts a dashboard instead (API v1), and a person publishes it.
const READ_ONLY = [/^\/remote(\/|$)/, /^\/cloud-backup(\/|$)/, /^\/updates(\/|$)/, /^\/dashboard-config(\/|$)/];
// Writes that change nothing (checking and testing an automation, checking a dashboard card): any token, read included.
// The MCP server (modules/mcpServer.js) takes every message as a POST and offers each token only the tools its
// scope allows, so any token may post to it.
const READ_WRITES = [/^\/v1\/automations\/(validate|dry-run)$/, /^\/v1\/cards\/check$/, /^\/mcp$/];
// What a control token may change.
const CONTROL_WRITES = [
  /^\/automations(\/|$)/,
  /^\/controls\/(change|read|luxpower-verification)$/,
  /^\/action$/,
  /^\/notices(\/|$)/,
  // API v1 (routes/v1.js): automations and device settings.
  /^\/v1\/automations(\/|$)/,
  /^\/v1\/devices\/[^/]+\/settings\/[^/]+$/,
  /^\/v1\/dashboard-drafts(\/[^/]+)?$/
];

function hash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }

function stateFile() {
  return process.env.API_TOKENS_FILE || path.join(__dirname, '..', 'data', 'api-tokens.json');
}

// The tokens, read once from the file and kept here; every change writes the file again.
let cache = null, cacheFile = null;
function rows() {
  const file = stateFile();
  if (cache && cacheFile === file) return cache;
  let loaded = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed.tokens)) loaded = parsed.tokens.filter(t => t && typeof t.hash === 'string' && SCOPES.includes(t.scope));
  } catch (e) {
    // No file yet is normal. A broken one lets no token in rather than guessing; making one rewrites it.
    if (e.code !== 'ENOENT') logger.error('Could not read the API tokens file, so no token works until one is made: ' + e.message);
  }
  cache = loaded; cacheFile = file;
  return cache;
}
function save(next) {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify({ tokens: next })); syncFd(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  cache = next; cacheFile = file;
}

function publicRecord(row) {
  return { id: row.id, name: row.name, scope: row.scope, hint: row.hint, createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt || null, lastUsedFrom: row.lastUsedFrom || null };
}

/** Every token, newest first, without hashes. */
function list() {
  return rows().slice().sort((a, b) => b.createdAt - a.createdAt).map(publicRecord);
}

function inputError(message) { const e = new Error(message); e.status = 400; return e; }

/** Makes a token. Returns { token, record }; the token is never stored and can't be shown again. */
function create({ name, scope } = {}) {
  const clean = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!clean) throw inputError('Give the token a name, such as the agent or script that will use it.');
  if (clean.length > MAX_NAME) throw inputError(`Keep the name to ${MAX_NAME} characters.`);
  if (!SCOPES.includes(scope)) throw inputError('Choose what the token may do: read, control or admin.');
  const current = rows();
  if (current.some(t => t.name.toLowerCase() === clean.toLowerCase())) throw inputError('A token with that name already exists.');
  if (current.length >= MAX_TOKENS) throw inputError(`There are already ${MAX_TOKENS} tokens. Revoke one you no longer use first.`);
  const token = PREFIX + crypto.randomBytes(32).toString('base64url');
  const row = { id: crypto.randomBytes(8).toString('hex'), name: clean, scope, hash: hash(token),
    hint: token.slice(-4), createdAt: Date.now() };
  save(current.concat([row]));
  logger.info(`API token "${clean}" made (${scope})`);
  return { token, record: publicRecord(row) };
}

/** Revokes a token at once. Whether there was one with that id. */
function revoke(id) {
  const current = rows();
  const row = current.find(t => t.id === String(id));
  if (!row) return false;
  save(current.filter(t => t !== row));
  lastTouch.delete(row.id);
  logger.info(`API token "${row.name}" revoked`);
  return true;
}

/** The token's record, or null when it is malformed, unknown or revoked. */
function verify(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  const h = Buffer.from(hash(token), 'hex');
  const row = rows().find(t => t.hash.length === 64 && crypto.timingSafeEqual(Buffer.from(t.hash, 'hex'), h));
  return row ? publicRecord(row) : null;
}

const lastTouch = new Map();
function touch(record, from) {
  const now = Date.now();
  if (now - (lastTouch.get(record.id) || 0) < TOUCH_EVERY_MS) return;
  lastTouch.set(record.id, now);
  try {
    save(rows().map(t => (t.id === record.id ? { ...t, lastUsedAt: now, lastUsedFrom: String(from || '').slice(0, 64) } : t)));
  } catch (e) { logger.warn('Could not save when an API token was last used: ' + e.message); }
}

/** The request path under /api, ready for the checks: lower case, one slash at a time, no trailing slash. */
function normalise(apiPath) {
  let p = String(apiPath || '/').split('?')[0];
  try { p = decodeURIComponent(p); } catch (_) { /* keep it encoded; still checked below */ }
  p = p.toLowerCase().replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p.startsWith('/') ? p : '/' + p;
}

/** Why `scope` may not make this request, or null when it may. `apiPath` is the path under /api. */
function refusal(scope, method, apiPath) {
  const raw = String(apiPath || '/').split('?')[0].toLowerCase().replace(/\/{2,}/g, '/').replace(/(.)\/+$/, '$1');
  const paths = [normalise(apiPath), raw];
  const any = list => paths.some(p => list.some(re => re.test(p)));
  if (any(NEVER)) return 'API tokens cannot do this. Sign in to Epilykos with the password instead.';
  const reading = method === 'GET' || method === 'HEAD';
  if (reading) return null;
  if (any(READ_WRITES)) return null;
  if (any(READ_ONLY)) return 'API tokens can read this but not change it. Sign in to Epilykos with the password instead.';
  if (scope === 'admin') return null;
  if (scope === 'control' && any(CONTROL_WRITES)) return null;
  return scope === 'control'
    ? 'This token may change automations, device settings and notices only. Use an admin token or sign in.'
    : 'This token is read-only.';
}

// The token from `Authorization: Bearer …`; '' for a Bearer header without one; null for no header or
// another kind (a proxy in front with Basic sign-in passes its own header through, and must keep working).
function bearer(req) {
  const h = req.headers && req.headers.authorization;
  if (typeof h !== 'string' || !/^\s*Bearer(\s|$)/i.test(h)) return null;
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(h);
  return m ? m[1] : '';
}

/**
 * Express middleware, before the session and CSRF middleware. On /api/* with a bearer token:
 * a valid token that may make the request gets req.apiToken and a session object that reads as
 * signed in (never saved, and no cookie is sent back); anything else is answered here.
 */
function middleware(req, res, next) {
  const url = req.originalUrl || req.url || '';
  if (!/^\/api(\/|\?|$)/i.test(url)) return next();
  const token = bearer(req);
  if (token === null) return next();
  const record = token ? verify(token) : null;
  if (!record) {
    logger.warn(`Refused an unknown or revoked API token from ${req.ip}`);
    return res.status(401).json({ error: 'This API token is not valid. It may have been revoked.', code: 'invalid_token' });
  }
  const apiPath = url.replace(/^\/api/i, '') || '/';
  const why = refusal(record.scope, req.method, apiPath);
  if (why) {
    logger.warn(`API token "${record.name}" refused: ${req.method} ${url.split('?')[0]}`);
    return res.status(403).json({ error: why, code: 'forbidden', scope: record.scope });
  }
  touch(record, req.ip);
  req.apiToken = record;
  req.session = { authenticated: true, apiToken: record.name };
  // The scope is the unlock for control and admin tokens; "Allow device changes" still applies.
  if (record.scope !== 'read') req.session.controlsUnlockedUntil = Date.now() + 60 * 1000;
  if (req.method !== 'GET' && req.method !== 'HEAD') logger.info(`API token "${record.name}": ${req.method} ${url.split('?')[0]}`);
  next();
}

/** Runs `fn` (session or CSRF middleware) only for requests that didn't come in with a token. */
function unlessToken(fn) {
  return (req, res, next) => (req.apiToken ? next() : fn(req, res, next));
}

module.exports = { SCOPES, create, list, revoke, verify, refusal, middleware, unlessToken };
