/**
 * BKK feed-letöltő (v2: app/Services/Kfg/BkkFetcher.php portja).
 *
 * Szabályok (a v2-ből átemerve):
 *  - egy kiesett lekérdezés SOSEM állítja le a gyűjtőt – minden hiba naplózva,
 *    a függvény nem dob kivételt kifelé;
 *  - a payload változatlanul tárolódik (nyers réteg, KV, 3 óra TTL);
 *  - kétszintű dedup: fetch előtti (feed_type, feed_timestamp) KV-ellenőrzés;
 *  - az API kulcs és a teljes URL sosem kerül hibaüzenetbe / naplóba.
 *
 * A napló-bejegyzéseket a hívó gyűjti össze és írja ki D1 batch-ben
 * (kevesebb kör, kevesebb írás) – lásd multiplexer.ts.
 */

import { FEED_URLS, type RtFeedType } from './feeds';
import type { Env } from './env';
import { extractFeedTimestamp } from './protobuf';

export type FetchResult = 'NEW' | 'DUPLICATE' | 'ERROR';

export interface FetchLogEntry {
  feed_type: RtFeedType;
  status_code: number | null;
  feed_timestamp: number | null;
  payload_bytes: number | null;
  result: FetchResult;
  error: string | null;
}

const FETCH_TIMEOUT_MS = 20_000;

/**
 * Egy újrapróbálás átmeneti hibánál (hálózati hiba, időtúllépés, HTTP 5xx).
 * A BKK TripUpdates-feedje néha 20 mp alatt sem jön le (2026-12-17: 16 perc
 * a 24 órából), miközben a másik két feed rendben van. Az újrapróbálás csak
 * akkor indul, ha az első kísérlet óta kevesebb mint RETRY_START_LIMIT_MS
 * telt el, és legfeljebb FETCH_BUDGET_MS-ig tart, hogy a perc feldolgozása
 * a következő perc-tick előtt befejeződjön.
 */
export const FETCH_ATTEMPTS = 2;
export const RETRY_START_LIMIT_MS = 30_000;
const FETCH_BUDGET_MS = 45_000;
const MIN_RETRY_TIMEOUT_MS = 5_000;

/** Replay mód: FEED_SOURCE=fixtures (.dev.vars) – csak lokális fejlesztéshez. */
export function isFixtureMode(env: Env): boolean {
  return env.FEED_SOURCE === 'fixtures';
}

/** A replay-fixture META KV-kulcsa (a scripts/seed-local.sh tölti fel). */
export const fixtureKey = (feed: RtFeedType): string => `fixture:${feed}`;

interface Download {
  status: number | null;
  payload: Uint8Array | null;
  error: string | null;
  /** Átmeneti hiba volt-e (újrapróbálható). */
  transient?: boolean;
}

/** Egy letöltési kísérlet; kivételt nem dob, a hibaüzenetben nincs URL/kulcs. */
async function downloadOnce(url: string, timeoutMs: number): Promise<Download> {
  let status: number | null = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // identity: a BKK alapból gzip-pel küld, és a Workers a kitömörítést a
      // meghívás CPU-idejéből végezné (nappal 5-7 MB). Tömörítetlenül a több
      // letöltött bájt hálózati várakozás, nem CPU.
      const response = await fetch(url, {
        headers: { Accept: '*/*', 'Accept-Encoding': 'identity' },
        signal: controller.signal,
      });
      status = response.status;
      if (response.status !== 200) {
        return { status, payload: null, error: `HTTP ${response.status}`, transient: response.status >= 500 };
      }
      return { status, payload: new Uint8Array(await response.arrayBuffer()), error: null };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    // Hálózati/SSL hiba vagy időtúllépés – URL és kulcs nélkül!
    return { status, payload: null, error: `Hálózati hiba: ${e instanceof Error ? e.name : 'ismeretlen'}`, transient: true };
  }
}

/** Letöltés a BKK-tól, átmeneti hibánál egy újrapróbálással (lásd fent). */
async function download(env: Env, feed: RtFeedType): Promise<Download> {
  const keyParam = env.API_KEY_PARAM || 'key';
  const url = `${FEED_URLS[feed]}?${keyParam}=${encodeURIComponent(env.BKK_API_KEY)}`;
  const started = Date.now();
  let result = await downloadOnce(url, FETCH_TIMEOUT_MS);
  for (let attempt = 2; attempt <= FETCH_ATTEMPTS && result.transient; attempt++) {
    const elapsed = Date.now() - started;
    const timeoutMs = Math.min(FETCH_TIMEOUT_MS, FETCH_BUDGET_MS - elapsed);
    if (elapsed >= RETRY_START_LIMIT_MS || timeoutMs < MIN_RETRY_TIMEOUT_MS) break;
    const first = result.error;
    result = await downloadOnce(url, timeoutMs);
    console.log(`[kfg] ${feed} újrapróbálás (${first}) → ${result.error ?? 'OK'}`);
    if (result.error !== null) result = { ...result, error: `${result.error} (${attempt}. kísérlet után)` };
  }
  return result;
}

/** Replay mód: a seed-local.sh által a helyi META KV-ba töltött minta-feed
 *  (fixtures/rt/*.pb) – hálózat és BKK kulcs nélkül. */
async function readFixture(env: Env, feed: RtFeedType): Promise<Download> {
  const buf = await env.META.get(fixtureKey(feed), 'arrayBuffer');
  if (!buf) return { status: null, payload: null, error: 'Fixture hiányzik a META KV-ban (futtasd: npm run seed:local)' };
  return { status: 200, payload: new Uint8Array(buf), error: null };
}

/**
 * Egy RT feed letöltése és nyers tárolása.
 * Visszaadja a napló-bejegyzést és a payloadot (csak NEW esetben –
 * a parse-lánc ugyanabban az invocationben dekódolja); kivételt sosem dob.
 */
export async function fetchRtFeed(env: Env, feed: RtFeedType): Promise<{
  entry: FetchLogEntry;
  payload?: Uint8Array;
}> {
  const entry = (result: FetchResult, patch: Partial<FetchLogEntry> = {}): FetchLogEntry => ({
    feed_type: feed,
    status_code: null,
    feed_timestamp: null,
    payload_bytes: null,
    result,
    error: null,
    ...patch,
  });

  try {
    const replay = isFixtureMode(env);
    const { status, payload, error } = replay ? await readFixture(env, feed) : await download(env, feed);

    if (error !== null || payload === null || payload.length === 0) {
      return { entry: entry('ERROR', {
        status_code: status,
        error: error ?? 'Üres payload',
      }) };
    }

    const feedTs = extractFeedTimestamp(payload);
    if (feedTs === null) {
      return { entry: entry('ERROR', {
        status_code: status,
        payload_bytes: payload.length,
        error: 'A feed_timestamp nem dekódolható',
      }) };
    }

    // Fetch-szintű dedup D1-ben (a KV 1000 írás/nap limitje miatt):
    // INSERT OR IGNORE – ha már létezik, a feed régi.
    // Replay módban ugyanaz a fixture jön minden percben: a dedup-kulcs a
    // lejátszás perce, különben az első perc után minden DUPLICATE lenne.
    const dedupTs = replay ? Math.floor(Date.now() / 60_000) * 60 : feedTs;
    let dupValtozas = 0;
    try {
      const eredmeny = await env.DB.prepare(
        `INSERT OR IGNORE INTO feed_seen (feed_type, feed_ts) VALUES (?, ?)`,
      ).bind(feed, dedupTs).run();
      dupValtozas = eredmeny.meta.changes;
    } catch (e) {
      // D1-hiba esetén nem deduplálunk – az újra-feldolgozás ártatlan
      console.error(`[kfg] feed_seen írás hiba (${feed}):`, e);
      dupValtozas = 1;
    }
    if (dupValtozas === 0) {
      return { entry: entry('DUPLICATE', {
        status_code: status,
        feed_timestamp: feedTs,
        payload_bytes: payload.length,
      }) };
    }

    // A nyers KV-réteg kivezetve (a KV free tier 1000 írás/nap limitje miatt):
    // a rebuild-forrás a 3 napig megmaradó minute_compact + minute_digests.
    // A D1-es feed_seen dedupot fent már elvégeztük.

    return { entry: entry('NEW', {
      status_code: status,
      feed_timestamp: feedTs,
      payload_bytes: payload.length,
    }), payload };
  } catch (e) {
    // Végső menedék: a fetch sosem dob kivételt az ütemező felé.
    return { entry: entry('ERROR', {
      error: `Váratlan fetch hiba: ${e instanceof Error ? e.name : 'ismeretlen'}`,
    }) };
  }
}
