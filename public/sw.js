/**
 * Epilykos Service Worker
 *
 * Responsibilities:
 * 1. Network URL routing — intercept API calls and route to local IP when on LAN
 * 2. Static asset caching — cache shell for offline display
 * 3. Periodic background sync — refresh metrics even when app is closed
 *
 * URLs are NOT hardcoded. They're received via postMessage from the settings page:
 *   navigator.serviceWorker.controller.postMessage({ type: 'network-config', localURL, remoteURL })
 *
 * CACHE STRATEGY: Network-first for static assets.
 * Always fetches from network, falls back to cache only on failure.
 * No version bumps needed — the cache is a fresh-first offline fallback, never stale.
 */

// Renamed when private pages stopped being cached, so caches that may hold
// one are deleted on activate.
const CACHE_NAME = 'epilykos-shell-3';
const STATIC_ASSETS = [
  '/',
  '/style.css',
  '/cards.css',
  '/js/main.js',
  '/js/dashboard.js',
  '/js/charts.js',
  '/js/updater.js',
  '/js/cards-update.js',
  '/js/editor.js',
  '/js/editor-catalog.js',
  '/js/editor-ui.js',
  '/editor.css',
  '/js/csrf.js',
  '/js/theme.js',
  '/manifest.json',
  '/favicon.ico',
  '/icons/epilykos-mark.svg',
  '/icons/epilykos-mark-light.svg',
  '/icons/epilykos-mark-dark.svg',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  '/icons/splash-1024.png',
  '/icons/splash-1024-dark.png'
];

const PRIVATE_PATH = /^\/(showcase|controls|automations|private|settings|editor|setup|login)(\/|\.html|$)/;

// ── Runtime state (received via postMessage) ──────────────────────────
let localURL = '';
let remoteURL = '';

// ── Install: pre-cache static shell ────────────────────────────────────
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// ── Activate: clean old caches ─────────────────────────────────────────
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// ── Message handler: receive URL config from page ──────────────────────
self.addEventListener('message', event => {
  if (event.data?.type === 'network-config') {
    localURL = event.data.localURL || '';
    remoteURL = event.data.remoteURL || '';
    console.debug('[SW] Network config updated:', { localURL, remoteURL });
  }
});

// ── Fetch: route API calls through fastest available URL ───────────────
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Only intercept API calls and same-origin requests
  const isSameOrigin = url.origin === self.location.origin;
  const isAPI = url.pathname.startsWith('/api/');

  // IMPORTANT: Never intercept WebSocket connections — service workers
  // cannot proxy WebSocket upgrades via fetch(). Attempting to do so
  // immediately closes the connection (browser throws "WebSocket is closed
  // before the connection is established"). WebSocket URLs must always
  // pass through to the browser's native WebSocket stack.
  const isWS = url.pathname === '/ws';
  if (isWS) return; // pass through — browser handles WebSocket natively

  // Never intercept cross-origin requests — service workers cannot
  // meaningfully proxy third-party fetches (fonts, CDN scripts, APIs).
  // Let the browser handle them natively.
  if (!isSameOrigin) return;

  // Signed-in pages (and their files) are never cached: a copy kept for
  // offline use would show them to whoever opens the app next, signed out.
  if (PRIVATE_PATH.test(url.pathname)) return;

  if (isSameOrigin && isAPI && localURL) {
    event.respondWith(tryLocalThenRemote(event.request, url));
    return;
  }
  
  // Static assets: network-first — always fresh, cache as offline fallback
  if (!isAPI) {
    event.respondWith(networkFirst(event.request));
    return;
  }
  
  // Same-origin API without localURL — let browser handle natively.
  // Don't call event.respondWith(). The browser's native fetch stack
  // handles retries, credentials, and error recovery better than we can.
});

// ── Routing strategy ──────────────────────────────────────────────────
async function tryLocalThenRemote(request, url) {
  // Try local first (2s timeout — LAN is fast)
  // Mixed content: HTTPS pages can't fetch HTTP resources
  const isHTTPS = self.location.protocol === 'https:';
  if (localURL && (!isHTTPS || localURL.startsWith('https://'))) {
    const localReq = new Request(request, {
      url: `${localURL}${url.pathname}${url.search}`
    });
    
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    
    try {
      const res = await fetch(localReq, { signal: controller.signal });
      clearTimeout(timeout);
      if (res.ok) {
        console.debug('[SW] Routed to local:', url.pathname);
        return res;
      }
    } catch (e) {
      clearTimeout(timeout);
      // Local unreachable — fall through to remote
    }
  }
  
  // Fall back to remote
  console.debug('[SW] Routed to remote:', url.pathname);
  return fetch(request);
}

// ── Network-first for static assets ──────────────────────────────────────
async function networkFirst(request) {
  try {
    const response = await fetch(request);
    if (response.ok && !/no-store/i.test(response.headers.get('Cache-Control') || '')) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  } catch (e) {
    // Offline — serve from cache
    const cached = await caches.match(request);
    if (cached) return cached;
    return caches.match('/') || new Response('Offline', { status: 503 });
  }
}

// ── Periodic background sync ─────────────────────────────────────────
self.addEventListener('periodicsync', event => {
  if (event.tag === 'refresh-metrics') {
    event.waitUntil(refreshMetrics());
  }
});

async function refreshMetrics() {
  const baseURL = await resolveBaseURL();
  try {
    // The same state the page draws from (it was /api/current, a different shape the page could not use).
    const res = await fetch(`${baseURL}/api/dashboard-state`, {
      headers: { 'Accept': 'application/json' }, credentials: 'same-origin'
    });
    if (res.ok) {
      const data = await res.json();
      // Store latest state in cache for offline display
      const cache = await caches.open(CACHE_NAME);
      cache.put('/api/dashboard-state', new Response(JSON.stringify(data), {
        headers: { 'Content-Type': 'application/json' }
      }));
      
      // Notify any open clients
      const clients = await self.clients.matchAll({ type: 'window' });
      clients.forEach(client => {
        client.postMessage({ type: 'background-refresh', data });
      });
    }
  } catch (e) {
    console.warn('[SW] Background sync failed:', e.message);
  }
}

async function resolveBaseURL() {
  // Try local first — but skip if HTTPS page can't reach HTTP local
  const isHTTPS = self.location.protocol === 'https:';
  if (localURL) {
    // Mixed content: HTTPS pages can't fetch HTTP resources
    if (!isHTTPS || localURL.startsWith('https://')) {
      try {
        const res = await fetch(`${localURL}/manifest.json`, {
          signal: AbortSignal.timeout(2000)
        });
        if (res.ok) return localURL;
      } catch (e) { /* unreachable */ }
    }
  }
  return remoteURL || self.location.origin;
}

// ── Push notifications ─────────────────────────────────────────────────
// Payload from modules/notifications/channels/webpush.js:
// { title, body, severity, tag, url, timestamp }
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : '' }; }
  const title = data.title || 'Epilykos';
  const critical = data.severity === 'critical';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-maskable-192.png',
      tag: data.tag || 'epilykos',
      renotify: !!data.tag,
      requireInteraction: critical,
      silent: data.severity === 'info',
      timestamp: data.timestamp || Date.now(),
      data: { url: data.url || '/' }
    })
  );
});

// Tapping a notification focuses an open Epilykos window, or opens one.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  let target;
  try { target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin); } catch (e) { target = new URL('/', self.location.origin); }
  // Only ever open our own origin from a notification.
  if (target.origin !== self.location.origin) target = new URL('/', self.location.origin);
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === target.origin && 'focus' in w) {
        if ('navigate' in w && w.url !== target.href) { try { await w.navigate(target.href); } catch (e) {} }
        return w.focus();
      }
    }
    return self.clients.openWindow(target.href);
  })());
});
