# AGENTS.md – Késésfigyelő v3

Cloudflare-native port a v1 (Oracle APEX) és v2 (Laravel) rendszerekből.
Cél: 100%-os funkcionális paritás a CF free tieren, 0 Ft fenntartással.
Kommunikáció és kód-kommentek nyelve: **magyar** (a v1/v2 konvenció).

## Struktúra

- `apps/collector/` – Cloudflare Worker: cron-multiplexer, fetch, dedup, nyers KV, D1 napló
  - `src/multiplexer.ts` – task-regiszter (1 cron trigger! új ütemezés = új Task bejegyzés)
  - `src/fetcher.ts` – feed-letöltő (sosem dob kivételt, sosem naplóz titkot)
  - `src/protobuf.ts` – minimalista wire-reader (CPU-szegény, allokáció-mentes)
- `d1/migrations/` – D1 séma (kötegelt írás, kevés index!)
- `scripts/provision.sh` – KV + D1 provizionálás (idempotens)
- [fázis 2-től: parse-lánc] [fázis 3-tól: .github/workflows, apps/web]

## Parancsok

```bash
npm install                       # workspace-ök telepítése
npm run dev                       # wrangler dev (localhost:8787)
npm run measure                   # feed-mérés (BKK_API_KEY kell)
npm run types:check --workspace kesesfigyelo-collector   # tsc
npm run db:local --workspace kesesfigyelo-collector      # lokális migráció
```

Ütemezett futtatás dev-ben: `curl "localhost:8787/__scheduled?cron=*+*+*+*+*"`
(dev-et `--test-scheduled` nélkül indítva az `/__scheduled` 404-et ad!)

## BKK GTFS-RT sajátosságok (fontos!)

- A BKK **NEM tölti** a `StopTimeEvent.delay`-t és a `TripUpdate.delay`-t.
- A menetrendi horgony az STU **1006** mezőjében (realcity kiterjesztés):
  scheduled_arrival=1, scheduled_departure=2 – de csak ~14% of STU-hoz.
- Késésképlet: `késés_mp = becsült indulás − menetrendi indulás`.
- A statikus pótláshoz: a BKK RT trip_id == statikus GTFS trip_id
  (közvetlen egyezés, a v2 `kfg_trip_map` is így épült).
- A horgony nélküli járatok `pending_json`-ba mennek, fázis 3 oldja fel.

## Éles üzemeltetési tapasztalatok (2026-11-15)

- **Cron-propagáció**: új trigger regisztrációja után az első tüzelés
  ~5–10 percet is várhat. Ez nem hiba, nem kell redeployolni.
- **`wrangler kv key list/get` alapból LOKÁLIS** (wrangler 4) – éles
  adatokhoz mindig `--remote` kell, különben üres listát látunk.
- A Workers Logs (tail) a cron-invocationöket is mutatja; a multiplexer
  tick-logja (`[kfg] tick …`) az első percben látható.
- **Domain az armands.dev alatt:** a `kesesfigyelo.armands.dev` Workers
  Custom Domain (`custom_domain: true` a wrangler.jsonc-ben, 2026-12-07 óta),
  saját DNS-rekorddal. Korábban route volt (`kesesfigyelo.armands.dev/*`), és
  csak a `*.armands.dev` wildcard rekordon át kapott forgalmat; a wildcard
  egy már nem létező tunnelre mutat, a Custom Domain ettől független.

## Free-tier fegyelem – EZEKNEK a korlátoknak tervezünk

- **Workers CPU 10 ms / invocation** (cronra is!): ne írjunk egy percben
  megoldható parse-t egy invocationbe – szeleteljünk KV-kurzorral.
- **D1 100k sor írás/nap, kemény cap**: új tábla/insert előtt számolj!
  (indexelt beszúrás = 2–3 írt sor). Cél: napi összes < 30k.
- **KV 1 000 írás/nap** (olvasás: 100k/nap), KV érték max ~25 MB (feed-félméretek ok).
- **Cron trigger max 5/account**: mindig a multiplexerbe kerül az új ütem.
- Subrequest 50/invocation, memória 128 MB.

## Szigorú szabályok

1. **Titok** (BKK_API_KEY, GROQ_API_KEY) SOSEM: repóba, naplóba, hibaüzenetbe,
   URL-be. Csak Worker secret / `.dev.vars` (gitignore-olt).
2. **Nyers vs feldolgozott külön**: RT_RAW KV a rebuild-forrás, 3 óra TTL.
3. **Dedup**: `SEEN` KV `(feed, feed_timestamp)` kulccsal, 48 óra.
4. **A fetch sosem áll le**: hiba = fetch_log ERROR sor, következő perc megy tovább.
5. D1 migrációk a `d1/migrations/`-be, wranglerrel alkalmazva (lokális + remote).
6. Minta-feedek a `samples/` alá mehetnek, de csak `*.pb` gitignore mellett.

## Verziókövetés

Git repo a gyökér; commit-oláshoz kérd a felhasználót. A CF-erőforrások
(KV, D1, Worker) az `cf@armands.site` accounton élnek, azonosítók a
`apps/collector/wrangler.jsonc`-ben.
