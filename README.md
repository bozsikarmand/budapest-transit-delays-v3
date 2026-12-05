# Késésfigyelő v3

## Quick start for reviewers

Budapest public transport delay monitor on Cloudflare Workers: a cron Worker
fetches the BKK GTFS-RT feeds every minute, decodes them with a hand-written
protobuf reader, stores minute/hour/day aggregates in D1 and serves an Astro UI
and a JSON API. The rest of this README is in Hungarian.

Requirements: Node.js 22.12 or newer, npm, bash. Python 3 only for `scripts/build-static.py`. No BKK API key and no Cloudflare
account are needed for the steps below; every `wrangler` call is `--local`.

```bash
npm install
npm test             # Vitest: protobuf decoder, GTFS-RT parsing, delay resolver, aggregation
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
responses are cached for 30-3600 s (Cache API), so a refresh can lag behind.

How the demo mode works:

- `seed:local` copies `apps/collector/.dev.vars.example` to `.dev.vars` (only if
  it does not exist). It sets `FEED_SOURCE=fixtures`.
- With `FEED_SOURCE=fixtures` the collector reads the feeds from
  `fixtures/rt/*.pb` (loaded into the local KV) instead of calling BKK.
  These are real BKK feeds from 2026-12-01, cut to four routes. Without the
  variable the code path is the production one.
- Trips without a schedule anchor in the feed are resolved against
  `fixtures/static/stop_times_20261201.bin`, built by `scripts/build-static.py`
  from the mini GTFS in `fixtures/gtfs-mini`.
- Hourly and daily tables (`line_hour`, `line_day`, `network_hour`) are filled
  by a separate Worker in production. Locally `seed:local` inserts synthetic
  values for them (`scripts/demo-aggregates.mjs`); skip with
  `npm run seed:local -- --no-demo`. Minute data, alerts and the map come from
  the replayed feeds.

What needs real credentials:

- Live data: a BKK OpenData key (`BKK_API_KEY` in `.dev.vars`, remove
  `FEED_SOURCE`). `npm run measure` also needs it.
- AI assistant (`/api/ai`): `GROQ_API_KEY`; without it the endpoint returns 503.
- Deployment, remote D1/KV and the nightly static GTFS upload: a Cloudflare
  account. The ids and route in `apps/collector/wrangler.jsonc` belong to the
  author's account and are only used as local names in `wrangler dev`.

CI (`.github/workflows/ci.yml`) runs typecheck, tests, a reproducibility check
of the fixture artifact and `astro build` without secrets.

Licence: MIT. Feed data in `fixtures/`: BKK OpenData, CC BY 4.0.

---

**Percenként gyűjti a budapesti közösségi közlekedés (BKK) valós idejű adatait,
és megmutatja: melyik vonalon, mikor és hol romlik el a menetrend – a
Cloudflare free tieren, 0 Ft fenntartási költséggel.**

A [kesesfigyelo-apex](../kesesfigyelo-apex) (Oracle APEX) és a
[kesesfigyelo-laravel](../kesesfigyelo-laravel) (Laravel + SQLite) rendszerek
**v3-as, Cloudflare-native portja**: ugyanaz a gyűjtő-szemlélet (nyers réteg +
dedup + rebuild), ugyanazok a mutatók és oldalak, de minden a CF free tieren fut.

## Miért fér ez el ingyen? (a free tier számai, 2026)

| Erőforrás | Free limit | A v3 használata |
|---|---|---|
| Workers request | 100 000/nap (cron is ez) | pipeline ~5–10k/nap |
| **Workers CPU** | **10 ms / invocation** (HTTP *és* cron) | fejléc-kinyerés olcsó; nagy feednél a parse **forgó mintavétellel** fut |
| Cron trigger | 5/account | **1 multiplexer trigger** (perc-tick, belső eldöntés) |
| D1 írás | **100 000 sor/nap** (2026.09.01-től kemény cap) | kotegeles: ~12k sor/nap indexszel |
| D1 tárhely | 5 GB, db-enként 500 MB | retencióval évekig elég |
| Pages | korlátlan statikus, 500 build/hó | frontend + MDX |
| KV | 1 000 írás/nap, 100k olvasás/nap, 1 GB | <100 írás/nap |

## Architektúra

```
BKK GTFS-RT (TripUpdates, VehiclePositions, Alerts)
   │  percenként (1 cron trigger, multiplexer)
   ▼
apps/collector (Worker)                    .gitlab-ci.yml (fázis 3)
  fetch + dedup (feed_timestamp)             BKK statikus GTFS zip → tömör JSON
  nyers payload → KV RT_RAW (3 óra TTL)              │
  protobuf fejléc → feed_timestamp                   ▼
  D1 batch: fetch_log + heartbeat           apps/web (Astro + MDX, Pages)
  [fázis 2: szeletelt parse-lánc →           9 oldal + AI + ntfy digest
   minute_compact / line_hour / line_day]
  [fázis 5: probe 15p, digest → ntfy]

D1 (kesesfigyelo):  fetch_log · heartbeat · config  [fázis 2: minute_compact,
                     line_hour, line_day, api_status, daily_digest]
KV:  RT_RAW (nyers, 3h) · SEEN (dedup, 48h) · META (kurzor, rate-limit)
```

## Mért adatok (2026-11-15, éjszakai off-peak)

| Feed | Méret | Entitás | top-scan CPU | teljes decode (steady) |
|---|---|---|---|---|
| TripUpdates | 0,5 MB | ~480 | 0,15 ms | ~5 ms |
| VehiclePositions | 0,05 MB | ~350 | 0,1 ms | ~0,9 ms |
| Alerts | 0,08 MB | ~50 | 0,01 ms | ~0,5 ms |

Az éles mérés (2026-11-30) szerint a TRIP_UPDATES nappal 5–7 MB (éjjel 0,65 MB),
és 4 MB fölött a perces futások negyede-fele `exceededCpu`-val leállt. Időalapú
guard Workersben nem működik (a `Date.now()` CPU-munka közben nem halad), ezért
a collector **forgó mintavétellel** dolgozik: percenként legfeljebb
`TU_BYTE_BUDGET` (1 MB) bájtnyi entitást dekódol, nagy feednél minden k-adikat,
és a kiválasztott hányad percenként forog, így k perc alatt minden járat sorra
kerül. Az arány (`sample`) a heartbeatben látszik; a heartbeat már a futás elején
`ok=0`-val íródik, így egy megszakadt perc sem tűnik el. Minta-feedek: `npm run measure`.

**Kritikus BKK-sajátosság (a v2-ből portolva):** a BKK **nem tölti** a GTFS-RT
`delay` mezőt, és az STU-k mindössze ~14%-ához küldi el a menetrendi horgonyt
a **realcity kiterjesztésben** (STU mező 1006). A késés tehát:
`késés_mp = becsült indulás − menetrendi indulás`, ahol a horgony forrása
(1) realcity kiterjesztés, (2) [fázis 3] statikus GTFS közvetlen trip_id
egyezéssel (a BKK RT trip_id == statikus trip_id). A horgony nélküli járatok
a `pending_json`-ban gyűlnek a fázis-3 feloldáshoz.

## Fogyasztás vs. free tier (a REFAKTOR után, 2026-os limitjekkel)

| Erőforrás | Limit | A v3 fogyasztása | Arány |
|---|---|---|---|
| Workers request | 100 000/nap | 1 440 cron/nap + API (Cache API-val a nézettség nagy része edge-ről megy) | ~2–5% |
| Workers CPU | 10 ms/invocation | forgó mintavétel nagy TU-feednél + perces digesztelés; órai olvasztás SQL-ben (a D1 végzi) | csúcsidőben mintavételez |
| D1 írás | 100 000 sor/nap | ~45–50k sor/nap (gyűjtés + digesztek + feed-dedup + levezetések + takarítás) | **~50%** |
| D1 olvasás | 5M sor/nap | <0,5M (API-cache + SQL-olvasztás) | <10% |
| D1 tárhely | 500 MB/db | ~150 MB, a line_day +4 MB/év | ~30% |
| **KV írás** | **1 000/nap** | **<100/nap** (artifact 2–4 + AI-számláló + parse-resume) | **<10%** |
| **KV olvasás** | 100 000/nap | ~3k (artifact/perc + stops/routes cache) | ~3% |
| **KV lista/törlés** | **1 000/nap** | ~0 (a digesztelés D1-ben) | ~0% |
| KV tárhely | 1 GB | ~60 MB (artifactek, 7 napos TTL) | ~6% |
| Cache API | ingyenes | API-válaszok 30–3600 s TTL | – |
| Pages build | 500/hó | 1 éjjeli | 6% |
| GitLab CI (gitlab.com) | 400 perc/hó (privát) / ∞ (publik) | ~120 perc/hó | ~30% / 0% |

**A lecke:** a KV free tier írás/lista limitje 1000/nap (nem 100k!) – a gyakori
írások D1-be költöztek; a KV ritka, nagy értékekre maradt (napi artifact).

## Éles példány

- **Státusz-oldal (gyűjtő):** https://kesesfigyelo.armands.dev/ – élő percdoboz,
  üzemidő, top késett vonalak (a teljes 9 oldalas UI a fázis 4-ben jön)
- **JSON:** `/api/status` · **ping:** `/healthz`

## Állapot (2026-11-17 este – minden fázis élőben)

- ✅ **Fázis 1**: collector váz – fetch, dedup, fetch_log + heartbeat (D1 batch), multiplexer
- ✅ **Fázis 2**: GTFS-RT decode (realcity kiterjesztés, csúcsidőben forgó mintavétel), perc-doboz, órai/napi levezetés, retenció
- ✅ **Fázis 3**: statikus GTFS artifact (napi szűrés 284k → ~40k járat, KFG2 hash-index) META KV-ben, perces statikus feloldás (99%+), GitHub Actions (napi 02:20 UTC)
- ✅ **Fázis 4**: 10 oldalas Astro + MDX UI (áttekintő, vonal + élő perces görbe, térkép, elemzés, összehasonlítás, naptár, adatminőség, 3 nap egyben, AI-asszisztens, funkciók, módszertan)
- ✅ **Fázis 5**: AI proxy (Groq, per-IP cap), riasztás-napló, napi digest + ntfy push, API-probe
- ✅ **Fázis 6**: keményítés – API-cache (Cache API), D1-digesztek + SQL-olvasztás, perces „ma” görbék, adatminőség oldal, MDX módszertan
- 🏆 **Élő bizonyíték 2026-11-17 15:05 UTC**: a 14. óra levezetése nappali csúcson – 280 vonal, 376k megfigyelés, 190k statikus feloldás, kivétel és kvóta-túllépés nélkül

Ismert átmeneti nyomok: a mai 12–13. óra hiányzik a `line_hour`-ból (a délelőtti átállás órái; a perc-szintű nyers adat megvan), holnapra teljes lesz a nap.

## Gyorsindítás

Demó mód, BKK kulcs és Cloudflare-fiók nélkül (részletek fent, angolul):

```bash
npm install
npm test && npm run typecheck
npm run seed:local        # web build + helyi D1-migráció + helyi KV + demó-aggregátumok
npm run dev               # wrangler dev, :8787

# egy gyűjtési perc kézzel (lokálisan a cron nem fut magától):
curl "localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*"
curl localhost:8787/api/overview
```

Élő BKK-adattal: az `apps/collector/.dev.vars`-ban töröld a `FEED_SOURCE=fixtures`
sort, és add meg a `BKK_API_KEY`-t (https://opendata.bkk.hu). A statikus
artifact élő adathoz: `python3 scripts/build-static.py --out-dir out`, majd
`wrangler kv key put stop_times_YYYYMMDD.bin --path out/... --binding META --local`.

## Üzemeltetés (Cloudflare)

```bash
cd apps/collector

# titok beállítása ÉLESBEN (sosem a repoban!)
npx wrangler secret put BKK_API_KEY

npx wrangler d1 migrations apply kesesfigyelo --remote   # séma (kézzel, deploy előtt)
npx wrangler deploy                                       # collector, kézi tartalék
npx wrangler deploy -c wrangler.tasks.jsonc               # tasks worker, kézi tartalék
npx wrangler tail                                         # élő napló

# feed-mérés (méret, CPU-idő – a fázis 2 szeletméretezéséhez)
npm run measure
```

A provizionálás (KV + D1 létrehozás, idempotens): `bash scripts/provision.sh`

### Automatikus deploy és CI (2026-11-30-tól)

| Mi | Hol fut | Mikor |
|---|---|---|
| `kesesfigyelo-collector` deploy (frontend buildje is) | Cloudflare Workers Builds, a GitHub-repóhoz kötve | minden `main`-push |
| `kesesfigyelo-tasks` deploy | Cloudflare Workers Builds, figyelt útvonal: `apps/collector/*`, `d1/*` | ha a worker kódja változik |
| statikus GTFS artifact (`routes.json`, `stops.json`, `stop_times_*.bin`) | GitHub Actions: `.github/workflows/static-gtfs.yml` | naponta 02:20 UTC és kézzel |

A D1-migrációk nincsenek a buildben, azokat továbbra is kézzel kell futtatni.
A napi ntfy-digest jelzi a D1 méretét (free-tier korlát: 500 MB).

## Szabályok (a v1/v2-ből átemerve)

- **A titok sosem kerül kódba/naplóba** – a kulcsok Worker secret bindingok;
  hibaüzenet sosem tartalmaz URL-t/kulcsot.
- **Nyers és feldolgozott szigorúan külön** – a nyers KV payloadból (3 óra)
  minden újraépíthető.
- **Dedup** feed-szinten: `(feed_type, feed_timestamp)` a SEEN KV-ben, 48 óra.
- **Hibatűrés**: egy kiesett lekérdezés sosem állítja le a gyűjtőt; a watchdog
  (fázis 2 végén) a nyers rétegből pótolja a lyukakat.
- **D1 íráskorlát**: kotegeles beszúrás, kevés index; minden új táblához
  készítsünk napi sor-számítást a 100k/nap caphez.

## Feed-jeink

| Feed | URL |
|---|---|
| TripUpdates | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/TripUpdates.pb` |
| VehiclePositions | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/VehiclePositions.pb` |
| Alerts | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/Alerts.pb` |
| Statikus GTFS | `https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip` |

Adat: BKK OpenData, CC BY 4.0. API kulcs: https://opendata.bkk.hu
