/**
 * Parse-lánc: a frissen letöltött (NEW) payloadok azonnali dekódolása
 * és a percdoboz építése.
 *
 * CPU-guard: decode-ms-enként wall-time ellenőrzés (a decode alatt nincs
 * I/O, így a wall ≈ CPU). Ha a guard kifut, a fennmaradó entitások
 * pozíciója META KV-be kerül (`pend:{minuteKey}`), és a következő
 * invocation FEJEZI BE a parse-t (a nyers payloadot a RT_RAW KV-ból
 * tölti vissza – 3 óráig elérhető).
 *
 * A folytatásnál a már kész perc-sorral ÖSSZEVONJUK az eredményt
 * (statisztikai közelítés – a guard-ütés ritka, lásd mérés a README-ben).
 */

import { MinuteAccumulator } from './aggregate';
import type { Env } from './env';
import { decodeFeed, type FeedCallbacks } from './gtfsrt';
import type { RtFeedType } from './feeds';

/** Decode-guard: ennyi ms-nél hosszabb wall-time esetén szeletelünk. */
export const DECODE_GUARD_MS = 6;

interface Pend {
  feed: RtFeedType;
  feedTs: number;
  pos: number;
}

const pendKey = (minuteKey: string): string => `pend:${minuteKey}`;
const rawKvKey = (feed: RtFeedType, feedTs: number): string => `raw:${feed}:${feedTs}`;

function callbacksFor(feed: RtFeedType, acc: MinuteAccumulator, onVp?: (p: { route: string; lat: number; lon: number; vid: string }) => void): FeedCallbacks {
  if (feed === 'TRIP_UPDATES') {
    return { onTripUpdate: (rec) => acc.addTripUpdate(rec) };
  }
  if (feed === 'VEHICLE_POSITIONS') {
    return {
      onVehiclePosition: (rec) => {
        acc.addVehiclePosition(rec);
        if (onVp && rec.lat !== 0 && rec.lon !== 0) {
          onVp({ route: rec.routeId, lat: +rec.lat.toFixed(5), lon: +rec.lon.toFixed(5), vid: rec.vehicleId });
        }
      },
    };
  }
  return { onAlert: (rec) => acc.addAlert(rec) };
}

export interface ParseOutcome {
  acc: MinuteAccumulator;
  /** Járműpozíciók a térképhez (legfrissebb percből). */
  latestVehicles: Array<{ route: string; lat: number; lon: number; vid: string }>;
  /** Befejezetlen parse (guard-ütés) – a hívó mentse META-ba. */
  pend: Pend | null;
}

/**
 * Egy feedpayload dekódolása az accumulatorba.
 * startPos > 0 esetén folytatás (pend-útvonal).
 */
export function parsePayload(
  payload: Uint8Array,
  feed: RtFeedType,
  acc: MinuteAccumulator,
  startPos = 0,
): { done: boolean; pos: number } {
  const startedAt = Date.now();
  const res = decodeFeed(payload, callbacksFor(feed, acc), {
    startPos,
    guardMs: DECODE_GUARD_MS,
    startedAt,
  });
  return { done: res.done, pos: res.pos };
}

/**
 * Függő (guard miatt megszakadt) parse befejezése.
 * A nyers payloadot a RT_RAW KV-ból tölti vissza; ha már nincs meg
 * (TTL lejárt), elengedi. A kész perc-sort az órai anyaggal összevonja.
 */
export async function completePending(env: Env, minuteKey: string): Promise<boolean> {
  const raw = await env.META.get(pendKey(minuteKey));
  if (!raw) return false;
  await env.META.delete(pendKey(minuteKey));

  let pend: Pend;
  try {
    pend = JSON.parse(raw) as Pend;
  } catch {
    return false;
  }

  const payload = await env.RT_RAW.get(rawKvKey(pend.feed, pend.feedTs), 'arrayBuffer');
  if (!payload) {
    console.warn(`[kfg] pend: nyers payload hiányzik (${pend.feed}@${pend.feedTs}) – elengedve`);
    return false;
  }

  const acc = new MinuteAccumulator();
  const outcome = parsePayload(new Uint8Array(payload), pend.feed, acc, pend.pos);
  if (!outcome.done) {
    // Még mindig nem fért bele – újrarendezzük a maradékot.
    await env.META.put(pendKey(minuteKey), JSON.stringify({ ...pend, pos: outcome.pos } as Pend));
    return true;
  }

  // Összevonás a már eltált perc-sorral (közelítő statisztika).
  const row = await env.DB.prepare(
    `SELECT lines_json, tu, vp FROM minute_compact WHERE minute_key = ?`,
  ).bind(minuteKey).first<{ lines_json: string; tu: number; vp: number }>();

  if (row) {
    const old = JSON.parse(row.lines_json) as { lines: Record<string, { n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number }> };
    const add = JSON.parse(acc.snapshotJson()) as { lines: Record<string, { n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number }> };
    for (const [route, s] of Object.entries(add.lines)) {
      const o = old.lines[route];
      if (!o) {
        old.lines[route] = s;
        continue;
      }
      const n = o.n + s.n;
      old.lines[route] = {
        n,
        avg: n > 0 ? Math.round((o.avg * o.n + s.avg * s.n) / n) : 0,
        med: Math.max(o.med, s.med),
        p90: Math.max(o.p90, s.p90),
        max: Math.max(o.max, s.max),
        late: o.late + s.late,
        veh: Math.max(o.veh, s.veh),
      };
    }
    await env.DB.prepare(
      `UPDATE minute_compact SET lines_json = ?, tu = tu + ?, vp = vp + ? WHERE minute_key = ?`,
    ).bind(JSON.stringify(old), acc.tripUpdateCount, acc.vehicleCount, minuteKey).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO minute_compact (minute_key, feed_ts, tu, vp, lines_json, alerts_n)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(minute_key) DO UPDATE SET
         lines_json = excluded.lines_json, tu = excluded.tu, vp = excluded.vp`,
    ).bind(minuteKey, pend.feedTs, acc.tripUpdateCount, acc.vehicleCount, acc.snapshotJson(), 0).run();
  }
  return true;
}

export function savePending(env: Env, minuteKey: string, pend: Pend): Promise<void> {
  return env.META.put(pendKey(minuteKey), JSON.stringify(pend), { expirationTtl: 6 * 60 * 60 });
}

export { callbacksFor };
