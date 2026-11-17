-- ============================================================================
-- Fázis 6/b: KV-írásmigráció D1-re
--
-- A KV free tier limitje 1000 ÍRÁS/nap – a percenkénti digesztek, dedup-kulcsok
-- és nyers feedek ide NEM férnek be. A D1 100k sor/napot enged, a teljes
-- rendszer így ~50%-on belül marad.
-- ============================================================================

-- Perces digesztek: a collect 1 sorban tárolja az órai levezetéshez
-- (linacc + resacc + stopacc + járműpozíciók együtt)
CREATE TABLE IF NOT EXISTS minute_digests (
  minute_key    TEXT PRIMARY KEY,               -- 'YYYY-MM-DD HH:MM' (UTC)
  lines_json    TEXT NOT NULL DEFAULT '{}',     -- {route:{n,avg,med,p90,max,late,veh}}
  resolved_json TEXT,                           -- {route:{n,sum,max,late}} (statikus feloldás)
  stops_json    TEXT,                           -- {route:[{stop,sum,n}]}
  vehicles_json TEXT,                           -- [{route,lat,lon,vid}] – a térképhez
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Feed-dedup (a SEEN KV helyett; INSERT OR IGNORE + changes számolás)
CREATE TABLE IF NOT EXISTS feed_seen (
  feed_type TEXT    NOT NULL,
  feed_ts   INTEGER NOT NULL,
  PRIMARY KEY (feed_type, feed_ts)
);

-- Denormalizált napi üzemidő (uptime KV helyett)
CREATE TABLE IF NOT EXISTS uptime_day (
  day TEXT PRIMARY KEY,
  n   INTEGER NOT NULL DEFAULT 0,
  ok  INTEGER NOT NULL DEFAULT 0
);

-- Óránkénti statikus feloldási statisztika (resolve: META-kulcsok helyett –
-- a KV list-limit 1000/nap, a quality oldal 60s cache-csel túl sokat listázna)
CREATE TABLE IF NOT EXISTS resolve_hour (
  day      TEXT    NOT NULL,
  hour     INTEGER NOT NULL,
  total    INTEGER NOT NULL DEFAULT 0,
  resolved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, hour)
);

-- A rollups a feldolgozott digest-sorokat TÖRÖLI (D1 delete = írás, beleszámít)
