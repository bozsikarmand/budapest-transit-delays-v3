-- ============================================================================
-- Fázis 6: hálózati trend percdenormalizálva – az /api/overview olcsóbban olvassa
-- (24 sor óránkénti hálózati medián ahelyett, hogy 24×~236 vonalsort szkennelne)
-- ============================================================================

CREATE TABLE IF NOT EXISTS network_hour (
  day        TEXT    NOT NULL,
  hour       INTEGER NOT NULL,
  med        INTEGER,                          -- hálózati medián késés (mp)
  late       INTEGER NOT NULL DEFAULT 0,        -- ≥5 perc késés összesen
  n          INTEGER NOT NULL DEFAULT 0,        -- megfigyelések
  veh        INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (day, hour)
);
