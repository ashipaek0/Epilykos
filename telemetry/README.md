# Install counter

Official Epilykos builds send one small, anonymous ping a day (`modules/installPing.js`). This folder is the counter
that receives them: a Cloudflare Worker (`worker.js`) with one KV namespace. It runs on Cloudflare's free plan.

## What is sent and kept

Each ping is `{ id, version, channel, kind }`:

| Field | What it is |
|---|---|
| `id` | A random id made on the install's first start. It is not derived from anything: no serial, address, user or location. |
| `version` | The Epilykos version, for example `3.4.1`. |
| `channel` | `stable` or `dev`. |
| `kind` | `docker`, `appliance` or `windows`. |

The counter keeps one entry per id with those three values and the day it was last seen. An entry is deleted 30 days
after its last ping. IP addresses, headers and request logs are not stored.

Only official builds send it: Docker images and appliances built by CI, and the Windows installer. Development, test
and source runs never do.

## Set it up

1. Install Wrangler (`npm install -g wrangler`) and sign in: `wrangler login`.
2. In this folder, make the KV namespace: `wrangler kv namespace create INSTALLS`. Put the id it prints in
   `wrangler.toml` (`REPLACE_WITH_THE_KV_NAMESPACE_ID`).
3. Choose a long random token for reading the totals and save it as a secret: `wrangler secret put STATS_TOKEN`.
4. Deploy: `wrangler deploy`. It prints the Worker's address, for example
   `https://epilykos-installs.<your-subdomain>.workers.dev`.
5. Set `PING_URL` in `modules/installPing.js` to that address followed by `/ping`, and release. Installs start counting
   from the build that has it.

Workers logs are off unless you turn them on (Workers → your Worker → Logs); leave them off so no request is kept.

## Read the totals

```
curl -H "Authorization: Bearer <STATS_TOKEN>" https://epilykos-installs.<your-subdomain>.workers.dev/stats
```

```json
{
  "active_1d": 41,
  "active_7d": 57,
  "active_30d": 63,
  "by_version": { "3.4.1": 50, "3.4.0": 7 },
  "by_channel": { "stable": 52, "dev": 5 },
  "by_kind": { "docker": 30, "appliance": 22, "windows": 5 },
  "as_of": "2026-12-12"
}
```

An install counts as active over a period when it pinged at least once in it. The breakdowns are of the last 7 days.
An install restored from another's backup carries the same id, so the two count as one.
