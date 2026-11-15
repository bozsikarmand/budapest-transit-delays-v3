-- ============================================================================
-- Késésfigyelő v3 – D1 séma
--
-- Free-tier íráskvóta-szabály (100k sor/nap, 2026.09.01-től kemény cap):
-- kevés index, kotegeles beszuras. Napi üzemben ~12k sor indexszel együtt.
-- ============================================================================

-- Minden feed-lekérdezés naplója (v2: kfg_rt_raw naplórésze).
-- A nyers payload NINCS itt – az a KV-ben él (RT_RAW, 3 óra TTL).
CREATE TABLE IF NOT EXISTS fetch_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_type      TEXT    NOT NULL,              -- TRIP_UPDATES | VEHICLE_POSITIONS | ALERTS | GTFS_ZIP | WEATHER
  status_code    INTEGER,                       -- HTTP státusz (null = hálózati hiba)
  feed_timestamp INTEGER,                       -- a feed saját időbélyege (mp)
  payload_bytes  INTEGER,                       -- letöltött méret
  result         TEXT    NOT NULL,              -- NEW | DUPLICATE | ERROR
  error          TEXT,                          -- SOSEM tartalmaz URL-t / API kulcsot!
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_fetch_log_type_created ON fetch_log (feed_type, created_at);

-- Üzemidő-bizonyítás: percenkénti heartbeat, ezredmásodperc-pontosan.
-- A "folyamatos rögzítés" kimutatásának elsődleges forrása.
CREATE TABLE IF NOT EXISTS heartbeat (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  minute_key TEXT    NOT NULL,                  -- 'YYYY-MM-DD HH:MM' (UTC)
  beat_ms    INTEGER NOT NULL,                  -- epoch ms
  tasks      TEXT,                              -- JSON: mely feladatok futottak
  ok         INTEGER NOT NULL DEFAULT 1,
  created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_heartbeat_minute ON heartbeat (minute_key);

-- Nem-titkos konfig (titok SOSEM ide – azok Worker secret bindingok).
CREATE TABLE IF NOT EXISTS config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Retenció (üzemeltetés, későbbi fázisban takarító-jobbal):
--   fetch_log: 30 nap (~130k sor)   heartbeat: 90 nap (~130k sor)
