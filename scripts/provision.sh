#!/usr/bin/env bash
# KFG v3 – free-tier erőforrás-provizionálás (idempotens, újrafuttatható).
#
# Létrehozza (vagy újrahasználja) a 3 KV-névteret és a D1 adatbázist,
# majd beírja az azonosítókat a wrangler.jsonc-be. Már létező erőforrást
# nem hoz létre másodszor.

set -euo pipefail
cd "$(dirname "$0")/../apps/collector"

kv_id() {
  # Meglévő névtér id-ja vagy üres
  wrangler kv namespace list 2>/dev/null | grep -oP "\"${1}\".{0,60}?"'"id": "\K[^"]+' | head -1
}

echo "=== KV névterek ==="
declare -A KV_IDS
for binding in RT_RAW SEEN META; do
  lower=$(echo "$binding" | tr '[:upper:]' '[:lower:]')
  existing=$(kv_id "kfg-${lower}")
  if [ -n "$existing" ]; then
    id="$existing"
    echo "$binding: meglevő, id=$id"
  else
    id=$(wrangler kv namespace create "kfg-${lower}" 2>&1 | grep -oP '"id": "\K[^"]+' | head -1)
    echo "$binding: új, id=$id"
  fi
  [ -n "$id" ] || { echo "HIBA: $binding id üres"; exit 1; }
  KV_IDS[$binding]="$id"
done

echo "=== D1 adatbázis ==="
d1id=$(wrangler d1 list 2>/dev/null | grep -oP '\S+(?=\s+\| kesesfigyelo)' | head -1)
if [ -n "$d1id" ]; then
  echo "kesesfigyelo: meglevő, database_id=$d1id"
else
  d1id=$(wrangler d1 create kesesfigyelo 2>&1 | grep -oP 'database_id = "\K[^"]+' | head -1)
  echo "kesesfigyelo: új, database_id=$d1id"
fi
[ -n "$d1id" ] || { echo "HIBA: D1 id üres"; exit 1; }

echo "=== wrangler.jsonc frissítése ==="
for binding in RT_RAW SEEN META; do
  sed -i -E "s/(\"binding\": \"${binding}\",[^}]*\"id\": \")[^\"]+(\")/\1${KV_IDS[$binding]}\2/" wrangler.jsonc
done
sed -i -E "s/(\"database_name\": \"kesesfigyelo\",[^}]*\"database_id\": \")[^\"]+(\")/\1${d1id}\2/" wrangler.jsonc

echo "=== Lokális migrációk ==="
wrangler d1 migrations apply kesesfigyelo --local

echo "Kész. Távoli migráció és deploy:"
echo "  wrangler d1 migrations apply kesesfigyelo --remote"
echo "  wrangler deploy"
