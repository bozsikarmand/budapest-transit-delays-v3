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
import { budapestMidnightUtc, resolveHour, StaticLookup, type PendEntry } from './resolver';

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

  // 3) Órai megálló-gyűjtő (perces kulcs, az órai feladat olvasztja)
  const hourOf = minuteKey.slice(0, 13); // 'YYYY-MM-DD HH'
  const stopTop = acc.topStopsJson();
  if (Object.keys(stopTop).length > 0) {
    await env.META.put(`stopacc:${hourOf}:${minuteKey.slice(14)}`, JSON.stringify(stopTop), {
      expirationTtl: 48 * 60 * 60,
    });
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

async function taskRollups(ctx: TaskContext): Promise<void> {
  const { env } = ctx;
  const prevHourDate = new Date((ctx.minuteIndex - 5) * 60_000);
  prevHourDate.setUTCMinutes(0, 0, 0);
  prevHourDate.setUTCHours(prevHourDate.getUTCHours() - 1);
  const day = dayOf(prevHourDate);
  const hour = prevHourDate.getUTCHours();
  const fromKey = `${day} ${String(hour).padStart(2, '0')}:00`;
  const toKey = `${day} ${String(hour).padStart(2, '0')}:59`;

  const rows = await env.DB.prepare(
    `SELECT minute_key, lines_json, pending_json FROM minute_compact
     WHERE minute_key BETWEEN ? AND ? ORDER BY minute_key`,
  ).bind(fromKey, toKey).all<{ minute_key: string; lines_json: string; pending_json: string | null }>();

  if (!rows.results || rows.results.length === 0) {
    console.log(`[kfg] rollups: üres óra ${day} ${hour}ó`);
    return;
  }

  // Vonalanként összeolvasztás (a perces mediánokból órai közelítés)
  interface Agg { n: number; sumAvg: number; meds: number[]; p90: number; max: number; late: number; veh: number; res: number }
  const byRoute = new Map<string, Agg>();
  const pends: PendEntry[] = [];
  for (const row of rows.results) {
    let parsed: { lines: Record<string, { n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number }> };
    try {
      parsed = JSON.parse(row.lines_json);
    } catch {
      continue;
    }
    if (row.pending_json) {
      try {
        pends.push(...(JSON.parse(row.pending_json) as PendEntry[]));
      } catch {
        // sérült pending – átugorjuk
      }
    }
    for (const [route, s] of Object.entries(parsed.lines)) {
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
  }

  // Statikus feloldás: a pending járatok késése a napi artifactből (META KV).
  // Ha ez kihagy (artifact hiány / hiba), az óra az extension-lefedettséggel
  // marad – a resolve:* META-kulcsokból az adatminőség oldal mutatja.
  try {
    const byDate = new Map<string, PendEntry[]>();
    for (const p of pends) {
      const arr = byDate.get(p.d) ?? [];
      arr.push(p);
      byDate.set(p.d, arr);
    }
    for (const [svcDate, list] of byDate) {
      const artifact = await env.META.get(`stop_times_${svcDate}.bin`, 'arrayBuffer');
      if (!artifact) {
        console.warn(`[kfg] resolver: nincs artifact a ${svcDate}-hez (META KV)`);
        continue;
      }
      const t0 = Date.now();
      const lookup = StaticLookup.parse(artifact);
      const { delays, failed } = resolveHour(lookup, list, budapestMidnightUtc);
      for (const d of delays) {
        let a = byRoute.get(d.route);
        if (!a) {
          a = { n: 0, sumAvg: 0, meds: [], p90: 0, max: 0, late: 0, veh: 0, res: 0 };
          byRoute.set(d.route, a);
        }
        a.n += 1;
        a.sumAvg += d.delay;
        a.meds.push(d.delay);
        a.max = Math.max(a.max, d.delay);
        if (d.delay >= 300) a.late += 1;
        a.res += 1;
      }
      console.log(`[kfg] resolver: ${svcDate} – ${list.length - failed}/${list.length} feloldva, parse ${Date.now() - t0} ms`);
      await env.META.put(
        `resolve:${day} ${String(hour).padStart(2, '0')}`,
        JSON.stringify({ total: list.length, resolved: list.length - failed, failed }),
        { expirationTtl: 40 * 24 * 3600 },
      );
    }
  } catch (e) {
    console.error(`[kfg] resolver hiba (${day} ${hour}ó) – extension-only óra:`, e);
  }

  // Megálló-toplista: az óra 60 perces kulcsának olvasztása
  // Megálló-toplista: az óra 60 perces kulcsának olvasztása
  const stopPrefix = `stopacc:${day} ${String(hour).padStart(2, '0')}:`;
  const stopKeys = await env.META.list({ prefix: stopPrefix });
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

  // Batch írás: vonalanként 1 upsert (≤ ~350 sor/óra).
  // EZ A LEGFONTOSABB LÉPÉS – előre kerül: ha a CPU-guard miatt később
  // elszáll az invocation, az órai sorok már bent vannak.
  const stmts: D1PreparedStatement[] = [];
  for (const [route, a] of byRoute) {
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
  await env.DB.batch(stmts);

  // Hálózati trend-doboz: 1 sor/óra (a frontend így 24 sort olvas 5,6 ezer helyett)
  try {
    const haloMeds: number[] = [];
    for (const a of byRoute.values()) {
      a.meds.sort((x, y) => x - y);
      haloMeds.push(a.meds[Math.floor(a.meds.length / 2)] ?? 0);
    }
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

  // A feldolgozott perces stop-kulcsok törlése
  for (const key of stopKeys.keys) {
    await env.META.delete(key.name);
  }
  console.log(`[kfg] rollups kész: ${day} ${hour}ó – ${byRoute.size} vonal, ${rows.results.length} perc`);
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
