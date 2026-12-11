#!/usr/bin/env bash
# Prepares a local demo environment, WITHOUT a Cloudflare account or BKK key.
#
#  1. apps/collector/.dev.vars from the example (only if missing; an existing one is kept)
#  2. web frontend build (the Worker static assets directory: apps/web/dist)
#  3. local D1 migrations (.wrangler/state; the real database is not touched)
#  4. local META KV: mini KFG2 artifact, stops/routes.json and the replay feeds
#  5. synthetic hourly/daily demo aggregates (skip with --no-demo)
#
# Every wrangler call is --local: nothing goes to the Cloudflare account.
# Usage (from the repository root):  npm run seed:local  [-- --no-demo]

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
COLLECTOR="$ROOT/apps/collector"
DEMO=1
for arg in "$@"; do
  case "$arg" in
    --no-demo) DEMO=0 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

export WRANGLER_SEND_METRICS=false
wrangler() { (cd "$COLLECTOR" && npx --no-install wrangler "$@"); }

if [ ! -d "$ROOT/node_modules" ]; then
  echo "Run npm install first" >&2
  exit 1
fi

echo "==> 1/5 .dev.vars"
if [ -f "$COLLECTOR/.dev.vars" ]; then
  echo "    exists, left unchanged (replay mode needs FEED_SOURCE=fixtures)"
else
  cp "$COLLECTOR/.dev.vars.example" "$COLLECTOR/.dev.vars"
  echo "    created from the example (FEED_SOURCE=fixtures)"
fi

echo "==> 2/5 web build (apps/web/dist)"
npm run build --workspace kesesfigyelo-web --silent

echo "==> 3/5 local D1 migrations"
CI=1 wrangler d1 migrations apply kesesfigyelo --local

echo "==> 4/5 local META KV (static artifact + replay feeds)"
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
# staticData.ts may hold a 24-hour cache from an earlier seed; replace it with fresh data
echo '["static:stops","static:routes"]' > "$TMP/cache-keys.json"
wrangler kv bulk delete "$TMP/cache-keys.json" --binding META --local --force >/dev/null

if [ "$DEMO" = 1 ]; then
  echo "==> 5/5 synthetic demo aggregates (line_hour, line_day, network_hour)"
  node "$ROOT/scripts/demo-aggregates.mjs" > "$TMP/demo.sql"
  wrangler d1 execute kesesfigyelo --local --file "$TMP/demo.sql" >/dev/null
  echo "    done"
else
  echo "==> 5/5 demo aggregates skipped (--no-demo)"
fi

cat <<'EOF'

Done. Start the worker and run one collection minute by hand:
  npm run dev
  curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*"
  curl http://localhost:8787/api/overview
In a browser: http://localhost:8787/
EOF
