/**
 * The Epilykos install counter (a Cloudflare Worker with one KV namespace, bound as INSTALLS).
 *
 *   POST /ping   { id, version, channel, kind }  from each official install, once a day (modules/installPing.js)
 *   GET  /stats  Authorization: Bearer <STATS_TOKEN>   active installs over the last 1, 7 and 30 days, by version,
 *                channel and kind, and the daily totals saved so far (for the chart)
 *   GET  /       the dashboard: asks for the token once, remembers it in that browser, and shows /stats
 *   daily trigger (Cron): saves that day's totals, so the chart has a point for every day
 *
 * Each install is one KV key, its random id, whose metadata holds the version, channel, kind and the day it was last
 * seen; it expires 30 days after its last ping. Each day's totals are one key, history:<date>, kept for 400 days.
 * Nothing else is stored: no IP address, no headers, no request log. Anything that isn't a well-formed ping is refused.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-Za-z.+_-]{1,40}$/;
const CHANNELS = new Set(['stable', 'dev']);
const KINDS = new Set(['docker', 'appliance', 'windows', 'other']);
const KEEP_S = 30 * 24 * 60 * 60;
const HISTORY_KEEP_S = 400 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

const json = (body, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { 'Content-Type': 'application/json' } });
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);

/** A ping's fields, checked, or null. */
export function parsePing(body) {
  if (!body || typeof body !== 'object') return null;
  const { id, version, channel, kind } = body;
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  if (typeof version !== 'string' || !VERSION.test(version)) return null;
  if (!CHANNELS.has(channel) || !KINDS.has(kind)) return null;
  return { id, version, channel, kind };
}

/** Totals from the stored installs (KV list entries), as of `now` (ms). Other keys (the daily history) are skipped. */
export function tally(entries, now) {
  const since = n => dayOf(now - n * DAY_MS);
  const out = { active_1d: 0, active_7d: 0, active_30d: 0, by_version: {}, by_channel: {}, by_kind: {}, as_of: dayOf(now) };
  for (const e of entries) {
    const m = e && e.metadata;
    if (!m || !m.seen || (e.name !== undefined && !UUID.test(e.name))) continue;
    if (m.seen >= since(1)) out.active_1d++;
    if (m.seen >= since(7)) {
      out.active_7d++;
      for (const [k, v] of [['by_version', m.version], ['by_channel', m.channel], ['by_kind', m.kind]]) out[k][v] = (out[k][v] || 0) + 1;
    }
    out.active_30d++;
  }
  return out;
}

/** Every key with this prefix (all of them when it is empty), page by page. */
async function listAll(env, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await env.INSTALLS.list({ prefix, cursor, limit: 1000 });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

/** Today's totals, saved as history:<date> (the day's last save wins). */
export async function snapshot(env, now) {
  const t = tally(await listAll(env, ''), now);
  await env.INSTALLS.put(`history:${t.as_of}`, '', { metadata: { a1: t.active_1d, a7: t.active_7d, a30: t.active_30d }, expirationTtl: HISTORY_KEEP_S });
  return t;
}

/** The saved daily totals, oldest first. */
async function history(env) {
  return (await listAll(env, 'history:'))
    .filter(k => k.metadata)
    .map(k => ({ date: k.name.slice(8), active_1d: k.metadata.a1, active_7d: k.metadata.a7, active_30d: k.metadata.a30 }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ping' && request.method === 'POST') {
      if (Number(request.headers.get('content-length') || 0) > 1024) return json({ error: 'too large' }, 413);
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'bad request' }, 400); }
      const p = parsePing(body);
      if (!p) return json({ error: 'bad request' }, 400);
      const metadata = { version: p.version, channel: p.channel, kind: p.kind, seen: dayOf(Date.now()) };
      await env.INSTALLS.put(p.id, '', { metadata, expirationTtl: KEEP_S });
      return json({ ok: true });
    }
    if (url.pathname === '/stats' && request.method === 'GET') {
      const token = env.STATS_TOKEN;
      if (!token || request.headers.get('authorization') !== `Bearer ${token}`) return json({ error: 'not allowed' }, 401);
      const t = await snapshot(env, Date.now());   // also fills today's point when the daily trigger hasn't run yet
      return json({ ...t, history: await history(env) });
    }
    if ((url.pathname === '/' || url.pathname === '/dashboard') && request.method === 'GET') {
      return new Response(DASHBOARD, { headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      } });
    }
    return json({ error: 'not found' }, 404);
  },
  // The daily trigger (Settings → Trigger events → Cron, for example 5 0 * * *).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(snapshot(env, Date.now()));
  },
};

// The dashboard. Everything it shows comes from /stats and is written as text, never as HTML.
const DASHBOARD = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Epilykos installs</title>
<style>
  :root { --bg: #f6f5f2; --card: #fff; --ink: #1d1d1b; --muted: #6b6a66; --line: #e3e1db; --acc: #c8640c; --acc2: #2f6f9f; }
  @media (prefers-color-scheme: dark) { :root { --bg: #161615; --card: #20201e; --ink: #f0efea; --muted: #a3a19a; --line: #34332f; --acc: #f0913a; --acc2: #6aa9d6; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 960px; margin: 0 auto; padding: 24px 16px 48px; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; }
  h1 { font-size: 1.4rem; margin: 0; }
  h2 { font-size: .95rem; margin: 0 0 12px; color: var(--muted); font-weight: 600; }
  .muted { color: var(--muted); font-size: .85rem; }
  .tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 12px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px; }
  .tile b { display: block; font-size: 2rem; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 12px; }
  .bar { display: grid; grid-template-columns: minmax(70px, 40%) 1fr auto; gap: 8px; align-items: center; margin: 6px 0; font-size: .9rem; }
  .bar span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .track { height: 8px; background: var(--line); border-radius: 4px; overflow: hidden; }
  .fill { height: 100%; background: var(--acc); }
  .bar b { font-variant-numeric: tabular-nums; }
  svg { width: 100%; height: 220px; display: block; }
  .legend { display: flex; gap: 16px; font-size: .85rem; color: var(--muted); margin-top: 6px; }
  .legend i { display: inline-block; width: 12px; height: 3px; vertical-align: middle; margin-right: 6px; }
  button { font: inherit; border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 8px; padding: 6px 12px; cursor: pointer; }
  button.primary { background: var(--acc); border-color: var(--acc); color: #fff; }
  input { font: inherit; width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--ink); }
  form { max-width: 420px; }
  .err { color: #c0392b; min-height: 1.4em; }
  .actions { display: flex; gap: 8px; }
  @media (max-width: 640px) { .tiles, .grid3 { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main>
  <header><h1>Epilykos installs</h1><div class="actions" id="actions" hidden><button id="refresh">Refresh</button><button id="forget">Forget token</button></div></header>
  <section id="login" class="card" hidden>
    <form id="form">
      <h2>Enter your stats token</h2>
      <p class="muted">The STATS_TOKEN you saved in the Worker's settings. This browser remembers it, so you only enter it once.</p>
      <p><input id="token" type="password" autocomplete="current-password" required></p>
      <p class="err" id="err"></p>
      <button class="primary" type="submit">Show the numbers</button>
    </form>
  </section>
  <section id="stats" hidden>
    <div class="tiles">
      <div class="card tile"><h2>Active today</h2><b id="a1"></b></div>
      <div class="card tile"><h2>Active this week</h2><b id="a7"></b></div>
      <div class="card tile"><h2>Active this month</h2><b id="a30"></b></div>
    </div>
    <div class="card"><h2>Active installs over time</h2><svg id="chart" role="img" aria-label="Active installs over time"></svg>
      <div class="legend"><span><i style="background:var(--acc)"></i>Active in the last 7 days</span><span><i style="background:var(--acc2)"></i>Active that day</span></div></div>
    <div class="grid3">
      <div class="card"><h2>By version (last 7 days)</h2><div id="by_version"></div></div>
      <div class="card"><h2>By kind of install</h2><div id="by_kind"></div></div>
      <div class="card"><h2>By channel</h2><div id="by_channel"></div></div>
    </div>
    <p class="muted" id="asof"></p>
  </section>
</main>
<script>
(function () {
  var KEY = 'epilykos-stats-token';
  var $ = function (id) { return document.getElementById(id); };
  var store = { get: function () { try { return localStorage.getItem(KEY); } catch (e) { return null; } },
    set: function (v) { try { localStorage.setItem(KEY, v); } catch (e) {} }, del: function () { try { localStorage.removeItem(KEY); } catch (e) {} } };
  var LABELS = { docker: 'Docker', appliance: 'Appliance', windows: 'Windows', other: 'Other', stable: 'Stable', dev: 'Dev' };

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function show(which) { $('login').hidden = which !== 'login'; $('stats').hidden = which !== 'stats'; $('actions').hidden = which !== 'stats'; }

  function bars(id, counts) {
    var box = $(id); box.textContent = '';
    var rows = Object.keys(counts).map(function (k) { return [k, counts[k]]; }).sort(function (a, b) { return b[1] - a[1]; });
    if (!rows.length) { box.appendChild(el('p', 'muted', 'None yet.')); return; }
    var max = rows[0][1];
    rows.forEach(function (r) {
      var row = el('div', 'bar'), track = el('div', 'track'), fill = el('div', 'fill');
      fill.style.width = (max ? r[1] / max * 100 : 0) + '%';
      track.appendChild(fill);
      row.appendChild(el('span', '', LABELS[r[0]] || r[0])); row.appendChild(track); row.appendChild(el('b', '', String(r[1])));
      box.appendChild(row);
    });
  }

  function chart(points) {
    var svg = $('chart'), NS = 'http://www.w3.org/2000/svg';
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var W = 900, H = 220, L = 40, R = 10, T = 10, B = 28;
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    function add(tag, attrs, text) { var e = document.createElementNS(NS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); if (text !== undefined) e.textContent = text; svg.appendChild(e); return e; }
    if (!points.length) { add('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', fill: 'currentColor', opacity: .6 }, 'No history yet: a point is added each day.'); return; }
    var max = Math.max(1, Math.max.apply(null, points.map(function (p) { return p.active_7d; })));
    var top = Math.ceil(max * 1.15);
    var x = function (i) { return points.length === 1 ? (L + W - R) / 2 : L + i * (W - L - R) / (points.length - 1); };
    var y = function (v) { return T + (H - T - B) * (1 - v / top); };
    [0, .5, 1].forEach(function (f) {
      var v = Math.round(top * f), yy = y(v);
      add('line', { x1: L, x2: W - R, y1: yy, y2: yy, stroke: 'currentColor', 'stroke-opacity': .12 });
      add('text', { x: L - 6, y: yy + 4, 'text-anchor': 'end', 'font-size': 11, fill: 'currentColor', opacity: .6 }, String(v));
    });
    [['active_7d', 'var(--acc)'], ['active_1d', 'var(--acc2)']].forEach(function (s) {
      var d = points.map(function (p, i) { return (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(p[s[0]] || 0).toFixed(1); }).join(' ');
      add('path', { d: d, fill: 'none', stroke: s[1], 'stroke-width': 2.5, 'stroke-linejoin': 'round' });
      points.forEach(function (p, i) { add('circle', { cx: x(i), cy: y(p[s[0]] || 0), r: points.length > 60 ? 0 : 3, fill: s[1] }).appendChild(document.createElementNS(NS, 'title')).textContent = p.date + ': ' + (p[s[0]] || 0); });
    });
    var ticks = Math.min(points.length, 6);
    for (var t = 0; t < ticks; t++) {
      var i = ticks === 1 ? 0 : Math.round(t * (points.length - 1) / (ticks - 1));
      var anchor = ticks > 1 && t === 0 ? 'start' : ticks > 1 && t === ticks - 1 ? 'end' : 'middle';
      add('text', { x: x(i), y: H - 8, 'text-anchor': anchor, 'font-size': 11, fill: 'currentColor', opacity: .6 }, points[i].date.slice(5));
    }
  }

  function load(token, fromForm) {
    return fetch('/stats', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' }).then(function (r) {
      if (r.status === 401) { store.del(); show('login'); $('err').textContent = fromForm ? 'That token is not the one saved in the Worker.' : 'The saved token no longer works. Enter it again.'; return; }
      if (!r.ok) throw new Error('The counter answered ' + r.status);
      return r.json().then(function (s) {
        store.set(token);
        $('a1').textContent = s.active_1d; $('a7').textContent = s.active_7d; $('a30').textContent = s.active_30d;
        bars('by_version', s.by_version); bars('by_kind', s.by_kind); bars('by_channel', s.by_channel);
        chart(s.history || []);
        $('asof').textContent = 'Counted on ' + s.as_of + ' (UTC). An install is active over a period when it sent its daily message at least once in it.';
        show('stats');
      });
    }).catch(function (e) { show('login'); $('err').textContent = 'Could not load the numbers: ' + e.message; });
  }

  $('form').addEventListener('submit', function (e) { e.preventDefault(); $('err').textContent = ''; load($('token').value.trim(), true); });
  $('refresh').addEventListener('click', function () { var t = store.get(); if (t) load(t); });
  $('forget').addEventListener('click', function () { store.del(); $('token').value = ''; show('login'); });
  var saved = store.get();
  if (saved) load(saved); else show('login');
})();
</script>
</body>
</html>`;
