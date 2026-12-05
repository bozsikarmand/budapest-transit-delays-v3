#!/usr/bin/env bash
# Helyi demó-környezet előkészítése – Cloudflare-fiók és BKK kulcs NÉLKÜL.
#
#  1. apps/collector/.dev.vars a példából (ha még nincs; a meglévőt nem írja felül)
#  2. a webes frontend buildje (a Worker static assets könyvtára: apps/web/dist)
#  3. helyi D1-migrációk (.wrangler/state, a valódi adatbázishoz nem nyúl)
#  4. helyi META KV: mini KFG2 artifact, stops/routes.json és a replay-feedek
#  5. szintetikus órai/napi demó-aggregátumok (kihagyható: --no-demo)
#
# Minden wrangler-hívás --local: semmi nem megy a Cloudflare-fiókba.
# Használat (a repó gyökeréből):  npm run seed:local  [-- --no-demo]

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
COLLECTOR="$ROOT/apps/collector"
DEMO=1
for arg in "$@"; do
  case "$arg" in
    --no-demo) DEMO=0 ;;
    *) echo "Ismeretlen kapcsoló: $arg" >&2; exit 1 ;;
  esac
done

export WRANGLER_SEND_METRICS=false
wrangler() { (cd "$COLLECTOR" && npx --no-install wrangler "$@"); }

if [ ! -d "$ROOT/node_modules" ]; then
  echo "Előbb: npm install" >&2
  exit 1
fi

echo "==> 1/5 .dev.vars"
if [ -f "$COLLECTOR/.dev.vars" ]; then
  echo "    megvan, nem írom felül (replay módhoz: FEED_SOURCE=fixtures)"
else
  cp "$COLLECTOR/.dev.vars.example" "$COLLECTOR/.dev.vars"
  echo "    létrehozva a példából (FEED_SOURCE=fixtures)"
fi

echo "==> 2/5 web build (apps/web/dist)"
npm run build --workspace kesesfigyelo-web --silent

echo "==> 3/5 helyi D1-migrációk"
CI=1 wrangler d1 migrations apply kesesfigyelo --local

echo "==> 4/5 helyi META KV (statikus artifact + replay-feedek)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
node - "$ROOT/fixtures" "$TMP/kv.json" <<'EOF'
const { readFileSync, writeFileSync } = require('node:fs');
const [dir, out] = process.argv.slice(2);
const b64 = (p) => readFileSync(`${dir}/${p}`).toString('base64');
const txt = (p) => readFileSync(`${dir}/${p}`, 'utf8');
writeFileSync(out, JSON.stringify([
  { key: 'stop_times_20261201.bin', value: b64('static/stop_times_20261201.bin'), base64: true },
  { key: 'stops.json', value: txt('static/stops.json') },
  { key: 'routes.json', value: txt('static/routes.json') },
  { key: 'fixture:TRIP_UPDATES', value: b64('rt/trip_updates.pb'), base64: true },
  { key: 'fixture:VEHICLE_POSITIONS', value: b64('rt/vehicle_positions.pb'), base64: true },
  { key: 'fixture:ALERTS', value: b64('rt/alerts.pb'), base64: true },
]));
EOF
wrangler kv bulk put "$TMP/kv.json" --binding META --local
# a staticData.ts 24 órás cache-e egy korábbi seedből – frissre cseréljük
echo '["static:stops","static:routes"]' > "$TMP/cache-keys.json"
wrangler kv bulk delete "$TMP/cache-keys.json" --binding META --local --force >/dev/null

if [ "$DEMO" = 1 ]; then
  echo "==> 5/5 szintetikus demó-aggregátumok (line_hour, line_day, network_hour)"
  node "$ROOT/scripts/demo-aggregates.mjs" > "$TMP/demo.sql"
  wrangler d1 execute kesesfigyelo --local --file "$TMP/demo.sql" >/dev/null
  echo "    kész"
else
  echo "==> 5/5 demó-aggregátumok kihagyva (--no-demo)"
fi

cat <<'EOF'

Kész. Indítás és egy gyűjtési perc kézi lefuttatása:
  npm run dev
  curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*"
  curl http://localhost:8787/api/overview
Böngészőben: http://localhost:8787/
EOF
