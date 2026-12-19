[English](README.md) · **Magyar**

# Késésfigyelő v3

A Késésfigyelő percenként gyűjti a budapesti közösségi közlekedés (BKK) valós
idejű adatait, és megmutatja, mely vonalakon, mikor és hol késnek a járatok. A 3-as verzió teljes egészében a Cloudflare free tierén fut, így
nincs fenntartási költsége.

Két korábbi verzió Cloudflare-native portja:
[budapest-transit-delays-apex](https://github.com/bozsikarmand/budapest-transit-delays-apex)
(Oracle APEX) és
[budapest-transit-delays-laravel](https://github.com/bozsikarmand/budapest-transit-delays-laravel)
(Laravel). Megtartja a gyűjtési szemléletüket (nyers réteg, deduplikáció,
újraépítés a nyers adatból), a mutatóikat és az oldalaikat.

Készült egy ASP.NET Core-port is C#-ban (Blazor, PostgreSQL):
[budapest-transit-delays-aspnet](https://github.com/bozsikarmand/budapest-transit-delays-aspnet).
Egyelőre helyben, Dockerben fut, nyilvános példánya nincs.

**Állapot:** aktív, 2026. Éles példány: https://kesesfigyelo.armands.dev/
(JSON: `/api/status`, ping: `/healthz`).

## Funkciók

- Egy cron Worker percenként letölti a három BKK GTFS-RT feedet (TripUpdates,
  VehiclePositions, Alerts), és saját írású protobuf-olvasóval dekódolja őket.
- A késést a menetrend szerinti időpontokból számolja, mert a BKK nem tölti a GTFS-RT
  `delay` mezőt (lásd [A BKK-feed sajátosságai](#a-bkk-feed-sajátosságai)).
- Vonalankénti és hálózati perces, órai és napi aggregátumok D1-ben,
  retencióval.
- Astro + MDX webes felület magyarul és angolul (`/en/`): áttekintő, vonal (a
  mai perces görbével), térkép, elemzés, összehasonlítás, naptár, adatminőség,
  három nap egyben, AI-asszisztens, funkciók és módszertan.
- JSON API: `/api/status`, `/api/overview`, `/api/alerts`, `/api/map`,
  `/api/routes`, `/api/quality`, `/api/line/<vonal>`, `/api/ai` (POST). A
  válaszokat a Cache API 30–3600 másodpercig tárolja.
- AI-asszisztens proxy (Groq) IP-nkénti korláttal; kulcs nélkül az `/api/ai`
  503-at ad, minden más működik.
- Riasztásnapló, napi összefoglaló ntfy push értesítéssel, 15 percenkénti
  API-próba.
- Helyi demó mód, amely rögzített feedeket játszik vissza, BKK-kulcs és
  Cloudflare-fiók nélkül.

## Architektúra

```
BKK GTFS-RT (TripUpdates, VehiclePositions, Alerts)
   │  percenként (1 cron trigger, multiplexer)
   ▼
apps/collector (Workers)                   .github/workflows/static-gtfs.yml
  kesesfigyelo-collector:                    BKK statikus GTFS zip → tömör
    letöltés + dedup (feed_timestamp)        artifactok a META KV-ben (naponta)
    nyers payload → KV RT_RAW (3 óra TTL)
    dekódolás → perces aggregátumok D1-ben
    JSON API + statikus fájlok (apps/web/dist)
  kesesfigyelo-tasks:
    órai/napi összesítés, próba, összefoglaló → ntfy

D1 (kesesfigyelo): fetch_log, heartbeat, config, perces és órai/napi aggregátumok
KV: RT_RAW (nyers, 3 óra) · SEEN (dedup, 48 óra) · META (kurzorok, rate limit, statikus artifactok)
```

Tervezési döntések:

- **Egyetlen cron trigger.** A free tier fiókonként ötöt enged, ezért a
  `src/multiplexer.ts` task-regisztert tart (`collect`, `stopacc`, `rollups`,
  `probe`, `digest`), és percenként eldönti, melyik task esedékes. Új ütemezés
  = új task-bejegyzés, nem új trigger.
- **Külön tasks Worker.** Az ütemezett munka a `kesesfigyelo-tasks`-ban fut
  (`wrangler.tasks.jsonc`), így saját 10 ms-es CPU-kerete van.
- **Forgó mintavétel időalapú védelem helyett.** Napközben a TripUpdates feed
  5–7 MB, és 4 MB fölött a perces futások negyedét-felét `exceededCpu`
  állította le (mérés: 2026-11-30). Időalapú védelem Workersben nem működik,
  mert a `Date.now()` CPU-munka közben nem halad. A collector ezért percenként
  legfeljebb `TU_BYTE_BUDGET` (1 MB) bájtnyi entitást dekódol; nagy feednél
  minden k-adikat, és a kiválasztás percenként forog, így k perc alatt minden
  járat sorra kerül. Az arány (`sample`) a heartbeatben látszik. A heartbeat már
  a futás elején `ok=0`-val íródik, így egy megszakadt perc is látható marad.
- **Tömörítetlen feedlekérés:** a gzip-kicsomagolás nem terheli a CPU-keretet.
- **A nyers és a feldolgozott adat külön van.** A nyers KV-payloadokból
  (3 óra) minden újraépíthető.
- **A gyakori írás D1-be megy, nem KV-be.** A KV free tier naponta 1000 írást
  és 1000 lista/törlés műveletet enged; a KV csak ritka, nagy értékeket tárol.
- **R2 helyett KV** a statikus artifactokhoz, így semmi sem igényel fizetési
  módot.

### A BKK-feed sajátosságai

A BKK nem tölti a GTFS-RT `delay` mezőket. A megállóidő-frissítéseknek csak
kb. 14%-a hordoz menetrend szerinti időpontot, a realcity kiterjesztésben (1006-os
mező). A késés tehát `késés_mp = becsült indulás − menetrendi indulás`. A
menetrend szerinti időpont forrása (1) a realcity kiterjesztés vagy (2) a statikus GTFS, közvetlen
`trip_id`-egyezéssel (az RT `trip_id` megegyezik a statikussal). A statikus
artifact naponta szűrt (kb. 284 ezerről kb. 40 ezer járatra), és hash-indexszel
tárolt (KFG2 formátum).

### Mért feedek (2026-11-15, éjszakai csúcsidőn kívül)

| Feed | Méret | Entitás | felső szintű scan CPU | teljes dekódolás (stabil) |
|---|---|---|---|---|
| TripUpdates | 0,5 MB | ~480 | 0,15 ms | ~5 ms |
| VehiclePositions | 0,05 MB | ~350 | 0,1 ms | ~0,9 ms |
| Alerts | 0,08 MB | ~50 | 0,01 ms | ~0,5 ms |

Az `npm run measure` megismétli a mérést (`BKK_API_KEY` kell hozzá).

### Free tier fogyasztás (becslések a repóból, 2026-os limitek)

| Erőforrás | Limit | A v3 fogyasztása |
|---|---|---|
| Workers kérés | 100 000/nap | 1440 cron-futás/nap + API (nagyrészt cache-ből) |
| Workers CPU | 10 ms/hívás | forgó mintavétel nagy TripUpdates feednél; órai összesítés SQL-ben |
| D1 írás | 100 000 sor/nap | ~45–50 ezer sor/nap |
| D1 tárhely | 500 MB/adatbázis | ~150 MB, a `line_day` ~4 MB/év növekedés |
| KV írás | 1000/nap | <100/nap |
| KV olvasás | 100 000/nap | ~3 ezer/nap |

## A repó felépítése

| Útvonal | Tartalom |
|---|---|
| `apps/collector/src/` | Worker-kód: `index.ts` (API, collector belépési pont), `index-tasks.ts` (tasks Worker), `multiplexer.ts`, `fetcher.ts`, `protobuf.ts`, `gtfsrt.ts`, `resolver.ts`, `aggregate.ts`, `parseChain.ts`, `staticData.ts`, `ai.ts` |
| `apps/collector/test/` | Vitest-tesztek: protobuf-dekóder, GTFS-RT feldolgozás, fetcher, késésfeloldó, aggregálás |
| `apps/web/` | Astro + MDX frontend (magyar oldalak, angolul a `src/pages/en/` alatt) |
| `d1/migrations/` | D1-séma |
| `fixtures/` | Valódi, négy vonalra vágott BKK-feedek 2026-12-01-ről, egy mini statikus GTFS és a belőle épített artifact |
| `scripts/` | `build-static.py` (statikus GTFS artifact), `seed-local.sh` (helyi demó), `demo-aggregates.mjs`, `make-fixtures.mts`, `provision.sh` (KV + D1, idempotens) |

## Követelmények

- Node.js 22.12 vagy újabb, npm, bash
- Python 3, csak a `scripts/build-static.py`-hoz

A helyi demóhoz nem kell BKK API-kulcs és Cloudflare-fiók; az alábbi
`wrangler`-hívások mind `--local` módban futnak.

## Telepítés, futtatás, tesztelés

```bash
npm install
npm test             # Vitest
npm run typecheck    # tsc a Workerre és a tesztekre
npm run seed:local   # web build, helyi D1-migráció, helyi KV-adat, demó-aggregátumok
npm run dev          # wrangler dev a http://localhost:8787 címen
```

Egy második terminálban futtass le egy gyűjtési percet, és kérdezd le az API-t:

```bash
curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*"
curl http://localhost:8787/api/status      # heartbeat: 3 feed NEW, 12 trip update, 24 jármű
curl http://localhost:8787/api/overview    # utolsó perc, KPI-k, 24 órás trend
curl http://localhost:8787/api/line/3470   # egy vonal (47-es villamos): órák, napok, mai percek
curl http://localhost:8787/api/map         # járműpozíciók és megállók
```

Ezután nyisd meg a http://localhost:8787/ címet. A `wrangler dev` nem indítja
magától a cron triggert; további percekhez ismételd meg az első `curl`-t. Az
API-válaszok cache-eltek, így a frissítés késhet.

A demó mód működése:

- A `seed:local` az `apps/collector/.dev.vars.example` fájlt `.dev.vars` néven
  másolja (csak ha még nem létezik). Ez beállítja a `FEED_SOURCE=fixtures`
  értéket.
- `FEED_SOURCE=fixtures` mellett a collector a `fixtures/rt/*.pb` fájlokból
  (a helyi KV-ba töltve) olvassa a feedeket a BKK hívása helyett. A változó
  nélkül az éles kódút fut.
- A feedben menetrend szerinti időpont nélküli járatokat a `fixtures/static/stop_times_20261201.bin`
  oldja fel, amelyet a `scripts/build-static.py` épít a `fixtures/gtfs-mini`
  könyvtárból.
- Az órai és napi táblákat (`line_hour`, `line_day`, `network_hour`) élesben a
  tasks Worker tölti. Helyben a `seed:local` szintetikus értékeket szúr be
  (`scripts/demo-aggregates.mjs`); ez kihagyható:
  `npm run seed:local -- --no-demo`. A perces adat, a riasztások és a térkép a
  visszajátszott feedekből jön.

Élő BKK-adathoz töröld a `FEED_SOURCE=fixtures` sort az
`apps/collector/.dev.vars`-ból, és add meg a `BKK_API_KEY`-t
(https://opendata.bkk.hu). A statikus artifact élő adathoz:
`python3 scripts/build-static.py --out-dir out`, majd
`wrangler kv key put stop_times_YYYYMMDD.bin --path out/... --binding META --local`.

## Konfiguráció

Élesben Worker secretek, helyben az `apps/collector/.dev.vars` (gitignore-olt):

| Név | Szerep |
|---|---|
| `BKK_API_KEY` | BKK OpenData kulcs; élő adathoz és az `npm run measure`-höz kell |
| `GROQ_API_KEY` | opcionális; az `/api/ai`-t engedélyezi |
| `FEED_SOURCE` | `fixtures` = visszajátszó mód; élesben nincs beállítva |

Az ntfy-beállítások a D1 `config` táblájának sorai: `NTFY_BASE_URL`,
`NTFY_TOPIC`. A statikus GTFS workflow-nak a `CLOUDFLARE_API_TOKEN` és a
`CLOUDFLARE_ACCOUNT_ID` GitHub secret kell. Az `apps/collector/wrangler*.jsonc`
KV- és D1-azonosítói a szerző fiókjához tartoznak; helyben csak nevek.

## Üzembe helyezés (Cloudflare)

```bash
bash scripts/provision.sh                                 # KV + D1, idempotens

cd apps/collector
npx wrangler secret put BKK_API_KEY                       # sosem a repóba
npx wrangler d1 migrations apply kesesfigyelo --remote    # séma, kézzel, deploy előtt
npx wrangler deploy                                       # collector (kézi tartalék)
npx wrangler deploy -c wrangler.tasks.jsonc               # tasks Worker (kézi tartalék)
npx wrangler tail                                         # élő napló
```

Automatikus deploy és feladatok (2026-11-30 óta):

| Mi | Hol | Mikor |
|---|---|---|
| `kesesfigyelo-collector` (a frontend buildjével együtt) | Cloudflare Workers Builds, a GitHub-repóhoz kötve | minden `main`-push |
| `kesesfigyelo-tasks` | Cloudflare Workers Builds, figyelt útvonalak: `apps/collector/*`, `d1/*` | ha a Worker kódja változik |
| statikus GTFS artifact (`routes.json`, `stops.json`, `stop_times_*.bin`) | GitHub Actions, `.github/workflows/static-gtfs.yml` | naponta 02:20 UTC-kor és kézzel |

A D1-migrációk nincsenek a buildben, ezeket kézzel kell futtatni. A napi
ntfy-összefoglaló jelzi a D1 méretét (free tier korlát: 500 MB). A
`.gitlab-ci.yml` ugyanezt a statikus GTFS jobot tartalmazza, csak kézzel
indítható tartalékként.

## CI

A `.github/workflows/ci.yml` titkok nélkül fut: típusellenőrzés, tesztek, annak
ellenőrzése, hogy a fixture-artifact reprodukálható a `fixtures/gtfs-mini`-ből,
valamint `astro build`.

## Fejlesztési előzmények

| Fázis | Tartalom |
|---|---|
| 1 | Collector-váz: letöltés, dedup, `fetch_log` + heartbeat, multiplexer |
| 2 | GTFS-RT dekódolás (realcity kiterjesztés, forgó mintavétel), perces aggregátumok, órai/napi összesítés, retenció |
| 3 | Statikus GTFS artifact a META KV-ben, a menetrend szerinti időpont meghatározása a statikus GTFS-ből, napi GitHub Actions job |
| 4 | Astro + MDX felület |
| 5 | AI proxy, riasztásnapló, napi összefoglaló + ntfy, API-próba |
| 6 | Keményítés: Cache API, D1-összesítők SQL-alapú összevonással, mai perces görbék, adatminőség-oldal, MDX módszertan |

## Feedek

| Feed | URL |
|---|---|
| TripUpdates | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/TripUpdates.pb` |
| VehiclePositions | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/VehiclePositions.pb` |
| Alerts | `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/Alerts.pb` |
| Statikus GTFS | `https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip` |

## Licenc

Kód: MIT, lásd [LICENSE](LICENSE). A `fixtures/` feedadatai és az élő adat:
BKK OpenData, CC BY 4.0.

## Szerző

Bozsik Armand Viktor
