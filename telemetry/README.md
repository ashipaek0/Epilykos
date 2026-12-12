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
after its last ping. It also keeps each day's totals (three numbers) for 400 days, for the chart. IP addresses, headers
and request logs are not stored.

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

6. Add a daily trigger, so the chart gets a point every day: Settings → Trigger events → Add → Cron, `5 0 * * *`
   (00:05 UTC). In `wrangler.toml` it is the `[triggers]` section.

Workers logs are off unless you turn them on (Workers → your Worker → Logs); leave them off so no request is kept.

## See the numbers

Open the Worker's address in a browser (`https://epilykos-installs.<your-subdomain>.workers.dev`). The first time, enter
the STATS_TOKEN; that browser remembers it ("Forget token" clears it). The page shows the installs active today, this
week and this month, a chart of them over time (one point a day, from the daily trigger and each time you look), and the
last week's installs by version, kind and channel.

The same numbers as JSON:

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
  "as_of": "2026-12-12",
  "history": [{ "date": "2026-12-11", "active_1d": 39, "active_7d": 55, "active_30d": 61 }]
}
```

An install counts as active over a period when it pinged at least once in it. The breakdowns are of the last 7 days.
An install restored from another's backup carries the same id, so the two count as one.
