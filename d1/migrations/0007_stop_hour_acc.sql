-- ============================================================================
-- Órai megálló-gyűjtő: a perces digesztek stops_json-ját a tasks Worker
-- percenként, egyenként olvasztja ide. Az órai levezetés így 1 sort olvas
-- a ~60 digeszt json_each-es kibontása (~150k sorolvasás/óra) helyett –
-- e nélkül a D1 free tier napi 5M sorolvasási kerete esténként elfogyott.
-- ============================================================================
CREATE TABLE IF NOT EXISTS stop_hour_acc (
  day         TEXT    NOT NULL,             -- 'YYYY-MM-DD' (UTC)
  hour        INTEGER NOT NULL,             -- 0–23 (UTC)
  acc_json    TEXT    NOT NULL,             -- {route:{stop:[sum,n]}}
  minutes     INTEGER NOT NULL DEFAULT 0,   -- beolvasztott digesztek száma
  last_minute TEXT    NOT NULL,             -- utolsó beolvasztott minute_key
  PRIMARY KEY (day, hour)
);
