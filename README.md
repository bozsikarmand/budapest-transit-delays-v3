# Késésfigyelő v3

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
| **Workers CPU** | **10 ms / invocation** (HTTP *és* cron) | fejléc-kinyerés olcsó; a teljes parse **szeletelt lánc** (fázis 2) |
| Cron trigger | 5/account | **1 multiplexer trigger** (perc-tick, belső eldöntés) |
| D1 írás | **100 000 sor/nap** (2026.09.01-től kemény cap) | kotegeles: ~12k sor/nap indexszel |
| D1 tárhely | 5 GB, db-enként 500 MB | retencióval évekig elég |
| Pages | korlátlan statikus, 500 build/hó | frontend + MDX |
| KV | 100k írás/nap, 1 GB | ~5k írás/nap |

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

Csúcsidőben ~3–5×-es növekedésre számítunk; a 6 ms-es decode-guard ilyenkor
szeletel (META pend + következő perces folytatás). Minta-feedek: `npm run measure`.

**Kritikus BKK-sajátosság (a v2-ből portolva):** a BKK **nem tölti** a GTFS-RT
`delay` mezőt, és az STU-k mindössze ~14%-ához küldi el a menetrendi horgonyt
a **realcity kiterjesztésben** (STU mező 1006). A késés tehát:
`késés_mp = becsült indulás − menetrendi indulás`, ahol a horgony forrása
(1) realcity kiterjesztés, (2) [fázis 3] statikus GTFS közvetlen trip_id
egyezéssel (a BKK RT trip_id == statikus trip_id). A horgony nélküli járatok
a `pending_json`-ban gyűlnek a fázis-3 feloldáshoz.

## Fogyasztás vs. free tier (tervezett, 2026-os limitjekkel)

| Erőforrás | Limit | A v3 fogyasztása | Arány |
|---|---|---|---|
| Workers request | 100 000/nap | 1 440 cron/nap (+web cache-csel) | ~2% |
| Workers CPU | 10 ms/invocation | ~6–8 ms/perc; guard szeletel csúcson | ráéréses |
| D1 írás | 100 000 sor/nap | ~28k sor/nap (törléssel együtt) | ~28% |
| D1 olvasás | 5M sor/nap | <10k sor/nap | <1% |
| D1 tárhely | 500 MB/db | ~150 MB, a line_day +4 MB/év | ~30% |
| KV írás | 100 000/nap | ~7–8k/nap | ~8% |
| KV tárhely | 1 GB | ~150 MB élő | ~15% |
| META KV (artifact) | a KV limit része | 2×5,6 MB/nap, 7 napos TTL | a KV ~8%-án belül |
| Pages build | 500/hó | 1 éjjeli | 6% |
| GitLab CI (gitlab.com) | 400 perc/hó (privát) / ∞ (publik) | ~120 perc/hó | ~30% / 0% |

## Éles példány

- **Státusz-oldal (gyűjtő):** https://kesesfigyelo.armands.dev/ – élő percdoboz,
  üzemidő, top késett vonalak (a teljes 9 oldalas UI a fázis 4-ben jön)
- **JSON:** `/api/status` · **ping:** `/healthz`

## Állapot

- ✅ **Fázis 1**: collector váz – fetch, dedup, nyers KV, fetch_log + heartbeat (D1 batch), multiplexer, `/` és `/healthz` végpontok, deployolva
- ✅ **Fázis 2**: GTFS-RT decode (realcity kiterjesztés!), perc-doboz (`minute_compact`), órai (`line_hour`) és napi (`line_day`) levezetés, retenciós takarítás, `latest:vp` térkép-KV, szeletelt parse CPU-guarddal – élesben működik
- ✅ **Fázis 3**: statikus GTFS artifact-építő (`scripts/build-static.py`, napi szűrés: 284k → ~40k járat, 5,6 MB) META KV-ben (7 napos TTL – a v3-ban semmi sem igényel fizetési módot), resolver az órai levezetésben (offline teszt: 99,8% feloldás), **GitLab CI**-ban fut (`.gitlab-ci.yml`, napi 02:20 UTC schedule) – **a `CLOUDFLARE_API_TOKEN` CI-változó beállítása a felhasználóra vár**
- ⬜ Fázis 4: Astro + MDX frontend (nicelydone UI), 9 oldal
- ⬜ Fázis 5: AI proxy (Groq, per-IP cap), ntfy digest, API-probe, riasztás-tábla
- ⬜ Fázis 6: keményítés – cache, rate limit, adatminőség oldal, MDX módszertan

## Gyorsindítás

```bash
npm install
cp apps/collector/.dev.vars.example apps/collector/.dev.vars
# szerkeszd: BKK_API_KEY=...  (https://opendata.bkk.hu)

# lokális migráció + dev szerver (a worker cronja itt is percenként megy)
npm run db:local --workspace kesesfigyelo-collector
npm run dev

# ütemezett futtatás kézzel:  curl "localhost:8787/__scheduled?cron=*+*+*+*+*"
# állapot:                   curl localhost:8787/
```

## Üzemeltetés (Cloudflare)

```bash
cd apps/collector

# titok beállítása ÉLESBEN (sosem a repoban!)
npx wrangler secret put BKK_API_KEY

npx wrangler d1 migrations apply kesesfigyelo --remote   # séma
npx wrangler deploy                                       # deploy
npx wrangler tail                                         # élő napló

# feed-mérés (méret, CPU-idő – a fázis 2 szeletméretezéséhez)
npm run measure
```

A provizionálás (KV + D1 létrehozás, idempotens): `bash scripts/provision.sh`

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
