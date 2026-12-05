/**
 * Worker-környezet típusa.
 *
 * Lefedi a wrangler.jsonc bindingjait. A `wrangler types` ezt a fájlt
 * felülírhatja (worker-configuration.d.ts); addig kézzel tartjuk szinkronban.
 */

export interface Env {
  /** Nyers GTFS-RT payloadok, 3 óra TTL – újraépítési forrás (v2: kfg_rt_raw). */
  RT_RAW: KVNamespace;
  /** Már látott (feed, feed_timestamp) párok, 48 óra TTL – fetch-szintű dedup. */
  SEEN: KVNamespace;
  /** Parse-kurzor, rate-limitek, egyéb munkaállapot + a statikus GTFS
   *  artifactek (stop_times_YYYYMMDD.bin, stops/routes.json, 7 napos TTL).
   *  R2 helyett: a v3-ban semmi nem igényel fizetési módot. */
  META: KVNamespace;
  /** D1: fetch_log, heartbeat, config, minute_compact, line_hour, line_day. */
  DB: D1Database;
  /** Workers Static Assets: az Astro build kimenete (apps/web/dist). */
  ASSETS: Fetcher;
  /** BKK OpenData API kulcs (titok – SOSEM naplózható!). */
  BKK_API_KEY: string;
  /** Groq API kulcs az AI-assziszten shez (titok; nélküle az /api/ai 503). */
  GROQ_API_KEY?: string;
  /** 'fixtures' = replay mód: a feedek a META KV `fixture:*` kulcsaiból jönnek
   *  (lásd scripts/seed-local.sh), BKK kulcs nélkül. Élesben nincs beállítva. */
  FEED_SOURCE?: string;
  /** Kulcs paraméter neve (BKK: 'key'). */
  API_KEY_PARAM?: string;
}

export const RAW_TTL_SEC = 3 * 60 * 60; // nyers payload retenció: 3 óra
export const SEEN_TTL_SEC = 48 * 60 * 60; // dedup-ablak: 48 óra
