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
import { RAW_TTL_SEC, SEEN_TTL_SEC, type Env } from './env';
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

function seenKey(feed: RtFeedType, feedTs: number): string {
  return `seen:${feed}:${feedTs}`;
}

function rawKey(feed: RtFeedType, feedTs: number): string {
  return `raw:${feed}:${feedTs}`;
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
    const keyParam = env.API_KEY_PARAM || 'key';
    const url = `${FEED_URLS[feed]}?${keyParam}=${encodeURIComponent(env.BKK_API_KEY)}`;

    let status: number | null = null;
    let payload: Uint8Array | null = null;
    let error: string | null = null;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const response = await fetch(url, {
          headers: { Accept: '*/*' },
          signal: controller.signal,
        });
        status = response.status;
        if (response.status === 200) {
          payload = new Uint8Array(await response.arrayBuffer());
        } else {
          error = `HTTP ${response.status}`;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      // Hálózati/SSL hiba – URL és kulcs nélkül!
      error = `Hálózati hiba: ${e instanceof Error ? e.name : 'ismeretlen'}`;
    }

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

    // Fetch-szintű dedup: ismert feed_timestamp újbóli letöltése
    const alreadySeen = await env.SEEN.get(seenKey(feed, feedTs));
    if (alreadySeen !== null) {
      return { entry: entry('DUPLICATE', {
        status_code: status,
        feed_timestamp: feedTs,
        payload_bytes: payload.length,
      }) };
    }

    // Nyers réteg KV-be (3 óra) + dedup-kulcs (48 óra), egymás után –
    // ha a második hibázik, a watchdog a következő percben újra behúzza.
    await env.RT_RAW.put(rawKey(feed, feedTs), payload, {
      expirationTtl: RAW_TTL_SEC,
    });
    await env.SEEN.put(seenKey(feed, feedTs), '1', { expirationTtl: SEEN_TTL_SEC });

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
