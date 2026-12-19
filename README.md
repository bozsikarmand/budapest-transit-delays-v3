**English** · [Magyar](README.hu.md)

# Késésfigyelő v3 – Budapest transit delay tracker

Késésfigyelő ("delay watcher") collects the real-time data of Budapest public
transport (BKK) every minute and shows which lines run late, when and where. Version 3 runs entirely on the Cloudflare free tier, so
it has no running cost.

It is a Cloudflare-native port of two earlier versions:
[budapest-transit-delays-apex](https://github.com/bozsikarmand/budapest-transit-delays-apex)
(Oracle APEX) and
[budapest-transit-delays-laravel](https://github.com/bozsikarmand/budapest-transit-delays-laravel)
(Laravel). It keeps their collection approach (raw layer, deduplication,
rebuild from raw data), their metrics and their pages.

There is also an ASP.NET Core port in C# (Blazor, PostgreSQL):
[budapest-transit-delays-aspnet](https://github.com/bozsikarmand/budapest-transit-delays-aspnet).
It runs locally in Docker and has no public instance yet.

**Status:** active, 2026. Live instance: https://kesesfigyelo.armands.dev/
(JSON: `/api/status`, ping: `/healthz`).

## Features

- A cron Worker fetches the three BKK GTFS-RT feeds (TripUpdates,
  VehiclePositions, Alerts) every minute and decodes them with a hand-written
  protobuf reader.
- Delays are derived from timetable anchors, because BKK does not fill the
  GTFS-RT `delay` field (see [BKK feed specifics](#bkk-feed-specifics)).
- Minute, hourly and daily aggregates per line and for the whole network are
  stored in D1, with retention.
- Astro + MDX web UI in Hungarian and English (`/en/`): overview, line (with
  today's minute curve), map, analysis, comparison, calendar, data quality,
  three days at once, AI assistant, features and methodology.
- JSON API: `/api/status`, `/api/overview`, `/api/alerts`, `/api/map`,
  `/api/routes`, `/api/quality`, `/api/line/<route>`, `/api/ai` (POST).
  Responses are cached for 30–3600 s with the Cache API.
- AI assistant proxy (Groq) with a per-IP cap; without a key `/api/ai` returns
  503 and everything else works.
- Alert log, daily digest with an ntfy push notification, and an API probe
  every 15 minutes.
- Local demo mode that replays recorded feeds, without a BKK key or a
  Cloudflare account.

## Architecture

```
BKK GTFS-RT (TripUpdates, VehiclePositions, Alerts)
   │  every minute (1 cron trigger, multiplexer)
   ▼
apps/collector (Workers)                   .github/workflows/static-gtfs.yml
  kesesfigyelo-collector:                    BKK static GTFS zip → compact
    fetch + dedup (feed_timestamp)           artifacts in META KV (daily)
    raw payload → KV RT_RAW (3 h TTL)
    decode → minute aggregates in D1
    JSON API + static assets (apps/web/dist)
  kesesfigyelo-tasks:
    hourly/daily rollups, probe, digest → ntfy

D1 (kesesfigyelo): fetch_log, heartbeat, config, minute and hour/day aggregates
KV: RT_RAW (raw, 3 h) · SEEN (dedup, 48 h) · META (cursors, rate limits, static artifacts)
```

Design decisions:

- **One cron trigger.** The free tier allows five per account, so
  `src/multiplexer.ts` holds a task registry (`collect`, `stopacc`, `rollups`,
  `probe`, `digest`) and decides each minute which tasks are due. A new
  schedule is a new task entry, not a new trigger.
- **Separate tasks Worker.** Scheduled work runs in `kesesfigyelo-tasks`
  (`wrangler.tasks.jsonc`), so it gets its own 10 ms CPU budget.
- **Rotating sampling instead of a time guard.** In daytime the TripUpdates
  feed is 5–7 MB, and above 4 MB a quarter to a half of the minute runs were
  stopped with `exceededCpu` (measured 2026-11-30). A time-based guard does not
  work in Workers, because `Date.now()` does not advance during CPU work. The
  collector therefore decodes at most `TU_BYTE_BUDGET` (1 MB) of entities per
  minute; on a large feed it takes every k-th entity and rotates the selection,
  so every trip is covered within k minutes. The ratio (`sample`) appears in the
  heartbeat. The heartbeat is written with `ok=0` at the start of a run, so an
  aborted minute is still visible.
- **Uncompressed feed requests** keep gzip inflation out of the CPU budget.
- **Raw and processed data are kept apart.** Everything can be rebuilt from the
  raw KV payloads (3 hours).
- **Frequent writes go to D1, not KV.** The KV free tier allows 1,000 writes
  and 1,000 list/delete operations per day; KV holds only rare, large values.
- **KV instead of R2** for the static artifacts, so nothing requires a payment
  method.

### BKK feed specifics

BKK does not fill the GTFS-RT `delay` fields. Only about 14% of stop time
updates carry a timetable anchor, in the realcity extension (field 1006). The
delay is therefore `delay_s = estimated departure − scheduled departure`. The
anchor comes from (1) the realcity extension or (2) the static GTFS, matched
directly by `trip_id` (the RT `trip_id` equals the static one). The static
artifact is filtered per day (from about 284k to about 40k trips) and stored
with a hash index (KFG2 format).

### Measured feeds (2026-11-15, night-time off-peak)

| Feed | Size | Entities | top-level scan CPU | full decode (steady) |
|---|---|---|---|---|
| TripUpdates | 0.5 MB | ~480 | 0.15 ms | ~5 ms |
| VehiclePositions | 0.05 MB | ~350 | 0.1 ms | ~0.9 ms |
| Alerts | 0.08 MB | ~50 | 0.01 ms | ~0.5 ms |

`npm run measure` repeats the measurement (needs `BKK_API_KEY`).

### Free-tier usage (estimates from the repo, 2026 limits)

| Resource | Limit | v3 usage |
|---|---|---|
| Workers requests | 100,000/day | 1,440 cron runs/day + API (mostly served from cache) |
| Workers CPU | 10 ms/invocation | rotating sampling on large TripUpdates feeds; hourly rollups in SQL |
| D1 writes | 100,000 rows/day | ~45–50k rows/day |
| D1 storage | 500 MB/database | ~150 MB, `line_day` grows ~4 MB/year |
| KV writes | 1,000/day | <100/day |
| KV reads | 100,000/day | ~3k/day |

## Repository layout

| Path | Contents |
|---|---|
| `apps/collector/src/` | Worker code: `index.ts` (API, collector entry), `index-tasks.ts` (tasks Worker), `multiplexer.ts`, `fetcher.ts`, `protobuf.ts`, `gtfsrt.ts`, `resolver.ts`, `aggregate.ts`, `parseChain.ts`, `staticData.ts`, `ai.ts` |
| `apps/collector/test/` | Vitest tests: protobuf decoder, GTFS-RT parsing, fetcher, delay resolver, aggregation |
| `apps/web/` | Astro + MDX frontend (Hungarian pages, English under `src/pages/en/`) |
| `d1/migrations/` | D1 schema |
| `fixtures/` | Trimmed real BKK feeds from 2026-12-01 (four routes), a mini static GTFS and the artifact built from it |
| `scripts/` | `build-static.py` (static GTFS artifact), `seed-local.sh` (local demo), `demo-aggregates.mjs`, `make-fixtures.mts`, `provision.sh` (KV + D1, idempotent) |

## Requirements

- Node.js 22.12 or newer, npm, bash
- Python 3, only for `scripts/build-static.py`

No BKK API key and no Cloudflare account are needed for the local demo; every
`wrangler` call below is `--local`.

## Install, run and test

```bash
npm install
npm test             # Vitest
npm run typecheck    # tsc for the Worker and the tests
npm run seed:local   # web build, local D1 migrations, local KV data, demo aggregates
npm run dev          # wrangler dev on http://localhost:8787
```

In a second terminal, run one collector minute and query the API:

```bash
curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*"
curl http://localhost:8787/api/status      # heartbeat: 3 feeds NEW, 12 trip updates, 24 vehicles
curl http://localhost:8787/api/overview    # latest minute, KPIs, 24-hour trend
curl http://localhost:8787/api/line/3470   # one line (tram 47): hours, days, today's minutes
curl http://localhost:8787/api/map         # vehicle positions and stops
```

Then open http://localhost:8787/. Cron triggers do not fire automatically in
`wrangler dev`; repeat the first `curl` to simulate further minutes. API
responses are cached, so a refresh can lag behind.

How the demo mode works:

- `seed:local` copies `apps/collector/.dev.vars.example` to `.dev.vars` (only
  if it does not exist). It sets `FEED_SOURCE=fixtures`.
- With `FEED_SOURCE=fixtures` the collector reads the feeds from
  `fixtures/rt/*.pb` (loaded into the local KV) instead of calling BKK. Without
  the variable the code path is the production one.
- Trips without a timetable anchor in the feed are resolved against
  `fixtures/static/stop_times_20261201.bin`, built by `scripts/build-static.py`
  from `fixtures/gtfs-mini`.
- The hourly and daily tables (`line_hour`, `line_day`, `network_hour`) are
  filled by the tasks Worker in production. Locally `seed:local` inserts
  synthetic values (`scripts/demo-aggregates.mjs`); skip them with
  `npm run seed:local -- --no-demo`. Minute data, alerts and the map come from
  the replayed feeds.

For live BKK data, remove the `FEED_SOURCE=fixtures` line from
`apps/collector/.dev.vars` and set `BKK_API_KEY` (https://opendata.bkk.hu). The
static artifact for live data: `python3 scripts/build-static.py --out-dir out`,
then `wrangler kv key put stop_times_YYYYMMDD.bin --path out/... --binding META --local`.

## Configuration

Worker secrets in production, `apps/collector/.dev.vars` locally (git-ignored):

| Name | Purpose |
|---|---|
| `BKK_API_KEY` | BKK OpenData key; needed for live data and `npm run measure` |
| `GROQ_API_KEY` | optional; enables `/api/ai` |
| `FEED_SOURCE` | `fixtures` = replay mode; unset in production |

ntfy settings are rows of the D1 `config` table: `NTFY_BASE_URL`, `NTFY_TOPIC`.
The static GTFS workflow needs the GitHub secrets `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`. The KV and D1 ids in `apps/collector/wrangler*.jsonc`
belong to the author's account; locally they are only names.

## Deployment (Cloudflare)

```bash
bash scripts/provision.sh                                 # KV + D1, idempotent

cd apps/collector
npx wrangler secret put BKK_API_KEY                       # never in the repo
npx wrangler d1 migrations apply kesesfigyelo --remote    # schema, manually before deploy
npx wrangler deploy                                       # collector (manual fallback)
npx wrangler deploy -c wrangler.tasks.jsonc               # tasks Worker (manual fallback)
npx wrangler tail                                         # live log
```

Automatic deploys and jobs (since 2026-11-30):

| What | Where | When |
|---|---|---|
| `kesesfigyelo-collector` (including the frontend build) | Cloudflare Workers Builds, linked to the GitHub repo | every push to `main` |
| `kesesfigyelo-tasks` | Cloudflare Workers Builds, watched paths `apps/collector/*`, `d1/*` | when the Worker code changes |
| static GTFS artifact (`routes.json`, `stops.json`, `stop_times_*.bin`) | GitHub Actions, `.github/workflows/static-gtfs.yml` | daily 02:20 UTC and manually |

D1 migrations are not part of the build; run them manually. The daily ntfy
digest reports the D1 size (free-tier cap: 500 MB). `.gitlab-ci.yml` holds the
same static GTFS job as a manual-only fallback.

## CI

`.github/workflows/ci.yml` runs without secrets: typecheck, tests, a check that
the fixture artifact is reproducible from `fixtures/gtfs-mini`, and
`astro build`.

## Development history

| Phase | Content |
|---|---|
| 1 | Collector skeleton: fetch, dedup, `fetch_log` + heartbeat, multiplexer |
| 2 | GTFS-RT decoding (realcity extension, rotating sampling), minute aggregates, hourly/daily rollups, retention |
| 3 | Static GTFS artifact in META KV, static anchor resolution, daily GitHub Actions job |
| 4 | Astro + MDX UI |
| 5 | AI proxy, alert log, daily digest + ntfy, API probe |
| 6 | Hardening: Cache API, D1 digests with SQL rollups, today's minute curves, data quality page, MDX methodology |

## Feeds

| Feed | URL |
|---|---|
| TripUpdates | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/TripUpdates.pb` |
| VehiclePositions | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/VehiclePositions.pb` |
| Alerts | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/Alerts.pb` |
| Static GTFS | `https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip` |

## Licence

Code: MIT, see [LICENSE](LICENSE). Feed data in `fixtures/` and the live data:
BKK OpenData, CC BY 4.0.

## Author

Armand Viktor Bozsik
