-- ============================================================================
-- Késésfigyelő v3 – Fázis 2: aggregátum-táblák
--
-- minute_compact: 1 sor/perc, JSON (vonalanként késés-statisztika) – 1440 sor/nap
-- line_hour:      1 sor/(óra × vonal) – ~7200 sor/nap, 30 nap retenció
-- line_day:       1 sor/(nap × vonal) – ~300 sor/nap, végleges
-- ============================================================================

CREATE TABLE IF NOT EXISTS minute_compact (
  minute_key   TEXT PRIMARY KEY,                -- 'YYYY-MM-DD HH:MM' (UTC)
  feed_ts      INTEGER,                         -- TU feed_timestamp (mp)
  tu           INTEGER NOT NULL DEFAULT 0,      -- trip_update entitások
  vp           INTEGER NOT NULL DEFAULT 0,      -- vehicle_position entitások
  lines_json   TEXT  NOT NULL,                  -- {lines:{route:{n,avg,med,p90,max,late,veh}}, alerts:[...]}
  pending_json TEXT,                            -- statikus feloldásra váró járatok [{t,s,e}]
  alerts_n     INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT  NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS line_hour (
  day        TEXT    NOT NULL,
  hour       INTEGER NOT NULL,                  -- 0–23 UTC
  route_id   TEXT    NOT NULL,
  n          INTEGER NOT NULL DEFAULT 0,
  avg        INTEGER NOT NULL DEFAULT 0,        -- mp
  med        INTEGER NOT NULL DEFAULT 0,
  p90        INTEGER NOT NULL DEFAULT 0,
  max        INTEGER NOT NULL DEFAULT 0,
  late       INTEGER NOT NULL DEFAULT 0,        -- ≥5 perc késés járműenként
  veh        INTEGER NOT NULL DEFAULT 0,
  stops_json TEXT,                              -- top megállók [{stop,sum,n}]
  updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (day, hour, route_id)
);

CREATE TABLE IF NOT EXISTS line_day (
  day        TEXT    NOT NULL,
  route_id   TEXT    NOT NULL,
  n          INTEGER NOT NULL DEFAULT 0,
  avg        INTEGER NOT NULL DEFAULT 0,
  med        INTEGER NOT NULL DEFAULT 0,
  p90        INTEGER NOT NULL DEFAULT 0,
  max        INTEGER NOT NULL DEFAULT 0,
  late       INTEGER NOT NULL DEFAULT 0,
  veh        INTEGER NOT NULL DEFAULT 0,
  stops_json TEXT,
  updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (day, route_id)
);

-- Retenció (a napi takarító-feladat végzi):
--   minute_compact 3 nap · line_hour 30 nap · fetch_log 30 nap · heartbeat 90 nap
