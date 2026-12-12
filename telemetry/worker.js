/**
 * The Epilykos install counter (a Cloudflare Worker with one KV namespace, bound as INSTALLS).
 *
 *   POST /ping   { id, version, channel, kind }  from each official install, once a day (modules/installPing.js)
 *   GET  /stats  Authorization: Bearer <STATS_TOKEN>   active installs over the last 1, 7 and 30 days, by version,
 *                channel and kind
 *
 * Each install is one KV key, its random id, whose metadata holds the version, channel, kind and the day it was last
 * seen; it expires 30 days after its last ping. Nothing else is stored: no IP address, no headers, no request log.
 * Anything that isn't a well-formed ping is refused.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-Za-z.+_-]{1,40}$/;
const CHANNELS = new Set(['stable', 'dev']);
const KINDS = new Set(['docker', 'appliance', 'windows', 'other']);
const KEEP_S = 30 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

const json = (body, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { 'Content-Type': 'application/json' } });

/** A ping's fields, checked, or null. */
export function parsePing(body) {
  if (!body || typeof body !== 'object') return null;
  const { id, version, channel, kind } = body;
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  if (typeof version !== 'string' || !VERSION.test(version)) return null;
  if (!CHANNELS.has(channel) || !KINDS.has(kind)) return null;
  return { id, version, channel, kind };
}

/** Totals from the stored installs' metadata, as of `now` (ms). */
export function tally(entries, now) {
  const day = d => new Date(d).toISOString().slice(0, 10);
  const since = n => day(now - n * DAY_MS);
  const out = { active_1d: 0, active_7d: 0, active_30d: 0, by_version: {}, by_channel: {}, by_kind: {}, as_of: day(now) };
  for (const e of entries) {
    const m = e && e.metadata;
    if (!m || !m.seen) continue;
    if (m.seen >= since(1)) out.active_1d++;
    if (m.seen >= since(7)) {
      out.active_7d++;
      for (const [k, v] of [['by_version', m.version], ['by_channel', m.channel], ['by_kind', m.kind]]) out[k][v] = (out[k][v] || 0) + 1;
    }
    out.active_30d++;
  }
  return out;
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
      const metadata = { version: p.version, channel: p.channel, kind: p.kind, seen: new Date().toISOString().slice(0, 10) };
      await env.INSTALLS.put(p.id, '', { metadata, expirationTtl: KEEP_S });
      return json({ ok: true });
    }
    if (url.pathname === '/stats' && request.method === 'GET') {
      const token = env.STATS_TOKEN;
      if (!token || request.headers.get('authorization') !== `Bearer ${token}`) return json({ error: 'not allowed' }, 401);
      const entries = [];
      let cursor;
      do {
        const page = await env.INSTALLS.list({ cursor, limit: 1000 });
        entries.push(...page.keys);
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return json(tally(entries, Date.now()));
    }
    return json({ error: 'not found' }, 404);
  },
};
