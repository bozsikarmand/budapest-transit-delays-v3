-- ============================================================================
-- Fázis 5: AI, digest, riasztás-napló, API-egészség
-- ============================================================================

-- Riasztások strukturált naplója (a feedbeli alertek; dedup nap+hash szerint)
CREATE TABLE IF NOT EXISTS alert_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  day     TEXT NOT NULL,                          -- 'YYYY-MM-DD' (UTC)
  seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  routes  TEXT,                                   -- JSON tömb
  header  TEXT NOT NULL,
  hash    TEXT NOT NULL,
  UNIQUE (day, hash)
);

-- Napi digest (összefoglaló + ntfy küldés eredménye)
CREATE TABLE IF NOT EXISTS daily_digest (
  day      TEXT PRIMARY KEY,
  payload  TEXT NOT NULL,                         -- JSON
  sent     INTEGER NOT NULL DEFAULT 0,
  error    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- API-egészség probe (15 percenként, ~4 sor / ciklus)
CREATE TABLE IF NOT EXISTS api_status (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  service    TEXT NOT NULL,                       -- BKK | GROQ | NTFY | OPENMETEO
  ok         INTEGER NOT NULL,
  latency_ms INTEGER,
  error      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Retenció (a napi takarító-feladat végzi): alert_log 7 nap, api_status 7 nap
