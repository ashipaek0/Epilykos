/**
 * Epilykos: the server. Start it with `node server.js`.
 *
 * This file wires everything together; the work itself lives in modules/ and routes/.
 * In order, it:
 *   1. sets up Express: health check, rate limits, logging, sessions, CSRF protection;
 *   2. opens the database and starts the background jobs (sources, snapshots, retention...);
 *   3. serves the pages and their files;
 *   4. runs the live connection (WebSocket) that pushes readings to open dashboards;
 *   5. polls every source every 30 seconds;
 *   6. mounts the API routes;
 *   7. shuts down cleanly on SIGTERM / SIGINT.
 *
 * @module server
 */
require('dotenv').config({ quiet: true });
const express = require('express');
const compression = require('compression');
const session = require('express-session');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const morgan = require('morgan');
const WebSocket = require('ws');
const http = require('http');
const { logger } = require('./modules/logger');
const databaseWork = require('./modules/databaseWork');
const { PollingManager } = require('./services/PollingManager');
const { createLivePush } = require('./modules/livePush');
const { planBroadcast, MAX_MESSAGE_BYTES } = require('./modules/broadcastPlan');
const { timeZoneName } = require('./modules/localTime');
const { initializeDatabase, getConfig, setConfig, getDb, startMetricAutoFlush, stopMetricAutoFlush, flushSync, flushMetrics, onMetricsFlushed, migrateSecretsToEncrypted } = require('./modules/database');

/**
 * What changed between two dashboard states, so open pages are sent only the changes.
 *   - objects: only the keys whose values changed (looked into, level by level);
 *   - a key that was removed comes back as null;
 *   - arrays: the whole array when anything in it changed;
 *   - anything else: the new value when it isn't identical.
 * Returns {} when nothing changed.
 */
function computeDelta(current, previous) {
  if (current === previous) return {};
  if (current === null || previous === null) return current;
  if (typeof current !== 'object' || typeof previous !== 'object') return current;
  if (Array.isArray(current) !== Array.isArray(previous)) return current;
  
  if (Array.isArray(current)) {
    // Arrays: whole-array on any length/item difference (simple, correct)
    if (current.length !== previous.length) return current;
    for (let i = 0; i < current.length; i++) {
      const c = current[i];
      const p = previous[i];
      if (c === p) continue;
      if (c !== null && p !== null && typeof c === 'object' && typeof p === 'object') {
        const sub = computeDelta(c, p);
        const empty = (typeof sub === 'object' && sub !== null && !Array.isArray(sub) && Object.keys(sub).length === 0);
        if (!empty) return current;
      } else {
        // Primitives (or null) differ by strict !== → whole array
        return current;
      }
    }
    return {};
  }

  // Object case: primitives → strict ===; plain objects → recurse (sub-delta
  // only when non-empty); arrays → whole-array on any difference;
  // deleted keys → null; added keys → value.
  const delta = {};
  let hasChanges = false;
  for (const key of Object.keys(current)) {
    if (!(key in previous)) {
      delta[key] = current[key];
      hasChanges = true;
      continue;
    }
    const c = current[key];
    const p = previous[key];
    if (c === p) continue;
    const cIsObj = (c !== null && typeof c === 'object' && !Array.isArray(c));
    const pIsObj = (p !== null && typeof p === 'object' && !Array.isArray(p));
    if (cIsObj && pIsObj) {
      const subDelta = computeDelta(c, p);
      if (Object.keys(subDelta).length > 0) {
        delta[key] = subDelta;
        hasChanges = true;
      }
    } else if (Array.isArray(c) && Array.isArray(p)) {
      const arrDelta = computeDelta(c, p);
      const empty = (typeof arrDelta === 'object' && arrDelta !== null && !Array.isArray(arrDelta) && Object.keys(arrDelta).length === 0);
      if (!empty) {
        delta[key] = c;
        hasChanges = true;
      }
    } else if (c !== p) {
      // Primitives, null, or type-mismatched values differ → assign value
      delta[key] = c;
      hasChanges = true;
    }
  }
  for (const key of Object.keys(previous)) {
    if (!(key in current)) {
      // Key deleted - represent as null to signal removal
      delta[key] = null;
      hasChanges = true;
    }
  }
  return hasChanges ? delta : {};
}

module.exports.computeDelta = computeDelta;   // for the tests
const { isAuthenticated, csrfProtection } = require('./modules/sessionAuth');
const { setupMqtt, mqttClients } = require('./modules/mqtt');
const { loadProfiles } = require('./modules/modbus');
const { loadRs232Profiles, shutdownRs232, restartRs232Streaming } = require('./modules/rs232');
const { clearForecastCache } = require('./modules/solar');
const { backupDatabase, restoreDatabase, startSnapshotScheduler, stopSnapshotScheduler, listSnapshots, restoreFromSnapshot, checkpointWal } = require('./modules/backup');
const { startExternalPolling, stopExternalPolling } = require('./modules/external');
const { startBmsPolling, stopBmsPolling } = require('./modules/bms');
const { startBmsWiredPolling, stopBmsWiredPolling } = require('./modules/bmsWired');
const { startDonglePolling, stopDonglePolling } = require('./modules/dongle');
const pvoutput = require('./modules/pvoutput');
const notifications = require('./modules/notifications');
const { router: metricsRouter, buildDashboardState, sharedDashboardState } = require('./routes/metrics');
const entityCatalog = require('./modules/entityCatalog');
const { bundledProfilePath } = require('./modules/bundledProfiles');
const { updateInverterMetrics } = require('./modules/inverterSetup');
const publicMetrics = require('./modules/publicMetrics');

// ── 1. Express and its middleware ──────────────────────────────────────

const app = express();
app.disable('x-powered-by');   // do not announce the framework
// What to believe about X-Forwarded-For (rate limits, Secure cookie): see modules/trustProxy.js.
app.set('trust proxy', require('./modules/trustProxy').resolveTrustProxy(process.env.TRUST_PROXY));
app.use((req, res, next) => databaseWork.run(next));   // so a restore can tell old requests from new
const PORT = process.env.PORT || 3000;

// Health probe first: never rate-limited, never logged per request (it is
// polled every 30 s by Docker/Podman).
app.use(require('./routes/health').router);

// Global rate limiter — 2000 API requests per 15 min per IP. Pages and their
// files don't count: one dashboard load fetches ~100 scripts, styles and
// images, so counting them locked people out (a blank 429 page) after a dozen
// reloads, and everyone at once behind a reverse proxy. Login has its own limit.
const globalLimiter = require('express-rate-limit').rateLimit({ windowMs: 15 * 60 * 1000, limit: 2000, standardHeaders: 'draft-6', legacyHeaders: false, skip: req => (req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api/') });
app.use(globalLimiter);

// One log line per request. Settings → Logs polls every few seconds, so its own requests aren't
// logged (they would fill the log with themselves).
// The address is logged without the value of a secret in it (a token in a query, the PVOutput webhook address).
morgan.token('url', req => require('./modules/logRedact').redactUrl(req.originalUrl || req.url));
app.use(morgan('combined', { stream: logger.stream, skip: req => req.originalUrl.startsWith('/api/logs') }));

// Compression (gzip + brotli)
app.use(compression());

// The secret that signs session cookies: SESSION_SECRET, or one made once and kept in
// data/session-secret, so people stay signed in across restarts.
const SESSION_SECRET_FILE = path.join(__dirname, 'data', 'session-secret');
function loadSessionSecret() {
  if (process.env.SESSION_SECRET) {
    logger.info('Using SESSION_SECRET from environment variable');
    return process.env.SESSION_SECRET;
  }
  logger.warn('⚠️  SESSION_SECRET env var not set — using persistent file-based secret');
  try {
    if (fs.existsSync(SESSION_SECRET_FILE)) {
      const saved = fs.readFileSync(SESSION_SECRET_FILE, 'utf8').trim();
      if (!saved) throw new Error('Empty secret file');
      return saved;
    }
    const made = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(SESSION_SECRET_FILE), { recursive: true });
    fs.writeFileSync(SESSION_SECRET_FILE, made, { mode: 0o600 });
    logger.info('Generated new session secret and saved to data/session-secret');
    return made;
  } catch (err) {
    // Can't keep one: use a fresh secret for this run (everyone signs in again after a restart).
    logger.error('Failed to read/write session secret file, falling back to ephemeral:', err.message);
    return crypto.randomBytes(32).toString('hex');
  }
}
const sessionSecret = loadSessionSecret();

// Session middleware. Sessions are stored in SQLite (modules/sessionStore.js)
// so they survive a restart, matching the persistent secret above.
const { createSessionStore } = require('./modules/sessionStore');
const sessionStore = createSessionStore(session);
const sessionMiddleware = session({
  store: sessionStore,
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  // 'auto': Secure whenever the request is HTTPS (directly or via the reverse
  // proxy — trust proxy is set above), so plain-HTTP LAN access keeps working.
  // sameSite 'lax' keeps the cookie off cross-site subrequests (CSRF defence in
  // depth next to the X-Requested-With check in csrfProtection).
  cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax', maxAge: 24 * 60 * 60 * 1000 }
});
// API tokens (modules/apiTokens.js) come first: a request with `Authorization: Bearer ekt_…` on /api/*
// is let in or refused by its token alone, and never gets a session cookie or the CSRF checks.
const apiTokens = require('./modules/apiTokens');
app.use(apiTokens.middleware);
app.use(apiTokens.unlessToken(sessionMiddleware));

// Guard every unsafe request after sessions and before any route.
app.use(apiTokens.unlessToken(csrfProtection));

// ── 2. Database and background jobs ────────────────────────────────────

initializeDatabase();
// Whether visitors may read every reading (Settings → Appearance): on for an install that already exists, off for a new one.
try { require('./modules/publicMetrics').ensureDefault(); } catch (e) { logger.warn('Could not set the default for sharing readings: ' + e.message); }
require('./routes/remote').init();
require('./modules/dbCheck').start();
loadProfiles(); loadRs232Profiles();
try { migrateSecretsToEncrypted(); } catch (e) { logger.warn('Secret migration failed:', e.message); }

// Stopping and starting everything that uses the database. A restore pauses it all before swapping
// the database and resumes it after; start-up uses resume() too. Both must be synchronous.
const restoreLifecycle = {
  pause() {
    stopExternalPolling(); stopBmsPolling(); stopBmsWiredPolling(); stopDonglePolling();
    stopMetricAutoFlush(); pvoutput.stop(); notifications.stop(); require('./modules/automations').stop();
    require('./modules/updates').stop();
    shutdownRs232().catch(e => logger.warn('RS232 pause: ' + e.message));
    require('./modules/combinedMetrics').flushPartDays();
    require('./modules/influx/service').stop();
  },
  resume() {
    sessionStore._db();
    require('./modules/metricSanity').reloadState();
    clearForecastCache();
    require('./modules/circuitBreaker').resetAll();
    require('./routes/logs').init();
    try { require('./modules/profileMoves').moveSavedMappings(); } catch (e) { logger.warn('Moving saved mappings failed:', e.message); }   // also for a restored older backup
    restartRs232Streaming();
    updateInverterMetrics();
    startExternalPolling(); startBmsPolling(); startBmsWiredPolling(); startDonglePolling();
    startMetricAutoFlush(); pvoutput.start(); notifications.init(); require('./modules/automations').start();
    require('./modules/solar').startForecastRefresh();   // keeps the forecast readings current for automations
    require('./modules/installPing').start();   // anonymous daily install count, official builds only (README)
    require('./modules/updates').start();
    require('./routes/health').checkHealth();
    require('./modules/influx/service').start();
  }
};
databaseWork.run(() => { setupMqtt(); restoreLifecycle.resume(); require('./modules/haDiscoveryService').start(); });
const restoreUploads = require('./modules/restoreUploads').createRestoreUploadManager({
  lifecycle: restoreLifecycle,
  captureSession: sid => sessionStore.captureForRestore(sid),
  restoreSession: record => sessionStore.restoreCaptured(record),
  onFatal(error) {
    logger.error('Restore requires supervisor recovery: ' + error.message);
    const timer = setTimeout(() => process.exit(1), 1000); timer.unref();
  }
});
const stopRestoreStagingCleanup = require('./modules/restoreStaging').startRestoreStagingCleanup('./data');
startSnapshotScheduler();
// Raw readings older than 30 days become 5-minute summaries (metrics_5m,
// history_5m), which the chart and table readers use past that point.
const retention = new (require('./modules/retentionJob').RetentionManager)().start();
// A metric deleted just before a restart: finish removing its stored readings.
setTimeout(() => require('./modules/metricHistoryPurge').resume(), 30 * 1000).unref();

// Once an hour, fold SQLite's write-ahead log back into the database so it doesn't keep growing.
const walCheckpointInterval = setInterval(() => {
  try { checkpointWal(); } catch (e) { logger.warn('Periodic WAL checkpoint failed:', e.message); }
}, 60 * 60 * 1000);

// Uploads for restore and import: modules/uploads.js (a private folder, .db and .json only, 50 MB).
const uploads = require('./modules/uploads').createUploads();
const { upload, uploadedFilePath } = uploads;

// ── 3. Pages and their files ───────────────────────────────────────────

// Security headers (including the Content-Security-Policy) on every response.
app.use(require('./modules/securityHeaders').middleware());
// The editor and Settings pages are only served through their signed-in routes.
app.get('/editor.html', (req, res) => res.redirect('/editor'));
app.get('/settings.html', (req, res) => res.redirect('/settings'));
// Signed-in pages (card showcase, device controls) and their files — every
// request under them needs a session, whatever the method or sub path.
const { mountPrivatePages, ownsPrivatePath } = require('./routes/privatePages');
mountPrivatePages(app);
// The dashboard page, with its modules listed up front (modules/pagePreload.js).
// Ahead of express.static, which would otherwise answer / with the plain file.
const { sendPage } = require('./modules/pagePreload');
app.get(['/', '/index.html'], (req, res) => sendPage(res, path.join(__dirname, 'public', 'index.html'), '/'));
// A year's recap: the dashboard with the recap open over it.
app.get(/^\/recap\/(\d{4})\/?$/, (req, res) => res.redirect(302, `/?recap=${req.params[0]}`));
// Each module page's scripts as one file (modules/pageBundles.js); signed-in
// pages' bundles are under /private/bundles/ (routes/privatePages.js).
const pageBundles = require('./modules/pageBundles');
app.get('/bundles/:file', (req, res, next) => { if (!pageBundles.serveBundle(req, res, req.path)) next(); });
pageBundles.prebuild(['/js/main.js', '/js/editor.js', '/private/js/controls.js', '/private/js/showcase.js']);
// Everything in public/. Pages, scripts and styles are checked for changes on every load (a cheap
// "not modified" when nothing changed), so an update shows at once; icons and fonts are cached an hour.
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (/\.(html|js|css|json|webmanifest)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));
// The editor's grid library, from the installed package rather than a CDN
// (a slow or blocked CDN left the editor blank; its script is render-blocking).
app.use('/vendor/gridstack', express.static(path.join(__dirname, 'node_modules', 'gridstack', 'dist'), {
  maxAge: '1h', index: false,
  setHeaders(res, filePath) { if (/\.(js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache'); }
}));
// Chart.js and its date adapter, self-hosted (was a CDN) so charts work offline
// and the CSP needs no external script origin.
app.use('/vendor/chartjs', express.static(path.join(__dirname, 'node_modules', 'chart.js', 'dist'), { maxAge: '7d', index: false }));
app.use('/vendor/chartjs-adapter-date-fns', express.static(path.join(__dirname, 'node_modules', 'chartjs-adapter-date-fns', 'dist'), { maxAge: '7d', index: false }));
app.use(express.json());
app.get('/api/csrf-token', require('./modules/csrfProtection').csrfToken);

// Express 5 leaves req.body undefined when a request has no JSON body; routes expect {}.
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// ── 4. The live connection (WebSocket) ────────────────────────────────

const server = http.createServer(app);

// WebSocket limits. The live state is public, but anyone on the network (or any web page
// opened on a computer that can reach this one) could otherwise hold unlimited connections
// open, each costing a state build and every later broadcast, and send huge messages.
const WS_MAX_PAYLOAD = 64 * 1024;   // clients send nothing the server reads
const WS_MAX_CLIENTS = 150;
const WS_MAX_PER_ADDRESS = 30;      // browser tabs behind one address
const WS_PING_MS = 30 * 1000;
const wsPerAddress = new Map();

/** The client's address as Express reports it (a forwarded address only from a trusted proxy). */
function wsClientAddress(req) {
  const asRequest = Object.create(app.request);
  asRequest.app = app; asRequest.headers = req.headers; asRequest.connection = req.socket; asRequest.socket = req.socket;
  return asRequest.ip || req.socket.remoteAddress || '';
}

/** A page may open the socket only from the site that served it (browsers do not apply CORS to sockets). */
function wsOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;   // not a browser: curl, scripts, other tools
  let host; try { host = new URL(origin).host; } catch (_) { return false; }
  if (host === req.headers.host) return true;
  // A trusted proxy may have rewritten Host; it reports the one the browser used.
  const forwarded = req.headers['x-forwarded-host'];
  const trusted = app.get('trust proxy fn');
  if (forwarded && typeof trusted === 'function' && trusted(req.socket.remoteAddress, 0)) return host === String(forwarded).split(',')[0].trim();
  return false;
}

const wss = new WebSocket.Server({
  server,
  maxPayload: WS_MAX_PAYLOAD,
  verifyClient: ({ req }, done) => {
    if (!wsOriginAllowed(req)) return done(false, 403, 'Forbidden');
    if (wss.clients.size >= WS_MAX_CLIENTS || (wsPerAddress.get(wsClientAddress(req)) || 0) >= WS_MAX_PER_ADDRESS) return done(false, 429, 'Too many connections');
    // Who is asking: a signed-in session is sent every reading, a visitor what the public dashboards show
    // (modules/publicMetrics.js). The session cookie rides on the upgrade request like any other.
    req.originalUrl = req.url;
    sessionMiddleware(req, {}, err => { req.wsSignedIn = !err && !!(req.session && req.session.authenticated); done(true); });
  }
});

// Store connected WebSocket clients
const wsClients = new Set();

// Delta-broadcast state, one set per audience: what the pages of that audience were last sent, and the count of quiet
// cycles in a row (the staleness guard forces a whole state every third quiet cycle). Everyone is one audience while
// visitors may read every reading; otherwise signed-in pages get the whole state and visitors a filtered copy.
const broadcastChannels = { full: { last: null, quiet: 0, tooLargeLogged: false }, visitors: { last: null, quiet: 0, tooLargeLogged: false } };
let lastSharingAll = null;

/** The state a client of this audience is sent. */
function stateForClient(state, client, sharingAll) {
  return sharingAll || client.wsSignedIn ? state : publicMetrics.filterState(state, publicMetrics.allowedNames());
}

/** Send one audience its change (or the whole state, or nothing: modules/broadcastPlan.js decides). */
function sendToChannel(channel, clients, state, live) {
  const plan = planBroadcast({ state, delta: computeDelta(state, channel.last), quietCycles: channel.quiet, live });
  channel.quiet = plan.quietCycles;
  if (plan.tooLarge) {
    // Once per episode, not every cycle; the pages fall back to fetching.
    if (!channel.tooLargeLogged) logger.warn(`Dashboard update not sent to open pages: ${plan.tooLarge} bytes is over the ${MAX_MESSAGE_BYTES} byte limit`);
    channel.tooLargeLogged = true;
    return;
  }
  if (!plan.message) return;
  channel.tooLargeLogged = false;
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(plan.message, err => {
        if (err) {
          wsClients.delete(client);
          client.terminate();
        }
      });
    }
  }
  // What the pages now have: the next change is measured against it.
  try {
    channel.last = (typeof structuredClone === 'function') ? structuredClone(state) : JSON.parse(JSON.stringify(state));
  } catch (e) {
    channel.last = JSON.parse(JSON.stringify(state));
  }
}

/**
 * Push dashboard state to all connected WebSocket clients.
 * @param {object} state - built by buildDashboardState()
 * @param {{live?: boolean}} [opts] live: an extra push between polling cycles; an empty
 *   delta sends nothing and does not count toward the every-third full refresh.
 */
function broadcastDashboardState(state, { live = false } = {}) {
  const sharingAll = publicMetrics.shareAll();
  if (lastSharingAll !== null && lastSharingAll !== sharingAll) {
    // Who may see what just changed: every page gets a whole state of its kind next.
    broadcastChannels.full.last = null; broadcastChannels.visitors.last = null;
  }
  lastSharingAll = sharingAll;
  const signedIn = [], visitors = [];
  for (const client of wsClients) (sharingAll || client.wsSignedIn ? signedIn : visitors).push(client);
  sendToChannel(broadcastChannels.full, signedIn, state, live);
  if (visitors.length) sendToChannel(broadcastChannels.visitors, visitors, publicMetrics.filterState(state, publicMetrics.allowedNames()), live);
  else broadcastChannels.visitors.last = null;
}

// A page connects: count it, and send it the whole state straight away.
wss.on('connection', (ws, req) => {
  ws._address = wsClientAddress(req);
  wsPerAddress.set(ws._address, (wsPerAddress.get(ws._address) || 0) + 1);
  const release = () => {
    const left = (wsPerAddress.get(ws._address) || 1) - 1;
    if (left > 0) wsPerAddress.set(ws._address, left); else wsPerAddress.delete(ws._address);
  };
  ws.once('close', release);
  ws.isAlive = true;
  ws.wsSignedIn = req.wsSignedIn === true;
  ws.on('pong', () => { ws.isAlive = true; });
  wsClients.add(ws);
  logger.info(`WebSocket client connected (${wsClients.size} total)`);
  
  (async () => {
    try {
      const state = await sharedDashboardState();
      ws.send(JSON.stringify({ type: 'dashboard-state', data: stateForClient(state, ws, publicMetrics.shareAll()) }));
    } catch (err) {
      logger.error('Error sending initial state via WebSocket:', err);
    }
  })();

  ws.on('close', () => {
    wsClients.delete(ws);
    logger.info(`WebSocket client disconnected (${wsClients.size} remaining)`);
  });
  ws.on('error', () => {
    wsClients.delete(ws);
    ws.terminate();
  });
});

// ── 5. Polling the sources ────────────────────────────────────────────
// Every 30 seconds (and once at start-up): poll every source, store the readings, check the
// notification rules, and send the open pages what changed. MQTT, external REST, BMS and the
// dongles have their own timers or subscriptions; services/PollingManager.js runs the rest.

const pollingManager = new PollingManager();
pollingManager.on('metrics-ready', ({ sourceId }) => {
  if (!databaseWork.isCurrent()) return;
  logger.debug(`Poll ${sourceId} metrics ready`);
  notifications.noteSourceResult(sourceId, true);
});
pollingManager.on('device-error', ({ sourceId, error }) => {
  if (!databaseWork.isCurrent()) return;
  logger.warn(`Poll ${sourceId} failed:`, error && error.message ? error.message : error);
  notifications.noteSourceResult(sourceId, false, error);
});

let pollCycleRunning = false;
// Between polling cycles: new readings reach the open pages within seconds (modules/livePush.js).
const livePush = createLivePush({
  hasClients: () => wsClients.size > 0,
  isCurrent: () => databaseWork.isCurrent(),
  busy: () => pollCycleRunning,
  build: () => sharedDashboardState(),
  send: state => broadcastDashboardState(state, { live: true }),
  log: logger
});
onMetricsFlushed(() => livePush.request());
function pollAllSources() { return databaseWork.run(async () => {
  // A slow source (serial timeouts, unreachable hosts) can push a cycle past
  // 30s; never run two cycles concurrently against the same devices.
  if (pollCycleRunning) {
    logger.warn('Polling cycle skipped — previous cycle still running');
    return;
  }
  pollCycleRunning = true;
  const start = Date.now();
  logger.debug('Polling cycle started');
  try {
    await pollingManager.runCycle();
    if (!databaseWork.isCurrent()) return;
    flushMetrics(); // same-cycle readers (grid/solar/history, broadcast) see fresh polls
    notifications.evaluateMetrics(); // metric alert rules see this cycle's values
    if (wsClients.size > 0) {
      const state = await buildDashboardState();
      if (!databaseWork.isCurrent()) return;
      broadcastDashboardState(state);
      livePush.notePush();
    }
    const elapsed = Date.now() - start;
    logger.info(`Polling cycle completed in ${elapsed}ms`);
  } catch (err) {
    logger.error('Polling error:', err);
  } finally {
    pollCycleRunning = false;
  }
}); }
pollAllSources();
const pollInterval = setInterval(pollAllSources, 30000);
// A connection whose other end vanished (a phone out of range) never sends a close: ping, and drop what does not answer.
const wsPingTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { ws.terminate(); }
  }
}, WS_PING_MS);
if (wsPingTimer.unref) wsPingTimer.unref();
// Read the all-time daily totals once now, so the first page load doesn't pay for it.
setTimeout(() => { buildDashboardState().catch(() => {}); }, 2000).unref();

// ── 6. The API ─────────────────────────────────────────────────────────
// Routes mounted with isAuthenticated need a signed-in session; the others decide for themselves
// (several are public but show visitors less).

app.get('/favicon.ico', (req, res) => res.status(204).end());
app.use('/api', metricsRouter);

// ---------- Authentication & Setup routes ----------
require('./modules/twoStep').applyEnvReset();   // RESET_TWO_STEP=true (Docker's way back in)
const authRoutes = require('./routes/auth');
app.use('/api', authRoutes);
app.use('/api/two-step', isAuthenticated, require('./routes/twoStep'));
app.use('/api/tokens', isAuthenticated, require('./routes/apiTokens'));   // Settings → Security → API tokens

// Public page (pre-auth; setup.js gates sources behind login)
app.get('/setup', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'setup.html'));
});

// EpilykosOS system actions (Settings → System): restart, shut down, Wi-Fi, SSH.
app.use('/api/system', isAuthenticated, require('./routes/system'));
app.use('/api/notices', isAuthenticated, require('./routes/notices'));
app.use('/api/setup-health', isAuthenticated, require('./routes/setupHealth'));   // Settings → Health
app.use('/api/presets', isAuthenticated, require('./routes/presets'));   // ready-made dashboards for the layout editor
app.use('/api/ha-discovery', isAuthenticated, require('./routes/haDiscovery'));   // Settings → Home Assistant
app.use('/api/influx', isAuthenticated, require('./routes/influx'));               // Settings → InfluxDB
app.use('/api/prepaid', require('./routes/prepaid'));   // the balance: public unless private; changes and settings: signed in
app.use('/api/sun', require('./routes/sun'));   // the Sun tracker and Sky map cards: public only when shared, with the place rounded; sharing: signed in
app.use('/api/hardware', require('./routes/hardware'));   // the Hardware and software card: public only when shared; sharing: signed in
app.use('/api/equipment', require('./routes/equipment'));   // the Equipment card: public only when shared; serials, details and settings: signed in
app.use('/api/recap', require('./routes/recap'));       // the annual recap: signed in, or visitors when shared; settings: signed in

// The setup wizard's "Start fresh": empties the source lists, the metric roles and the wizard's done
// flag. Readings, history and snapshots are never touched.
app.post('/api/wizard/reset', isAuthenticated, (req, res) => {
  for (const k of ['ha_devices', 'mqtt_devices', 'dongle_config', 'rs232_devices', 'modbus_devices', 'bms_devices', 'external_sources']) {
    setConfig(k, '[]');
  }
  setConfig('role_metrics', '{}');
  setConfig('setup_wizard_completed', '');
  res.json({ success: true });
});

// Routes that test a connection with a password, token or API key take it in a POST body, so a
// secret never ends up in an address, a log line or the browser's history.
// Role metrics, Virtual Battery and combined metrics: routes/metricConfig.js
app.use('/api', require('./routes/metricConfig'));

// Home Assistant and MQTT: entity lists and actions, test connections, topic discovery: routes/integrations.js
app.use('/api', require('./routes/integrations'));

// Modbus and RS232 profiles, entity catalogs, ports and test connections: routes/profiles.js
app.use('/api', require('./routes/profiles'));

// Saving, exporting and importing the dashboard layout: routes/dashboardConfig.js
app.use('/api', require('./routes/dashboardConfig')({ upload, uploadedFilePath }));

app.use('/api/backup', isAuthenticated);
app.use('/api/backup', require('./routes/backup')(backupDatabase));

// Restore and snapshot routes (and the session handover a restore needs): routes/restore.js
const restoreRoutes = require('./routes/restore')({ restoreDatabase, restoreFromSnapshot, listSnapshots, restoreLifecycle, sessionStore, upload, uploadedFilePath });
const { restoreSessionOptions, restoreFailure } = restoreRoutes;

// Remote backup: an encrypted copy of the newest snapshot, sent to a folder, WebDAV or Google Drive.
const cloudBackup = require('./modules/cloudBackup').createCloudBackup({
  getConfig, setConfig, dataDir: path.dirname(require('./modules/database').DB_PATH),
  latestSnapshot: require('./modules/backup').latestManagedSnapshot,
  snapshotNow: require('./modules/backup').snapshotNow,
  emit: (type, fields) => require('./modules/notifications/events').emitEvent(type, fields),
  restore: restoreDatabase,
  readSpace: dir => require('./modules/storageStatus').readSpace(dir),
  logger
});
app.use('/api/cloud-backup', isAuthenticated, require('./routes/cloudBackup')(cloudBackup, {
  restoreOptions: req => ({ lifecycle: restoreLifecycle, ...restoreSessionOptions(req) }), restoreFailure
}));
cloudBackup.start();

app.use('/api/restore-jobs', isAuthenticated, require('./routes/restoreUploads')(restoreUploads));
app.use('/api', restoreRoutes.router);

app.use('/api', require('./routes/settings'));

// Device actions (switches, selectors, register writes) need the Controls
// unlock (password again within a few minutes), and every attempt is logged.
const deviceControls = require('./modules/deviceControls');
const deviceActions = require('./modules/deviceActions');
app.use('/api/controls', isAuthenticated, require('./routes/controls'));
app.use('/api/automations', isAuthenticated, require('./routes/automations'));
// The public API, version 1: stable shapes for scripts and agents (routes/v1.js, /api/v1/openapi.json).
app.use('/api/v1', require('./routes/v1'));
// The MCP server: API v1 as tools for AI agents, API tokens only (modules/mcpServer.js).
app.all('/api/mcp', require('./modules/mcpServer').handle);
app.post('/api/action', isAuthenticated, deviceControls.requireUnlocked, async (req, res) => {
  const { status, body } = await deviceActions.performAction(req.body || {}, { req });
  res.status(status).json(body);
});

// Bluetooth BMS, Bluetooth adapter and wired BMS routes: routes/bms.js
app.use('/api', require('./routes/bms'));

// Tuya helper routes (discover, cloud fetch, QR login, test): routes/tuya.js
app.use('/api', require('./routes/tuya'));

// Forecast test and REST (external source) test and field catalog: routes/integrations.js (mounted above)
// ========== DONGLE ENDPOINTS (protected) ==========
app.use('/api', require('./routes/dongle'));

// ========== PVOUTPUT ROUTES ==========
// Public webhook (CSRF skipped in sessionAuth.js — called by PVOutput servers)
app.use('/api/pvoutput/webhook', pvoutput.webhookRouter);
// Protected routes
app.use('/api/pvoutput', isAuthenticated, pvoutput.router);
app.use('/api/notifications', isAuthenticated, require('./modules/notifications/routes').createRouter());
// Any browser that opens the dashboard can offer itself as a push device (js/push-prompt.js). It gets nothing until the admin picks it for a rule.
app.use('/api/push', require('./modules/notifications/routes').createPublicRouter());
// Settings → Logs: recent lines, the level (changed while running), downloads.
app.use('/api/logs', isAuthenticated, require('./routes/logs').router());
// Settings → Network → Remote access (Tailscale). Signed-in only, so never before the admin password exists.
app.use('/api/remote', isAuthenticated, require('./routes/remote').router());
// Settings → Updates: newer build out?, "Update now".
app.use('/api/updates', isAuthenticated, require('./routes/updates').router());

// ========== METRIC MANAGEMENT ENDPOINTS (protected): routes/metricManagement.js ==========
app.use('/api', require('./routes/metricManagement'));

// ---------- Visual Editor (protected) ----------
app.get('/editor', (req, res) => {
  if (!req.session || !req.session.authenticated) return res.redirect('/login');
  sendPage(res, path.join(__dirname, 'public', 'editor.html'), '/editor');
});

// ---------- Network config (public, read-only) ----------
// ---------- Health probe (public, no auth) ----------
app.get('/api/ping', (req, res) => res.json({ ok: true }));

// ---------- Settings page (protected) ----------
app.get('/settings', isAuthenticated, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'settings.html'));
});

// ---------- Login page (public) ----------
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// (The root route, /, is served ahead of the static files, near the top.)

// ---------- Metrics endpoints ----------
// ---------- Catch-all for SPA ----------
app.use((req, res, next) => {
  if (ownsPrivatePath(req.path) || req.path.startsWith('/api') || req.path.startsWith('/settings') || req.path.startsWith('/login') || req.path.startsWith('/editor') || req.path.startsWith('/setup') || req.path.match(/\.(css|js|png|jpg|svg|ico)$/)) {
    return next();
  }
  sendPage(res, path.join(__dirname, 'public', 'index.html'), '/');
});

// 404 for unmatched /api routes (so they return JSON, not the SPA page).
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Error handler: never leak a stack trace to the client (Express's default
// handler renders the full stack as HTML). Malformed JSON, oversized bodies
// and unexpected errors all return a short JSON message; the detail is logged.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) logger.error(`Unhandled ${req.method} ${req.originalUrl}: ${err.message}`);
  if (res.headersSent) return next(err);
  const message = err.type === 'entity.parse.failed' ? 'Invalid JSON body'
    : err.type === 'entity.too.large' ? 'Request body too large'
    : status < 500 ? (err.message || 'Bad request') : 'Internal server error';
  res.status(status).json({ error: message });
});

server.listen(PORT, () => logger.info(`Energy dashboard running on port ${PORT} (session-based auth, log level: ${process.env.LOG_LEVEL || 'info'}, time zone: ${timeZoneName()})`));

// ── 7. Shutting down ───────────────────────────────────────────────────
// Something threw where nothing could catch it. State may be half done, so stop cleanly and
// let the supervisor (Docker's restart policy, systemd) start a fresh process; exit code 1 so
// `restart: on-failure` counts it. The timer covers a shutdown that itself hangs.
process.on('uncaughtException', (err) => {
  logger.error(`Uncaught exception: ${err && err.stack || err}`);
  const hard = setTimeout(() => process.exit(1), 5000); if (hard.unref) hard.unref();
  shutdown('uncaughtException', 1).catch(() => process.exit(1));
});
process.on('unhandledRejection', (reason, promise) => {
  logger.error(`Unhandled promise rejection: ${reason?.stack || reason}`);
});
let shuttingDown = false;
/**
 * Stops cleanly: the timers, every source, the background jobs, the open pages, then writes the
 * last queued readings and closes the database (and marks the stop as clean for dbCheck.js).
 */
async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received — shutting down`);
  clearInterval(pollInterval);
  clearInterval(wsPingTimer);
  clearInterval(walCheckpointInterval);
  try { await shutdownRs232(); } catch (e) { logger.warn(`RS232 shutdown failed: ${e.message}`); }
  stopExternalPolling();
  stopBmsPolling();
  stopBmsWiredPolling();
  stopDonglePolling();
  require('./modules/tailscale').stopDaemon();
  require('./modules/cloudflared').stop();
  require('./modules/updates').stop();
  try { await require('./modules/ble').shutdownBle(); } catch (e) { logger.warn(`Bluetooth shutdown failed: ${e.message}`); }
  await restoreUploads.close();
  await stopSnapshotScheduler();
  await retention.stop();
  await stopRestoreStagingCleanup();
  try { pvoutput.stop(); } catch (e) { logger.warn(`PVOutput stop failed: ${e.message}`); }
  for (const client of mqttClients.values()) client.end(true);
  mqttClients.clear();
  require('./modules/haDiscoveryService').stop();
  await require('./modules/influx/service').stop();
  for (const client of wsClients) client.terminate();
  wsClients.clear();
  wss.close();
  server.close();
  stopMetricAutoFlush();
  try { flushSync(); } catch (e) { logger.warn(`${signal} metric flush failed: ${e.message}`); }
  await require('./modules/dbCheck').stop();
  getDb().close();
  require('./modules/dbCheck').markCleanStop();
  uploads.remove();
  logger.info('Shutdown complete');
  process.exit(exitCode);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
