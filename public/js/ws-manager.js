/**
 * Epilykos WebSocket Manager
 *
 * Wraps the raw WebSocket with:
 * - IndexedDB caching (every state update persisted)
 * - Auto-reconnect with exponential backoff
 * - Background/foreground handling
 * - SW background-refresh message handling
 * - Instant cache load on app start
 */

const DB_NAME = 'epilykos-cache';
const DB_VERSION = 1;
const STORE_NAME = 'state';
const RECONNECT_DELAYS = [1000, 2000, 5000, 10000, 30000]; // exponential-ish
const FAST_RECONNECT_ATTEMPTS = 30; // about 13 minutes at the delays above
const SLOW_RECONNECT_MS = 60000;    // after that: once a minute, for as long as the page is open
const LIVE_MS = 35000;              // a connection that delivered something this recently is alive
// Coming back to the page (a phone that slept, an app brought to the front): the network is often still waking up, so the
// first attempt can fail. Those attempts are retried quickly before the outage pace above applies; before, a failed first
// attempt waited 1 s, 2 s, 5 s, 10 s: about 20 seconds of an old page.
const RESUME_DELAYS = [300, 700, 1500, 2500, 4000];
const CONNECT_TIMEOUT_MS = 5000;    // an attempt that has not opened by then is given up and tried again

let ws = null;
let reconnectAttempt = 0;
let reconnectTimer = null;
let connectionFailureLogged = false;
let onStateUpdate = null; // callback: (state) => void
let onConnect = null;     // callback: () => void
let db = null;
let currentState = null; // live state must work even when IndexedDB is unavailable
let lastMessageAt = 0;    // when the server last sent anything on the live connection
let onResumeRefresh = null; // callback: () => void, fetches the state over HTTP while the connection comes back
let resumeAttempts = -1;  // ≥ 0 while reconnecting after a resume: how many quick attempts have been made
let connectTimer = null;

// ── IndexedDB setup ──────────────────────────────────────────────────
async function openDB() {
  if (db) return db;
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => {
      db = req.result;
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

async function cacheState(state) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(state, 'latest');
    store.put(Date.now(), 'latestAt'); // when this copy was received, for "Updated … ago" on the next open
  } catch (e) {
    console.warn('[WSManager] Cache write failed:', e.message);
  }
}

async function loadCachedState() {
  try {
    const db = await openDB();
    return new Promise(resolve => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('latest');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

// ── Connect ──────────────────────────────────────────────────────────
export function connectWebSocket({ onMessage, onOpen, onResume }) {
  onStateUpdate = onMessage;
  onConnect = onOpen;
  onResumeRefresh = onResume || null;
  reconnectAttempt = 0;
  doConnect();
}

function getWsUrl() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

function doConnect() {
  if (ws) {
    ws.onclose = null; // prevent reconnect from old socket
    ws.close();
  }

  const wsUrl = getWsUrl();
  console.debug('[WSManager] Connecting to', wsUrl);
  ws = new WebSocket(wsUrl);
  const socket = ws;
  currentState = null; // a reconnect starts with a fresh full snapshot
  // A connection over a route that is gone can hang far longer than this before the browser gives up on it.
  if (connectTimer) clearTimeout(connectTimer);
  connectTimer = setTimeout(() => {
    connectTimer = null;
    if (socket !== ws || socket.readyState === 1) return;
    console.debug('[WSManager] Connection attempt timed out');
    socket.onclose = null;
    try { socket.close(); } catch (_) { /* already closing */ }
    scheduleReconnect();
  }, CONNECT_TIMEOUT_MS);

  ws.onopen = () => {
    console.debug('[WSManager] Connected');
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    resumeAttempts = -1;
    reconnectAttempt = 0;
    connectionFailureLogged = false;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (onConnect) onConnect();
  };

  ws.onmessage = async (event) => {
    if (socket !== ws) return;
    lastMessageAt = Date.now();
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'dashboard-state' && message.data) {
        currentState = message.data;
        if (onStateUpdate) onStateUpdate(currentState);
        // Persist after rendering; a blocked cache must not delay live updates.
        await cacheState(currentState);
      } else if (message.type === 'dashboard-delta' && message.data) {
        if (currentState) {
          // Merge synchronously so consecutive messages never use an old cache.
          currentState = applyDelta(currentState, message.data);
          // Dispatch custom event for partial render
          window.dispatchEvent(new CustomEvent('state-updated', {
            detail: { isPartial: true, state: currentState, keys: Object.keys(message.data) }
          }));
          await cacheState(currentState);
        }
      }
    } catch (err) {
      console.error('[WSManager] Message parse error:', err);
    }
  };

  ws.onerror = () => {
    if (connectionFailureLogged) return;
    connectionFailureLogged = true;
    console.error('[WSManager] Connection failed; retrying');
  };

  ws.onclose = () => {
    console.debug('[WSManager] Disconnected');
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  // Just back from the background: a few quick tries first.
  if (resumeAttempts >= 0 && resumeAttempts < RESUME_DELAYS.length) {
    const delay = RESUME_DELAYS[resumeAttempts++];
    console.debug(`[WSManager] Reconnecting in ${delay}ms (after resume)`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; doConnect(); }, delay);
    return;
  }
  resumeAttempts = -1;
  // Never give up: a dashboard left on a wall must find the box again after a
  // long outage without someone reloading it. Past the first attempts it only
  // tries once a minute.
  if (reconnectAttempt === FAST_RECONNECT_ATTEMPTS) console.warn('[WSManager] Still no connection; trying once a minute from now on');
  const baseDelay = reconnectAttempt >= FAST_RECONNECT_ATTEMPTS ? SLOW_RECONNECT_MS
    : RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)];
  const jitter = Math.floor(Math.random() * baseDelay * 0.3); // ±30% jitter
  const delay = baseDelay + jitter;
  console.debug(`[WSManager] Reconnecting in ${delay}ms (attempt ${reconnectAttempt + 1})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectAttempt++;
    doConnect();
  }, delay);
}

/**
 * The page is back in front, or the network is back: unless the connection is plainly alive, fetch the state over HTTP at
 * once (so the page is current within a second or two, whatever the connection does) and reconnect, quickly.
 */
function resume(reason) {
  // A phone that slept can leave a connection that looks open but is dead, so one that has been quiet is replaced. One
  // that is plainly alive is kept: replacing it on every tab switch redrew the whole dashboard for nothing.
  if (liveWithin(LIVE_MS)) return;
  console.debug(`[WSManager] ${reason} — refreshing and reconnecting`);
  if (onResumeRefresh) { try { onResumeRefresh(); } catch (e) { /* the connection still comes back */ } }
  reconnectAttempt = 0;
  resumeAttempts = 0;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  doConnect();
}

/** True when the live connection is open and delivered something in the last `ms`. */
export function liveWithin(ms) {
  return Boolean(ws && ws.readyState === 1 && lastMessageAt && Date.now() - lastMessageAt < ms);
}

// ── Load cached state on startup ─────────────────────────────────────
/** When the saved copy was received (ms since 1970), or null. */
export async function loadCachedAt() {
  try {
    const db = await openDB();
    return await new Promise(resolve => {
      const req = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get('latestAt');
      req.onsuccess = () => resolve(Number.isFinite(req.result) ? req.result : null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function loadInitialState() {
  const cached = await loadCachedState();
  if (cached) {
    console.debug('[WSManager] Loaded cached state from IndexedDB');
    return cached;
  }
  return null;
}

/**
 * Apply a delta object to a base state object.
 * Recursive plain-object merge; arrays are replaced wholesale.
 * Malformed delta (non-object) is ignored — returns base unchanged.
 * @param {object} base - current state object
 * @param {object} delta - delta object from server
 * @returns {object} merged state
 */
function applyDelta(base, delta) {
  // Guard: delta must be a plain object
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) {
    return base;
  }
  // Guard: base must be an object
  if (!base || typeof base !== 'object' || Array.isArray(base)) {
    return base;
  }

  const result = { ...base };
  for (const key of Object.keys(delta)) {
    const deltaVal = delta[key];
    const baseVal = result[key];

    // Deleted key (null in delta) → remove from result
    if (deltaVal === null) {
      delete result[key];
      continue;
    }

    // Both are plain objects → recurse
    const deltaIsObj = deltaVal !== null && typeof deltaVal === 'object' && !Array.isArray(deltaVal);
    const baseIsObj = baseVal !== null && typeof baseVal === 'object' && !Array.isArray(baseVal);

    if (deltaIsObj && baseIsObj) {
      result[key] = applyDelta(baseVal, deltaVal);
    } else {
      // Arrays replace wholesale, primitives assign
      result[key] = deltaVal;
    }
  }
  return result;
}

// Export for tests (attach to window if no module system)
if (typeof window !== 'undefined') {
  window.applyDelta = applyDelta;
}

// ── Background sync handler ──────────────────────────────────────────
export function setupBackgroundSync() {
  // Listen for background refresh data from service worker
  navigator.serviceWorker?.addEventListener('message', event => {
    if (event.data?.type === 'background-refresh' && onStateUpdate) {
      console.debug('[WSManager] Received background refresh from SW');
      onStateUpdate(event.data.data);
    }
  });

  // Back in front: the app brought back, the page restored from the back/forward cache, or the network back.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') resume('App resumed'); });
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pageshow', e => { if (e && e.persisted) resume('Page restored'); });
    window.addEventListener('online', () => resume('Network back'));
  }

  // Periodic background sync, where the browser offers it (an installed app in Chrome; the browser decides how often,
  // usually a few times a day at most). It is the service worker's registration: the page has none of its own.
  const sw = typeof navigator !== 'undefined' && navigator.serviceWorker;
  if (sw && sw.ready) {
    sw.ready.then(reg => {
      if (!reg || !('periodicSync' in reg)) return;
      return reg.periodicSync.register('refresh-metrics', { minInterval: 15 * 60 * 1000 })
        .then(() => console.debug('[WSManager] Periodic background sync registered'));
    }).catch(err => console.debug('[WSManager] Periodic sync not available:', err && err.message));
  }
}
