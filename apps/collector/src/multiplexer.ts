/**
 * Ütemező-multiplexer.
 *
 * Free tieren account-onként max 5 cron trigger áll rendelkezésre, ezért
 * EGY perc-tick fut és belül dönti el, mely feladatok esedékesek
 * (minuteIndex % everyMin == offset). Így az összes logikai ütemezésünk
 * 1 triggerből fut a végtelenségig.
 *
 * Feladatok:
 *   collect  (perc)      – fetch 3 feed + parse + perc-doboz D1-be
 *   rollups  (óra :05)   – az előző óra line_hour levezetése a percdobozokból
 *   digest   (nap 00:30) – line_day levezetés + retenciós takarítás
 *                          [fázis 5: ntfy push]
 */

import { MinuteAccumulator } from './aggregate';
import { FEED_URLS, RT_FEEDS, type RtFeedType } from './feeds';
import type { Env } from './env';
import { fetchRtFeed, type FetchLogEntry } from './fetcher';
import { decodeFeed } from './gtfsrt';
import { completePending, callbacksFor, DECODE_GUARD_MS, savePending } from './parseChain';
import { budapestMidnightUtc, resolveHourWeighted, StaticLookup, type PendEntry } from './resolver';

interface TaskContext {
  env: Env;
  minuteIndex: number; // epoch-perc sorszáma
  minuteKey: string; // 'YYYY-MM-DD HH:MM' (UTC)
  day: string; // 'YYYY-MM-DD' (UTC)
}

interface Task {
  name: string;
  everyMin: number;
  offset: number;
  run: (ctx: TaskContext) => Promise<void>;
}

/** 'YYYY-MM-DD HH:MM' (UTC) – a heartbeat és a napló közös perc-kulcsa. */
export function minuteKeyOf(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}-${p(date.getUTCMonth() + 1)}-${p(date.getUTCDate())} ` +
    `${p(date.getUTCHours())}:${p(date.getUTCMinutes())}`
  );
}

export function dayOf(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${p(date.getUTCMonth() + 1)}-${p(date.getUTCDate())}`;
}

/** Egyszerű string-hash (djb2) – a riasztás-deduphoz. */
function djb2(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}

async function getConfig(env: Env, key: string, fallback: string): Promise<string> {
  try {
    const row = await env.DB.prepare(`SELECT value FROM config WHERE key = ?`).bind(key).first<{ value: string }>();
    return row?.value ?? fallback;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Percenkénti gyűjtés + parse
// ---------------------------------------------------------------------------

async function taskCollect(ctx: TaskContext): Promise<void> {
  const { env, minuteKey, day, minuteIndex } = ctx;
  const collectStartedAt = Date.now();

  // 1) Guard miatt megszakadt parse befejezése (ritka útvonal)
  const completed = await completePending(env, minuteKeyOf(new Date(minuteIndex * 60_000 - 60_000)));
  if (completed) console.log(`[kfg] ${minuteKey} – függő parse befejezve`);

  // 2) Fetch (párhuzamos) + parse a NEW payloadokból azonnal, memóriában
  const results = await Promise.all(RT_FEEDS.map((feed) => fetchRtFeed(env, feed)));
  const logs: FetchLogEntry[] = results.map((r) => r.entry);

  const acc = new MinuteAccumulator();
  const latestVehicles: Array<{ route: string; lat: number; lon: number; vid: string }> = [];
  let pend: { feed: RtFeedType; feedTs: number; pos: number } | null = null;

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.entry.result === 'NEW' && r.payload) {
      const startedAt = Date.now();
      let onVp: ((p: { route: string; lat: number; lon: number; vid: string }) => void) | undefined;
      if (RT_FEEDS[i] === 'VEHICLE_POSITIONS') {
        onVp = (p) => latestVehicles.push(p);
      }
      const res = decodeWithCallbacks(r.payload, RT_FEEDS[i], acc, onVp, startedAt);
      if (!res.done) {
        pend = { feed: RT_FEEDS[i], feedTs: r.entry.feed_timestamp!, pos: res.pos };
        console.warn(`[kfg] ${minuteKey} ${RT_FEEDS[i]}: guard-ütés pos=${res.pos} – pend`);
      }
    }
  }

  // 3) Perces digesztek az órai levezetéshez (a rollups sosem parse-ol
  //    percdobozokat – a 10 ms-es CPU-limit miatt a ~2 MB órás JSON nem fér be)
  const hourOf = minuteKey.slice(0, 13); // 'YYYY-MM-DD HH'
  const percSzam = minuteKey.slice(14);
  await env.META.put(`linacc:${hourOf}:${percSzam}`, JSON.stringify({ lines: acc.linesCompact() }), {
    expirationTtl: 48 * 60 * 60,
  });
  const stopTop = acc.topStopsJson();
  if (Object.keys(stopTop).length > 0) {
    await env.META.put(`stopacc:${hourOf}:${percSzam}`, JSON.stringify(stopTop), {
      expirationTtl: 48 * 60 * 60,
    });
  }

  // 3.5) Perces statikus feloldás: a pending még memóriában van, a keresés
  // perces (trip,seq) cache-sel ~1–2 ms. Csak ha maradt CPU-keret (guard).
  try {
    const lista = acc.pendingList();
    if (lista.length > 0 && Date.now() - collectStartedAt < 8000) {
      const byDate = new Map<string, typeof lista>();
      for (const p of lista) {
        const arr = byDate.get(p.d ?? '') ?? [];
        if (p.d) {
          arr.push(p);
          byDate.set(p.d, arr);
        }
      }
      const resolved: Record<string, { n: number; sum: number; max: number; late: number }> = {};
      let failedW = 0;
      for (const [svcDate, entries] of byDate) {
        if (Date.now() - collectStartedAt > 8000) break;
        const artifact = await env.META.get(`stop_times_${svcDate}.bin`, 'arrayBuffer');
        if (!artifact) continue;
        const lookup = StaticLookup.parse(artifact);
        const r = resolveHourWeighted(lookup, entries, budapestMidnightUtc(svcDate));
        failedW += r.failedW;
        for (const [route, agg] of Object.entries(r.byRoute)) {
          let cur = resolved[route];
          if (!cur) cur = resolved[route] = { n: 0, sum: 0, max: -Infinity, late: 0 };
          cur.n += agg.n;
          cur.sum += agg.sum;
          if (agg.max > cur.max) cur.max = agg.max;
          cur.late += agg.late;
        }
      }
      const osszN = Object.values(resolved).reduce((s2, a) => s2 + a.n, 0);
      if (osszN > 0) {
        await env.META.put(`resacc:${hourOf}:${percSzam}`, JSON.stringify({ routes: resolved, failed: failedW }), {
          expirationTtl: 48 * 60 * 60,
        });
      }
    }
  } catch (e) {
    console.error(`[kfg] perces feloldás hiba (${minuteKey}):`, e);
  }
  if (latestVehicles.length > 0) {
    await env.META.put('latest:vp', JSON.stringify({ minute: minuteKey, vehicles: latestVehicles }), {
      expirationTtl: 15 * 60,
    });
  }

  // 4) D1 batch: fetch_log ×3 + heartbeat + minute_compact
  const statements: D1PreparedStatement[] = logs.map((r) =>
    env.DB.prepare(
      `INSERT INTO fetch_log (feed_type, status_code, feed_timestamp, payload_bytes, result, error)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(r.feed_type, r.status_code, r.feed_timestamp, r.payload_bytes, r.result, r.error),
  );

  statements.push(
    env.DB.prepare(
      `INSERT INTO heartbeat (minute_key, beat_ms, tasks, ok)
       VALUES (?, ?, ?, ?)`,
    ).bind(
      minuteKey,
      Date.now(),
      JSON.stringify({ collect: true, feeds: logs.map((r) => r.result), tu: acc.tripUpdateCount, vp: acc.vehicleCount, lines: acc.lineCount }),
      logs.every((r) => r.result !== 'ERROR') ? 1 : 0,
    ),
  );

  const tuFeed = results.find((r) => r.entry.feed_type === 'TRIP_UPDATES');
  statements.push(
    env.DB.prepare(
      `INSERT INTO minute_compact (minute_key, feed_ts, tu, vp, lines_json, pending_json, alerts_n)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(minute_key) DO UPDATE SET
         feed_ts = excluded.feed_ts,
         tu = minute_compact.tu + excluded.tu,
         vp = minute_compact.vp + excluded.vp,
         lines_json = excluded.lines_json,
         -- a sor percenként egyszer íródik; konfliktus csak pótláskor lehet,
         -- ott az újabb (nem üres) pend lista a mérvadó
         pending_json = CASE
           WHEN excluded.pending_json <> '[]' THEN excluded.pending_json
           ELSE minute_compact.pending_json
         END,
         alerts_n = minute_compact.alerts_n + excluded.alerts_n,
         updated_at = excluded.updated_at`,
    ).bind(
      minuteKey,
      tuFeed?.entry.feed_timestamp ?? null,
      acc.tripUpdateCount,
      acc.vehicleCount,
      acc.snapshotJson(),
      acc.pendingJson(),
      acc.alertCount,
    ),
  );

  try {
    await env.DB.batch(statements);
  } catch (e) {
    // A napló elveszhet, de a nyers KV-ban az adat megvan – a watchdog pótolja.
    console.error(`[kfg] D1 batch hiba (${minuteKey}):`, e);
  }

  // 5) Pend mentés (guard-ütés esetén)
  if (pend) await savePending(env, minuteKey, pend);

  // 6) Riasztások naplózása (dedup nap + hash szerint – csak az újak íródnak)
  if (acc.alertCount > 0) {
    try {
      let uj = 0;
      for (const a of acc.alertRecords) {
        const hash = String(djb2(`${a.header}|${a.routes.join(',')}`));
        const eredmeny = await env.DB.prepare(
          `INSERT OR IGNORE INTO alert_log (day, routes, header, hash) VALUES (?, ?, ?, ?)`,
        ).bind(day, JSON.stringify(a.routes.slice(0, 20)), a.header.slice(0, 200), hash).run();
        if (eredmeny.meta.changes > 0) uj++;
      }
      if (uj > 0) console.log(`[kfg] ${minuteKey} – ${uj} új riasztás naplózva`);
    } catch (e) {
      console.error(`[kfg] alert_log írás hiba (${minuteKey}):`, e);
    }
  }

  // 7) Denormalizált napi üzemidő-számláló (az /api/overview KV-ből olvassa –
  //    így a 1440 soros heartbeat-összegzés nem kell minden API-híváskor)
  try {
    const key = `uptime:${day}`;
    const raw = (await env.META.get(key)) ?? '{"n":0,"ok":0}';
    const u = JSON.parse(raw) as { n: number; ok: number };
    u.n += 1;
    if (logs.every((r) => r.result !== 'ERROR')) u.ok += 1;
    await env.META.put(key, JSON.stringify(u), { expirationTtl: 40 * 24 * 3600 });
  } catch {
    // a számláló hibája nem viheti el a gyűjtést
  }
}

// A decode wrapper: a parseChain.callbacksFor + guard konfig egy helyen
function decodeWithCallbacks(
  payload: Uint8Array,
  feed: RtFeedType,
  acc: MinuteAccumulator,
  onVp: ((p: { route: string; lat: number; lon: number; vid: string }) => void) | undefined,
  startedAt: number,
): { done: boolean; pos: number } {
  const res = decodeFeed(payload, callbacksFor(feed, acc, onVp), {
    guardMs: DECODE_GUARD_MS,
    startedAt,
  });
  return { done: res.done, pos: res.pos };
}

// ---------------------------------------------------------------------------
// Órai levezetés: az előző óra 60 percdoboza → line_hour
// ---------------------------------------------------------------------------

interface Agg { n: number; sumAvg: number; meds: number[]; p90: number; max: number; late: number; veh: number; res: number }

/**
 * Az előző óra levezetése: perces digesztek (linacc/resacc/stopacc) →
 * line_hour + network_hour. A percdobozokat SZANDÉKOSAN nem olvassa – a
 * ~2 MB órás JSON a 10 ms-es free-tier CPU-limitbe nem fér bele; a perces
 * adatot a collect már feldolgozva, kis KV-rekordokban tárolja.
 */
async function taskRollups(ctx: TaskContext): Promise<void> {
  const prevHourDate = new Date((ctx.minuteIndex - 5) * 60_000);
  prevHourDate.setUTCMinutes(0, 0, 0);
  prevHourDate.setUTCHours(prevHourDate.getUTCHours() - 1);
  await runRollupsFor(ctx.env, dayOf(prevHourDate), prevHourDate.getUTCHours());
}

async function runRollupsFor(env: Env, day: string, hour: number): Promise<void> {
  const hh = String(hour).padStart(2, '0');
  const oraPrefix = `${day} ${hh}:`;

  const [linKeys, resKeys, stopKeys] = await Promise.all([
    env.META.list({ prefix: `linacc:${oraPrefix}` }),
    env.META.list({ prefix: `resacc:${oraPrefix}` }),
    env.META.list({ prefix: `stopacc:${oraPrefix}` }),
  ]);
  if (linKeys.keys.length === 0) {
    console.log(`[kfg] rollups: üres óra ${day} ${hour}ó (nincs linacc)`);
    return;
  }

  const byRoute = new Map<string, Agg>();
  // 1) Perces vonalaggregátumok olvasztása
  for (const key of linKeys.keys) {
    const raw = await env.META.get(key.name);
    if (!raw) continue;
    try {
      const { lines } = JSON.parse(raw) as {
        lines: Record<string, { n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number }>;
      };
      for (const [route, s] of Object.entries(lines)) {
        let a = byRoute.get(route);
        if (!a) {
          a = { n: 0, sumAvg: 0, meds: [], p90: 0, max: 0, late: 0, veh: 0, res: 0 };
          byRoute.set(route, a);
        }
        a.n += s.n;
        a.sumAvg += s.avg * s.n;
        a.meds.push(s.med);
        a.p90 = Math.max(a.p90, s.p90);
        a.max = Math.max(a.max, s.max);
        a.late += s.late;
        a.veh += s.veh;
      }
    } catch {
      // sérült linacc – átugorjuk
    }
  }

  // 2) Perces statikus feloldás olvasztása (route-aggregátumok, súlyozva)
  let resFailed = 0;
  let resTotal = 0;
  for (const key of resKeys.keys) {
    const raw = await env.META.get(key.name);
    if (!raw) continue;
    try {
      const { routes, failed } = JSON.parse(raw) as {
        routes: Record<string, { n: number; sum: number; max: number; late: number }>;
        failed: number;
      };
      resFailed += failed ?? 0;
      for (const [route, agg] of Object.entries(routes)) {
        resTotal += agg.n;
        let a = byRoute.get(route);
        if (!a) {
          a = { n: 0, sumAvg: 0, meds: [], p90: 0, max: 0, late: 0, veh: 0, res: 0 };
          byRoute.set(route, a);
        }
        a.n += agg.n;
        a.sumAvg += agg.sum;
        a.max = Math.max(a.max, agg.max);
        a.late += agg.late;
        a.res += agg.n;
      }
    } catch {
      // sérült resacc – átugorjuk
    }
  }
  if (resTotal > 0) {
    console.log(`[kfg] resolver: ${day} ${hh}ó – ${resTotal} megfigyelés feloldva (failed: ${resFailed})`);
    await env.META.put(
      `resolve:${day} ${hh}`,
      JSON.stringify({ total: resTotal + resFailed, resolved: resTotal, failed: resFailed }),
      { expirationTtl: 40 * 24 * 3600 },
    );
  }

  // 3) Megálló-toplista olvasztása
  const stopsByRoute = new Map<string, Map<string, { sum: number; n: number }>>();
  for (const key of stopKeys.keys) {
    const raw = await env.META.get(key.name);
    if (!raw) continue;
    try {
      const perMinute = JSON.parse(raw) as Record<string, Array<{ stop: string; sum: number; n: number }>>;
      for (const [route, arr] of Object.entries(perMinute)) {
        let byStop = stopsByRoute.get(route);
        if (!byStop) {
          byStop = new Map();
          stopsByRoute.set(route, byStop);
        }
        for (const s of arr) {
          const cur = byStop.get(s.stop) ?? { sum: 0, n: 0 };
          cur.sum += s.sum;
          cur.n += s.n;
          byStop.set(s.stop, cur);
        }
      }
    } catch {
      // sérült perces kulcs – átugorjuk
    }
  }

  // 4) Batch írás: vonalanként 1 upsert, 50-es sub-batch-ekben
  const stmts: D1PreparedStatement[] = [];
  const haloMeds: number[] = [];
  for (const [route, a] of byRoute) {
    a.meds.sort((x, y) => x - y);
    haloMeds.push(a.meds[Math.floor(a.meds.length / 2)] ?? 0);
    const stops = stopsByRoute.get(route);
    const stopsJson = stops
      ? JSON.stringify(
          [...stops.entries()]
            .map(([stop, s]) => ({ stop, sum: s.sum, n: s.n }))
            .sort((x, y) => y.sum - x.sum)
            .slice(0, 30),
        )
      : null;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO line_hour (day, hour, route_id, n, avg, med, p90, max, late, veh, stops_json, res_n)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, hour, route_id) DO UPDATE SET
           n = excluded.n, avg = excluded.avg, med = excluded.med, p90 = excluded.p90,
           max = excluded.max, late = excluded.late, veh = excluded.veh,
           stops_json = excluded.stops_json, res_n = excluded.res_n, updated_at = excluded.updated_at`,
      ).bind(
        day, hour, route, a.n,
        a.n > 0 ? Math.round(a.sumAvg / a.n) : 0,
        a.meds[Math.floor(a.meds.length / 2)] ?? 0,
        a.p90, a.max, a.late, a.veh,
        stopsJson,
        a.res,
      ),
    );
  }
  for (let i = 0; i < stmts.length; i += 50) {
    await env.DB.batch(stmts.slice(i, i + 50));
  }

  // 5) Hálózati trend-doboz: 1 sor/óra
  try {
    haloMeds.sort((x, y) => x - y);
    const haloMed = haloMeds.length > 0 ? haloMeds[Math.floor(haloMeds.length / 2)] : null;
    const haloLate = [...byRoute.values()].reduce((s, a) => s + a.late, 0);
    const haloN = [...byRoute.values()].reduce((s, a) => s + a.n, 0);
    const haloVeh = [...byRoute.values()].reduce((s, a) => s + a.veh, 0);
    await env.DB.prepare(
      `INSERT INTO network_hour (day, hour, med, late, n, veh) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, hour) DO UPDATE SET
         med = excluded.med, late = excluded.late, n = excluded.n, veh = excluded.veh,
         updated_at = excluded.updated_at`,
    ).bind(day, hour, haloMed, haloLate, haloN, haloVeh).run();
  } catch (e) {
    console.error(`[kfg] network_hour írás hiba (${day} ${hour}ó):`, e);
  }

  // 6) A feldolgozott perces kulcsok törlése
  for (const k of [...linKeys.keys, ...resKeys.keys, ...stopKeys.keys]) {
    await env.META.delete(k.name);
  }
  console.log(`[kfg] rollups kész: ${day} ${hour}ó – ${byRoute.size} vonal, ${linKeys.keys.length} perc`);
}

// ---------------------------------------------------------------------------
// API-egészség probe (15 perc) – a v2 kfg_api_status portja
// ---------------------------------------------------------------------------

async function taskProbe(ctx: TaskContext): Promise<void> {
  const { env } = ctx;
  const checks: Array<{ service: string; run: () => Promise<string | null> }> = [
    {
      service: 'BKK',
      run: async () => {
        const r = await fetch(`${FEED_URLS.TRIP_UPDATES}?key=${encodeURIComponent(env.BKK_API_KEY)}`, {
          method: 'HEAD',
          signal: AbortSignal.timeout(10_000),
        });
        return r.status < 500 ? null : `HTTP ${r.status}`;
      },
    },
    {
      service: 'GROQ',
      run: async () => {
        if (!env.GROQ_API_KEY) return 'nincs kulcs';
        const r = await fetch('https://api.groq.com/openai/v1/models', {
          headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
          signal: AbortSignal.timeout(10_000),
        });
        return r.status === 200 ? null : `HTTP ${r.status}`;
      },
    },
    {
      service: 'NTFY',
      run: async () => {
        const base = (await getConfig(env, 'NTFY_BASE_URL', 'https://ntfy.sh')).replace(/\/$/, '');
        const r = await fetch(base, { signal: AbortSignal.timeout(10_000) });
        return r.status < 500 ? null : `HTTP ${r.status}`;
      },
    },
    {
      service: 'OPENMETEO',
      run: async () => {
        const r = await fetch(
          'https://api.open-meteo.com/v1/forecast?latitude=47.4979&longitude=19.0402&current=temperature_2m',
          { signal: AbortSignal.timeout(10_000) },
        );
        return r.status === 200 ? null : `HTTP ${r.status}`;
      },
    },
  ];

  const stmts: D1PreparedStatement[] = [];
  for (const c of checks) {
    const t0 = Date.now();
    let ok = 0;
    let error: string | null = null;
    try {
      error = await c.run();
      ok = error === null ? 1 : 0;
    } catch (e) {
      error = e instanceof Error ? e.name : 'hiba';
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO api_status (service, ok, latency_ms, error) VALUES (?, ?, ?, ?)`,
      ).bind(c.service, ok, Math.round(Date.now() - t0), error),
    );
  }
  await env.DB.batch(stmts);
}

// ---------------------------------------------------------------------------
// Napi levezetés + digest + retenció
// ---------------------------------------------------------------------------

async function taskDigest(ctx: TaskContext): Promise<void> {
  const { env } = ctx;
  const tegnap = new Date(ctx.minuteIndex * 60_000);
  tegnap.setUTCMinutes(0, 0, 0);
  tegnap.setUTCHours(0);
  tegnap.setUTCDate(tegnap.getUTCDate() - 1);
  const day = dayOf(tegnap);

  // 1) line_day levezetés az órai sorokból
  const hours = await env.DB.prepare(
    `SELECT route_id, n, avg, med, p90, max, late, veh, stops_json, res_n
     FROM line_hour WHERE day = ?`,
  ).bind(day).all<{ route_id: string; n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number; stops_json: string | null; res_n: number }>();

  if (hours.results && hours.results.length > 0) {
    interface Agg { n: number; sumAvg: number; meds: number[]; p90: number; max: number; late: number; veh: number; res: number; stops: Map<string, { sum: number; n: number }> }
    const byRoute = new Map<string, Agg>();
    for (const h of hours.results) {
      let a = byRoute.get(h.route_id);
      if (!a) {
        a = { n: 0, sumAvg: 0, meds: [], p90: 0, max: 0, late: 0, veh: 0, res: 0, stops: new Map() };
        byRoute.set(h.route_id, a);
      }
      a.n += h.n;
      a.sumAvg += h.avg * h.n;
      a.meds.push(h.med);
      a.p90 = Math.max(a.p90, h.p90);
      a.max = Math.max(a.max, h.max);
      a.late += h.late;
      a.veh += h.veh;
      a.res += h.res_n;
      if (h.stops_json) {
        try {
          for (const s of JSON.parse(h.stops_json) as Array<{ stop: string; sum: number; n: number }>) {
            const cur = a.stops.get(s.stop) ?? { sum: 0, n: 0 };
            cur.sum += s.sum;
            cur.n += s.n;
            a.stops.set(s.stop, cur);
          }
        } catch {
          // sérült stops_json – átugorjuk
        }
      }
    }

    const stmts: D1PreparedStatement[] = [];
    for (const [route, a] of byRoute) {
      a.meds.sort((x, y) => x - y);
      const stopsJson = JSON.stringify(
        [...a.stops.entries()]
          .map(([stop, s]) => ({ stop, sum: s.sum, n: s.n }))
          .sort((x, y) => y.sum - x.sum)
          .slice(0, 30),
      );
      stmts.push(
        env.DB.prepare(
          `INSERT INTO line_day (day, route_id, n, avg, med, p90, max, late, veh, stops_json, res_n)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(day, route_id) DO UPDATE SET
             n = excluded.n, avg = excluded.avg, med = excluded.med, p90 = excluded.p90,
             max = excluded.max, late = excluded.late, veh = excluded.veh,
             stops_json = excluded.stops_json, res_n = excluded.res_n, updated_at = excluded.updated_at`,
        ).bind(
          day, route, a.n,
          a.n > 0 ? Math.round(a.sumAvg / a.n) : 0,
          a.meds[Math.floor(a.meds.length / 2)] ?? 0,
          a.p90, a.max, a.late, a.veh, stopsJson, a.res,
        ),
      );
    }
    await env.DB.batch(stmts);
    console.log(`[kfg] digest: ${day} – ${byRoute.size} vonal a line_day-be`);
  }

  // 2) Napi digest: top késett vonalak + riasztások + üzemidő → daily_digest + ntfy
  try {
    const top = await env.DB.prepare(
      `SELECT route_id, med, n, late FROM line_day WHERE day = ? AND n >= 5
       ORDER BY med DESC LIMIT 5`,
    ).bind(day).all<{ route_id: string; med: number; n: number; late: number }>();

    const riasztasok = await env.DB.prepare(
      `SELECT count(*) AS n FROM alert_log WHERE day = ?`,
    ).bind(day).first<{ n: number }>();

    const uptimeRaw = await env.META.get(`uptime:${day}`);
    let uptime: number | null = null;
    if (uptimeRaw) {
      try {
        const u = JSON.parse(uptimeRaw) as { n: number; ok: number };
        uptime = u.n > 0 ? Math.round((u.ok / u.n) * 100) : null;
      } catch { /* üres */ }
    }

    const payload = {
      nap: day,
      halozati_top: top.results ?? [],
      riasztasok: riasztasok?.n ?? 0,
      uzemido: uptime,
    };

    let sent = 0;
    let sendError: string | null = null;
    try {
      const base = (await getConfig(env, 'NTFY_BASE_URL', 'https://ntfy.sh')).replace(/\/$/, '');
      const topic = await getConfig(env, 'NTFY_TOPIC', 'kesesfigyelo');
      const sorok = (top.results ?? []).map((t) => `  ${t.route_id}: ${Math.round(t.med / 60)} perc (n=${t.n})`);
      const body = [
        `Hálózat top késés (medián):`,
        ...(sorok.length > 0 ? sorok : ['  (nincs elég adat)']),
        `Riasztások: ${payload.riasztasok} db · Üzemidő: ${uptime ?? '?'}%`,
      ].join('\n');
      const r = await fetch(`${base}/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers: { Title: `🚍 Késésfigyelő – ${day}`, Priority: 'default' },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (r.status >= 200 && r.status < 300) sent = 1;
      else sendError = `HTTP ${r.status}`;
    } catch (e) {
      sendError = e instanceof Error ? e.name : 'hiba';
    }

    await env.DB.prepare(
      `INSERT INTO daily_digest (day, payload, sent, error) VALUES (?, ?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET payload = excluded.payload, sent = excluded.sent,
         error = excluded.error, created_at = excluded.created_at`,
    ).bind(day, JSON.stringify(payload), sent, sendError).run();
    console.log(`[kfg] digest: ${day} – ntfy ${sent === 1 ? 'elküldve' : `sikertelen (${sendError ?? 'ismeretlen'})`}`);
  } catch (e) {
    console.error('[kfg] digest összeállítási hiba:', e);
  }

  // 3) Retenciós takarítás (perc 3 nap, órai 30 nap, naplók 7–30–90 nap)
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM minute_compact WHERE minute_key < strftime('%Y-%m-%d %H:%M', 'now', '-3 days')`),
    env.DB.prepare(`DELETE FROM line_hour WHERE day < strftime('%Y-%m-%d', 'now', '-30 days')`),
    env.DB.prepare(`DELETE FROM fetch_log WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')`),
    env.DB.prepare(`DELETE FROM heartbeat WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')`),
    env.DB.prepare(`DELETE FROM alert_log WHERE day < strftime('%Y-%m-%d', 'now', '-7 days')`),
    env.DB.prepare(`DELETE FROM api_status WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')`),
  ]);
  console.log(`[kfg] digest: retenciós takarítás kész (${day})`);
}

// ---------------------------------------------------------------------------
// Feladat-regiszter – minden ütemezés 1 cron triggerből
// ---------------------------------------------------------------------------

/**
 * A feladat-regiszter. Free tieren account-onként max 5 cron trigger áll
 * rendelkezésre, ezért EGY perc-tick fut és belül dönti el, mi esedékes.
 *
 *   collect  (perc)      – fetch 3 feed + parse + perc-doboz D1-be
 *   rollups  (óra :05)   – az előző óra line_hour/network_hour levezetése
 *   probe    (15p :07)   – API-egészség: BKK/Groq/ntfy/open-meteo → api_status
 *   digest   (nap 00:30) – line_day + napi összefoglaló + ntfy push + takarítás
 */
const TASKS: readonly Task[] = [
  { name: 'collect', everyMin: 1, offset: 0, run: taskCollect },
  { name: 'rollups', everyMin: 60, offset: 5, run: taskRollups },
  { name: 'probe', everyMin: 15, offset: 7, run: taskProbe },
  { name: 'digest', everyMin: 1440, offset: 30, run: taskDigest },
];

export async function runScheduled(env: Env): Promise<void> {
  const now = new Date();
  const minuteIndex = Math.floor(now.getTime() / 60_000);
  const ctx: TaskContext = { env, minuteIndex, minuteKey: minuteKeyOf(now), day: dayOf(now) };

  const due = TASKS.filter((t) => minuteIndex % t.everyMin === t.offset);
  for (const task of due) {
    try {
      await task.run(ctx);
    } catch (e) {
      // Egy hibás feladat nem viheti el a többit; a következő percben újra.
      console.error(`[kfg] "${task.name}" feladat hibázott:`, e);
    }
  }

  if (due.length === 0) {
    console.log(`[kfg] ${ctx.minuteKey} – nincs esedékes feladat`);
  }
}
