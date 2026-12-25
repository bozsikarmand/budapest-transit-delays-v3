/**
 * Ütemező-multiplexer.
 *
 * Free tieren account-onként max 5 cron trigger áll rendelkezésre, ezért
 * EGY perc-tick fut és belül dönti el, mely taskok esedékesek
 * (minuteIndex % everyMin == offset). Így az összes logikai ütemezésünk
 * 1 triggerből fut a végtelenségig.
 *
 * Taskok:
 *   collect  (perc)      – fetch 3 feed + parse + perc-doboz D1-be
 *   rollups  (óra :05)   – az előző óra line_hour levezetése a percdobozokból
 *   digest   (nap 00:30) – line_day levezetés + retenciós takarítás
 *                          [fázis 5: ntfy push]
 */

import { percentiles, MinuteAccumulator, mergeMinuteStops, stopRowsFromAcc, type StopHourAcc } from './aggregate';
import { FEED_URLS, RT_FEEDS, type RtFeedType } from './feeds';
import type { Env } from './env';
import { fetchRtFeed, type FetchLogEntry } from './fetcher';
import { decodeFeed } from './gtfsrt';
import { completePending, callbacksFor, savePending } from './parseChain';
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

// A decode wrapper: a parseChain.callbacksFor + guard konfig egy helyen
/**
 * A TRIP_UPDATES percenként ennyi bájtnyi entitást dekódolhat. Éles mérés
 * (2026-11-30): 2,8 MB-ig minden perc belefért a CPU-keretbe, 4 MB fölött
 * nem; 1,5 MB tartalékot hagy a statikus feloldásnak és a D1-írásnak.
 */
export const TU_BYTE_BUDGET = 1_000_000;

/** Mintavételi arány: 1 = teljes feed, k = percenként minden k-adik entitás. */
export function sampleModFor(feed: RtFeedType, payloadBytes: number): number {
  if (feed !== 'TRIP_UPDATES') return 1;
  return Math.max(1, Math.ceil(payloadBytes / TU_BYTE_BUDGET));
}

function decodeWithCallbacks(
  payload: Uint8Array,
  feed: RtFeedType,
  acc: MinuteAccumulator,
  onVp: ((p: { route: string; lat: number; lon: number; vid: string }) => void) | undefined,
  minuteIndex: number,
): { done: boolean; pos: number; mod: number; entities: number; decoded: number } {
  const mod = sampleModFor(feed, payload.length);
  const res = decodeFeed(payload, callbacksFor(feed, acc, onVp), {
    sample: { mod, phase: minuteIndex % mod },
  });
  return { done: res.done, pos: res.pos, mod, entities: res.entities, decoded: res.decoded };
}

async function taskCollect(ctx: TaskContext): Promise<void> {
  const { env, minuteKey, day, minuteIndex } = ctx;
  const collectStartedAt = Date.now();

  // 1) Guard miatt megszakadt parse befejezése (ritka útvonal)
  const completed = await completePending(env, minuteKeyOf(new Date(minuteIndex * 60_000 - 60_000)));
  if (completed) console.log(`[kfg] ${minuteKey} – függő parse befejezve`);

  // 1b) Heartbeat a nehéz munka ELŐTT (ok=0), a végén frissül: ha a futás
  //     CPU-korláton megszakad, a perc akkor is látszik (befejezetlenként).
  await env.DB.prepare(
    `INSERT INTO heartbeat (minute_key, beat_ms, tasks, ok) VALUES (?, ?, ?, 0)`,
  ).bind(minuteKey, Date.now(), JSON.stringify({ collect: 'started' })).run();

  // 2) Fetch (párhuzamos) + parse a NEW payloadokból azonnal, memóriában
  const results = await Promise.all(RT_FEEDS.map((feed) => fetchRtFeed(env, feed)));
  const logs: FetchLogEntry[] = results.map((r) => r.entry);

  const acc = new MinuteAccumulator();
  const latestVehicles: Array<{ route: string; lat: number; lon: number; vid: string }> = [];
  let pend: { feed: RtFeedType; feedTs: number; pos: number } | null = null;
  let tuSample = { mod: 1, entities: 0, decoded: 0 };

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.entry.result === 'NEW' && r.payload) {
      let onVp: ((p: { route: string; lat: number; lon: number; vid: string }) => void) | undefined;
      if (RT_FEEDS[i] === 'VEHICLE_POSITIONS') {
        onVp = (p) => latestVehicles.push(p);
      }
      const res = decodeWithCallbacks(r.payload, RT_FEEDS[i], acc, onVp, minuteIndex);
      if (RT_FEEDS[i] === 'TRIP_UPDATES') {
        tuSample = { mod: res.mod, entities: res.entities, decoded: res.decoded };
        if (res.mod > 1) console.log(`[kfg] ${minuteKey} TU mintavétel 1/${res.mod} (${res.decoded}/${res.entities} entitás)`);
      }
      if (!res.done) {
        pend = { feed: RT_FEEDS[i], feedTs: r.entry.feed_timestamp!, pos: res.pos };
        console.warn(`[kfg] ${minuteKey} ${RT_FEEDS[i]}: guard-ütés pos=${res.pos} – pend`);
      }
    }
  }

  // 3) Perces digesztek EGY D1 sorban (a KV 1000 írás/nap limitje miatt;
  //    a rollups json_each-es SQL-lekérdezésekkel olvasztja őket)
  const percSzam = minuteKey.slice(14);
  const lista = acc.pendingList();
  let resolvedJson: string | null = null;
  try {
    if (lista.length > 0 && Date.now() - collectStartedAt < 8000) {
      const byDate = new Map<string, typeof lista>();
      for (const p of lista) {
        const arr = byDate.get(p.d) ?? [];
        arr.push(p);
        byDate.set(p.d, arr);
      }
      const resolved: Record<string, { n: number; sum: number; max: number; late: number; d: number[] }> = {};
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
          if (!cur) cur = resolved[route] = { n: 0, sum: 0, max: -Infinity, late: 0, d: [] };
          cur.n += agg.n;
          cur.sum += agg.sum;
          if (agg.max > cur.max) cur.max = agg.max;
          cur.late += agg.late;
          cur.d.push(...agg.d);
        }
      }
      if (Object.values(resolved).some((a) => a.n > 0)) {
        resolvedJson = JSON.stringify({ routes: resolved, failed: failedW });
      }
    }
  } catch (e) {
    console.error(`[kfg] perces feloldás hiba (${minuteKey}):`, e);
  }
  const stopTop = acc.stopsJson();
  await env.DB.prepare(
    `INSERT INTO minute_digests (minute_key, lines_json, resolved_json, stops_json, vehicles_json)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(minute_key) DO UPDATE SET
       lines_json = excluded.lines_json,
       resolved_json = excluded.resolved_json,
       stops_json = excluded.stops_json,
       vehicles_json = excluded.vehicles_json,
       created_at = excluded.created_at`,
  ).bind(
    minuteKey,
    JSON.stringify({ lines: acc.linesDigest() }),
    resolvedJson,
    Object.keys(stopTop).length > 0 ? JSON.stringify(stopTop) : null,
    latestVehicles.length > 0 ? JSON.stringify(latestVehicles) : null,
  ).run();

  // 4) D1 batch: fetch_log ×3 + heartbeat + minute_compact
  const statements: D1PreparedStatement[] = logs.map((r) =>
    env.DB.prepare(
      `INSERT INTO fetch_log (feed_type, status_code, feed_timestamp, payload_bytes, result, error)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(r.feed_type, r.status_code, r.feed_timestamp, r.payload_bytes, r.result, r.error),
  );

  statements.push(
    env.DB.prepare(
      `UPDATE heartbeat SET beat_ms = ?, tasks = ?, ok = ? WHERE minute_key = ?`,
    ).bind(
      Date.now(),
      JSON.stringify({ collect: true, feeds: logs.map((r) => r.result), tu: acc.tripUpdateCount, vp: acc.vehicleCount, lines: acc.lineCount, sample: tuSample.mod }),
      logs.every((r) => r.result !== 'ERROR') ? 1 : 0,
      minuteKey,
    ),
  );

  const tuFeed = results.find((r) => r.entry.feed_type === 'TRIP_UPDATES');
  statements.push(
    // pending_json NULL: a statikus feloldás percben, memóriában megy – a
    // 25 KB-os pending réteg csak a tárhelyt ette volna (500 MB/db free cap!)
    env.DB.prepare(
      `INSERT INTO minute_compact (minute_key, feed_ts, tu, vp, lines_json, pending_json, alerts_n)
       VALUES (?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(minute_key) DO UPDATE SET
         feed_ts = excluded.feed_ts,
         tu = minute_compact.tu + excluded.tu,
         vp = minute_compact.vp + excluded.vp,
         lines_json = excluded.lines_json,
         alerts_n = minute_compact.alerts_n + excluded.alerts_n,
         updated_at = excluded.updated_at`,
    ).bind(
      minuteKey,
      tuFeed?.entry.feed_timestamp ?? null,
      acc.tripUpdateCount,
      acc.vehicleCount,
      acc.snapshotJson(),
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

  // 6) Riasztások naplózása (dedup nap + hash szerint – csak az újak íródnak).
  // A D1 a kihagyott INSERT OR IGNORE-t is írt sornak számolja (percenként ~47 aktív riasztás,
  // ~68k "írás"/nap a ~100 valódi sorért), ezért előbb egy indexes olvasás szűri a már naplózottakat.
  if (acc.alertCount > 0) {
    try {
      const byHash = new Map<string, (typeof acc.alertRecords)[number]>();
      for (const a of acc.alertRecords) byHash.set(String(djb2(`${a.header}|${a.routes.join(',')}`)), a);
      const hashes = [...byHash.keys()];
      const seen = new Set<string>();
      for (let i = 0; i < hashes.length; i += 90) { // D1: max 100 kötött paraméter utasításonként
        const chunk = hashes.slice(i, i + 90);
        const { results } = await env.DB.prepare(
          `SELECT hash FROM alert_log WHERE day = ? AND hash IN (${chunk.map(() => '?').join(',')})`,
        ).bind(day, ...chunk).all<{ hash: string }>();
        for (const r of results) seen.add(r.hash);
      }
      const uj = hashes.filter((h) => !seen.has(h));
      if (uj.length > 0) {
        await env.DB.batch(uj.map((h) => {
          const a = byHash.get(h)!;
          return env.DB.prepare(
            `INSERT OR IGNORE INTO alert_log (day, routes, header, hash) VALUES (?, ?, ?, ?)`,
          ).bind(day, JSON.stringify(a.routes.slice(0, 20)), a.header.slice(0, 200), h);
        }));
        console.log(`[kfg] ${minuteKey} – ${uj.length} új riasztás naplózva`);
      }
    } catch (e) {
      console.error(`[kfg] alert_log írás hiba (${minuteKey}):`, e);
    }
  }

  // 7) Denormalizált napi üzemidő-számláló (D1 – az /api/overview olvassa)
  try {
    await env.DB.prepare(
      `INSERT INTO uptime_day (day, n, ok) VALUES (?, 1, ?)
       ON CONFLICT(day) DO UPDATE SET
         n = uptime_day.n + 1,
         ok = uptime_day.ok + excluded.ok`,
    ).bind(day, logs.every((r) => r.result !== 'ERROR') ? 1 : 0).run();
  } catch (e) {
    console.error(`[kfg] uptime írás hiba (${minuteKey}):`, e);
  }
}

// ---------------------------------------------------------------------------
// Órai levezetés: az előző óra 60 percdoboza → line_hour
// ---------------------------------------------------------------------------


/** A perces digesztek felső korlátja: ennél régebbi sor akkor is törlődik,
 *  ha az órai levezetése elmaradt (CPU-limit, hiba). Enélkül a feldolgozatlan
 *  sorok (~0,1–0,25 MB/perc) betöltik a D1 500 MB-os free-tier korlátját,
 *  és a gyűjtés leáll – így történt 2026-11-28-án. */
const DIGEST_MAX_AGE_HOURS = 3;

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
  try {
    await runRollupsFor(ctx.env, dayOf(prevHourDate), prevHourDate.getUTCHours());
  } finally {
    // Biztonsági takarítás: a levezetés sikerétől függetlenül fut.
    const cutoff = minuteKeyOf(new Date((ctx.minuteIndex - DIGEST_MAX_AGE_HOURS * 60) * 60_000));
    try {
      const r = await ctx.env.DB.prepare(`DELETE FROM minute_digests WHERE minute_key < ?`).bind(cutoff).run();
      await ctx.env.DB.prepare(`DELETE FROM stop_hour_acc WHERE last_minute < ?`).bind(cutoff).run();
      const changes = r.meta?.changes ?? 0;
      if (changes > 0) console.warn(`[kfg] ${changes} elmaradt digest-sor törölve (${cutoff} előtt)`);
    } catch (e) {
      console.error('[kfg] digest-takarítás hiba:', e);
    }
  }
}

/** A megálló-gyűjtő legfeljebb ennyi digesztet olvaszt be tickenként
 *  (lemaradás behozása, a 10 ms-es CPU-kereten belül). */
const STOPACC_BATCH = 3;

/**
 * Megálló-gyűjtő (percenként, a tasks Workerben): a még be nem olvasztott
 * perces digesztek stops_json-ját egyenként hozzáadja az órájuk
 * stop_hour_acc sorához. Az utolsó 1 percet kihagyja, mert annak a
 * digesztjét a collect épp írhatja.
 */
async function taskStopAcc(ctx: TaskContext): Promise<void> {
  const { env } = ctx;
  const upTo = minuteKeyOf(new Date((ctx.minuteIndex - 1) * 60_000)); // kizárólagos felső határ
  const last = await env.DB.prepare(
    `SELECT last_minute FROM stop_hour_acc ORDER BY last_minute DESC LIMIT 1`,
  ).first<{ last_minute: string }>();
  // Üres gyűjtőnél csak a friss percektől indul (a régebbi órákat a rollup
  // SQL-tartaléka kezeli).
  const after = last?.last_minute ?? minuteKeyOf(new Date((ctx.minuteIndex - 3) * 60_000));
  const digests = await env.DB.prepare(
    `SELECT minute_key, stops_json FROM minute_digests
     WHERE minute_key > ? AND minute_key < ? ORDER BY minute_key LIMIT ?`,
  ).bind(after, upTo, STOPACC_BATCH).all<{ minute_key: string; stops_json: string | null }>();

  const byHour = new Map<string, { day: string; hour: number; acc: StopHourAcc; minutes: number; last: string }>();
  for (const d of digests.results ?? []) {
    const day = d.minute_key.slice(0, 10);
    const hour = Number(d.minute_key.slice(11, 13));
    const k = `${day} ${hour}`;
    let h = byHour.get(k);
    if (!h) {
      const row = await env.DB.prepare(
        `SELECT acc_json, minutes FROM stop_hour_acc WHERE day = ? AND hour = ?`,
      ).bind(day, hour).first<{ acc_json: string; minutes: number }>();
      h = { day, hour, acc: row ? (JSON.parse(row.acc_json) as StopHourAcc) : {}, minutes: row?.minutes ?? 0, last: d.minute_key };
      byHour.set(k, h);
    }
    if (d.stops_json) mergeMinuteStops(h.acc, JSON.parse(d.stops_json));
    h.minutes += 1;
    h.last = d.minute_key;
  }
  for (const h of byHour.values()) {
    await env.DB.prepare(
      `INSERT INTO stop_hour_acc (day, hour, acc_json, minutes, last_minute) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(day, hour) DO UPDATE SET acc_json = excluded.acc_json,
         minutes = excluded.minutes, last_minute = excluded.last_minute`,
    ).bind(h.day, h.hour, JSON.stringify(h.acc), h.minutes, h.last).run();
  }
}

/**
 * Az óra (route, stop) késésösszegei. Elsődlegesen a stop_hour_acc gyűjtőből
 * (1 sorolvasás); ha az hiányos – nem minden digeszt került bele (pl. a
 * gyűjtő indulása, kimaradt tick) –, a digesztek SQL-es kibontásából
 * (~150k sorolvasás, ezért csak tartalék).
 */
async function hourStopRows(
  env: Env, day: string, hour: number, fromKey: string, toKey: string,
): Promise<Array<{ route: string; stop: string; sum: number; n: number }>> {
  try {
    const [acc, cnt] = await Promise.all([
      env.DB.prepare(`SELECT acc_json, minutes FROM stop_hour_acc WHERE day = ? AND hour = ?`)
        .bind(day, hour).first<{ acc_json: string; minutes: number }>(),
      env.DB.prepare(`SELECT count(*) AS n FROM minute_digests WHERE minute_key BETWEEN ? AND ?`)
        .bind(fromKey, toKey).first<{ n: number }>(),
    ]);
    if (acc && acc.minutes === (cnt?.n ?? -1)) {
      return stopRowsFromAcc(JSON.parse(acc.acc_json) as StopHourAcc);
    }
    console.warn(`[kfg] rollups: hiányos megálló-gyűjtő (${day} ${hour}ó: ${acc?.minutes ?? 0}/${cnt?.n ?? 0}) – SQL-tartalék`);
  } catch (e) {
    console.error('[kfg] rollups: megálló-gyűjtő hiba – SQL-tartalék:', e);
  }
  const r = await env.DB.prepare(
    // s.value = {stop, sum, n}; az s.key csak a tömbindex (0, 1, 2…), azzal
    // a különböző megállók összekeveredtek (javítva: 2026-11-30)
    `SELECT r.key AS route, json_extract(s.value, '$.stop') AS stop,
            SUM(json_extract(s.value, '$.sum')) AS sum,
            SUM(json_extract(s.value, '$.n')) AS n
     FROM minute_digests d, json_each(d.stops_json) r, json_each(r.value) s
     WHERE d.minute_key BETWEEN ? AND ?
     GROUP BY r.key, json_extract(s.value, '$.stop')`,
  ).bind(fromKey, toKey).all<{ route: string; stop: string; sum: number; n: number }>();
  return r.results ?? [];
}

/** Exportálva a teszthez. */
export async function runRollupsFor(env: Env, day: string, hour: number): Promise<void> {
  const hh = String(hour).padStart(2, '0');
  const fromKey = `${day} ${hh}:00`;
  const toKey = `${day} ${hh}:59`;

  // A perces digesztek olvasztása SQL-ben (json_each) – a D1 végzi a nehéz
  // munkát, a worker CPU-ja csak a kis eredményt parse-olja (~1–2 ms).
  const [lines, resolved, failedRows, stopRows] = await Promise.all([
    env.DB.prepare(
      `SELECT je.key AS route,
              SUM(json_extract(je.value, '$.n')) AS n,
              SUM(json_extract(je.value, '$.avg') * json_extract(je.value, '$.n')) AS sum_avg,
              json_group_array(json_extract(je.value, '$.med'))
                FILTER (WHERE json_extract(je.value, '$.n') > 0) AS meds,
              json_group_array(json_extract(je.value, '$.d'))
                FILTER (WHERE json_extract(je.value, '$.d') IS NOT NULL) AS delays,
              MAX(json_extract(je.value, '$.p90')) AS p90,
              MAX(json_extract(je.value, '$.max')) AS max,
              SUM(json_extract(je.value, '$.late')) AS late,
              SUM(json_extract(je.value, '$.veh')) AS veh
       FROM minute_digests d, json_each(json_extract(d.lines_json, '$.lines')) je
       WHERE d.minute_key BETWEEN ? AND ?
       GROUP BY je.key`,
    ).bind(fromKey, toKey).all<{
      route: string; n: number; sum_avg: number; meds: string; delays: string;
      p90: number; max: number; late: number; veh: number;
    }>(),
    env.DB.prepare(
      `SELECT je.key AS route,
              SUM(json_extract(je.value, '$.n')) AS n,
              SUM(json_extract(je.value, '$.sum')) AS sum,
              MAX(json_extract(je.value, '$.max')) AS max,
              SUM(json_extract(je.value, '$.late')) AS late,
              json_group_array(json_extract(je.value, '$.d'))
                FILTER (WHERE json_extract(je.value, '$.d') IS NOT NULL) AS delays
       FROM minute_digests d, json_each(json_extract(d.resolved_json, '$.routes')) je
       WHERE d.minute_key BETWEEN ? AND ?
       GROUP BY je.key`,
    ).bind(fromKey, toKey).all<{ route: string; n: number; sum: number; max: number; late: number; delays: string }>(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(json_extract(resolved_json, '$.failed')), 0) AS failed
       FROM minute_digests WHERE minute_key BETWEEN ? AND ?`,
    ).bind(fromKey, toKey).all<{ failed: number }>(),
    hourStopRows(env, day, hour, fromKey, toKey),
  ]);

  const lineRows = lines.results ?? [];
  if (lineRows.length === 0) {
    console.log(`[kfg] rollups: üres óra ${day} ${hour}ó (nincs digest)`);
    return;
  }

  interface Agg { n: number; sumAvg: number; delays: number[]; med: number; p90: number; max: number; late: number; veh: number; res: number }
  const byRoute = new Map<string, Agg>();
  for (const row of lineRows) {
    const meds = JSON.parse(row.meds) as number[];
    meds.sort((a, b) => a - b);
    byRoute.set(row.route, {
      n: row.n ?? 0,
      sumAvg: row.sum_avg ?? 0,
      delays: (JSON.parse(row.delays) as number[][]).flat(),
      // nyers késések nélküli (régi) digeszteknél ez a közelítés marad
      med: meds[Math.floor(meds.length / 2)] ?? 0,
      p90: row.p90 ?? 0,
      max: row.max ?? 0,
      late: row.late ?? 0,
      veh: row.veh ?? 0,
      res: 0,
    });
  }

  // Statikus feloldás beszámítása
  let resTotal = 0;
  let resFailed = 0;
  for (const row of resolved.results ?? []) {
    resTotal += row.n ?? 0;
    const a = byRoute.get(row.route);
    if (a) {
      a.n += row.n ?? 0;
      a.sumAvg += row.sum ?? 0;
      a.max = Math.max(a.max, row.max ?? 0);
      a.late += row.late ?? 0;
      a.res += row.n ?? 0;
      for (const d of JSON.parse(row.delays) as number[][]) a.delays.push(...d);
    }
  }
  // Valódi órai medián és p90: az óra összes megfigyeléséből
  for (const a of byRoute.values()) {
    if (a.delays.length > 0) Object.assign(a, percentiles(a.delays));
  }
  resFailed = (failedRows.results ?? [])[0]?.failed ?? 0;
  if (resTotal > 0) {
    await env.DB.prepare(
      `INSERT INTO resolve_hour (day, hour, total, resolved) VALUES (?, ?, ?, ?)
       ON CONFLICT(day, hour) DO UPDATE SET total = excluded.total, resolved = excluded.resolved`,
    ).bind(day, hour, resTotal + resFailed, resTotal).run();
  }

  // Megálló-toplista: (route, stop) összegekből vonalanként top 30
  const stopsByRoute = new Map<string, Array<{ stop: string; sum: number; n: number }>>();
  for (const row of stopRows) {
    let arr = stopsByRoute.get(row.route);
    if (!arr) {
      arr = [];
      stopsByRoute.set(row.route, arr);
    }
    arr.push({ stop: row.stop, sum: row.sum, n: row.n });
  }

  // Batch írás: vonalanként 1 upsert, 50-es sub-batch-ekben
  const stmts: D1PreparedStatement[] = [];
  for (const [route, a] of byRoute) {
    const stopArr = stopsByRoute.get(route);
    const stopsJson = stopArr
      ? JSON.stringify(
          stopArr.sort((x, y) => y.sum - x.sum).slice(0, 30),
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
        a.med, a.p90, a.max, a.late, a.veh,
        stopsJson,
        a.res,
      ),
    );
  }
  for (let i = 0; i < stmts.length; i += 50) {
    await env.DB.batch(stmts.slice(i, i + 50));
  }

  // Hálózati trend-doboz: 1 sor/óra
  try {
    const haloMeds = [...byRoute.values()].filter((a) => a.n > 0).map((a) => a.med).sort((x, y) => x - y);
    const haloMed = haloMeds.length > 0 ? haloMeds[Math.floor(haloMeds.length / 2)] : null;
    const haloLate = [...byRoute.values()].reduce((s2, a) => s2 + a.late, 0);
    const haloN = [...byRoute.values()].reduce((s2, a) => s2 + a.n, 0);
    const haloVeh = [...byRoute.values()].reduce((s2, a) => s2 + a.veh, 0);
    await env.DB.prepare(
      `INSERT INTO network_hour (day, hour, med, late, n, veh) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, hour) DO UPDATE SET
         med = excluded.med, late = excluded.late, n = excluded.n, veh = excluded.veh,
         updated_at = excluded.updated_at`,
    ).bind(day, hour, haloMed, haloLate, haloN, haloVeh).run();
  } catch (e) {
    console.error(`[kfg] network_hour írás hiba (${day} ${hour}ó):`, e);
  }

  // A feldolgozott digest-sorok törlése
  await env.DB.prepare(`DELETE FROM minute_digests WHERE minute_key BETWEEN ? AND ?`).bind(fromKey, toKey).run();
  await env.DB.prepare(`DELETE FROM feed_seen WHERE feed_ts < strftime('%s', 'now', '-2 days')`).run();
  console.log(`[kfg] rollups kész: ${day} ${hour}ó – ${byRoute.size} vonal, ${lineRows.length} útvonal`);
}

interface DigestPayload {
  nap: string;
  halozati_top: Array<{ route: string; perc: number; n: number }>;
  riasztasok: number;
  uzemido: number | null;
  /** A D1-adatbázis mérete MB-ban (a free-tier korlát 500 MB). */
  db_mb?: number | null;
}

/** Ntfy push a napi digestből. Visszaadja: sikerült-e és mi volt a hiba. */
async function digestKuldes(env: Env, nap: string, payload: DigestPayload): Promise<{ sent: number; error: string | null }> {
  let sent = 0;
  let error: string | null = null;
  try {
    const base = (await getConfig(env, 'NTFY_BASE_URL', 'https://ntfy.sh')).replace(/\/$/, '');
    const topic = await getConfig(env, 'NTFY_TOPIC', 'kesesfigyelo-armands');
    // régi (route_id/med) és új (route/perc) formátumot is kezelünk
    const sorok = payload.halozati_top.map((t) => {
      const r = (t as { route?: string; route_id?: string }).route ?? (t as { route_id?: string }).route_id ?? '?';
      const p = (t as { perc?: number }).perc ?? Math.round(((t as { med?: number }).med ?? 0) / 60);
      return `  ${r}: ${p} perc (n=${t.n})`;
    });
    const body = [
      `Hálózat top késés (medián):`,
      ...(sorok.length > 0 ? sorok : ['  (nincs elég adat)']),
      `Riasztások: ${payload.riasztasok} db · Üzemidő: ${payload.uzemido ?? '?'}%`,
      ...(payload.db_mb != null ? [`D1-méret: ${payload.db_mb} MB / 500 MB${payload.db_mb >= 400 ? ' ⚠️' : ''}`] : []),
    ].join('\n');
    const r = await fetch(`${base}/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: { Title: `🚍 Késésfigyelő – ${nap}`, Priority: 'default' },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status >= 200 && r.status < 300) sent = 1;
    else error = `HTTP ${r.status}`;
  } catch (e) {
    error = e instanceof Error ? e.name : 'hiba';
  }
  if (sent === 1) {
    await env.DB.prepare(`UPDATE daily_digest SET sent = 1, error = NULL WHERE day = ?`).bind(nap).run();
  }
  return { sent, error };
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

/**
 * Egy nap line_day sorai a line_hour sorokból (?1 = nap, YYYY-MM-DD).
 * - avg: az órai átlagok n-nel súlyozott átlaga
 * - med: az órai mediánok mediánja (megfigyelés nélküli órák nélkül)
 * - p90: az órai percentilisek n-nel súlyozott átlaga (közelítés: a nyers
 *   késések csak az óra lezárásáig maradnak meg)
 * - stops_json: vonalanként a 30 legnagyobb késésösszegű megálló
 * Exportálva, hogy kézi pótláshoz (wrangler d1 execute) is használható legyen.
 */
export const LINE_DAY_SQL = `
WITH h AS (
  SELECT route_id, n, avg, med, p90, max, late, veh, res_n, stops_json
  FROM line_hour WHERE day = ?1
),
agg AS (
  SELECT route_id, SUM(n) AS n,
         CASE WHEN SUM(n) > 0 THEN CAST(ROUND(SUM(avg * n) * 1.0 / SUM(n)) AS INTEGER) ELSE 0 END AS avg,
         CASE WHEN SUM(n) > 0 THEN CAST(ROUND(SUM(p90 * n) * 1.0 / SUM(n)) AS INTEGER) ELSE 0 END AS p90,
         MAX(max) AS max, SUM(late) AS late, SUM(veh) AS veh,
         SUM(res_n) AS res_n, SUM(n > 0) AS cnt
  FROM h GROUP BY route_id
),
medr AS (
  SELECT route_id, med, ROW_NUMBER() OVER (PARTITION BY route_id ORDER BY med) AS rn FROM h WHERE n > 0
),
st AS (
  SELECT h.route_id, json_extract(s.value, '$.stop') AS stop,
         SUM(json_extract(s.value, '$.sum')) AS sum, SUM(json_extract(s.value, '$.n')) AS n
  FROM h, json_each(h.stops_json) s
  WHERE h.stops_json IS NOT NULL AND json_valid(h.stops_json)
  GROUP BY h.route_id, json_extract(s.value, '$.stop')
),
str AS (
  SELECT route_id, stop, sum, n, ROW_NUMBER() OVER (PARTITION BY route_id ORDER BY sum DESC) AS rn FROM st
),
stj AS (
  SELECT route_id, json_group_array(json_object('stop', stop, 'sum', sum, 'n', n)) AS js
  FROM (SELECT * FROM str WHERE rn <= 30 ORDER BY route_id, rn)
  GROUP BY route_id
)
INSERT INTO line_day (day, route_id, n, avg, med, p90, max, late, veh, stops_json, res_n)
SELECT ?1, a.route_id, a.n, a.avg, IFNULL(m.med, 0), a.p90, a.max, a.late, a.veh,
       IFNULL(j.js, '[]'), a.res_n
FROM agg a
LEFT JOIN medr m ON m.route_id = a.route_id AND m.rn = a.cnt / 2 + 1
LEFT JOIN stj j ON j.route_id = a.route_id
WHERE true
ON CONFLICT(day, route_id) DO UPDATE SET
  n = excluded.n, avg = excluded.avg, med = excluded.med, p90 = excluded.p90,
  max = excluded.max, late = excluded.late, veh = excluded.veh,
  stops_json = excluded.stops_json, res_n = excluded.res_n, updated_at = excluded.updated_at`;

async function taskDigest(ctx: TaskContext): Promise<void> {
  const { env } = ctx;
  const tegnap = new Date(ctx.minuteIndex * 60_000);
  tegnap.setUTCMinutes(0, 0, 0);
  tegnap.setUTCHours(0);
  tegnap.setUTCDate(tegnap.getUTCDate() - 1);
  const day = dayOf(tegnap);

  // 1) line_day levezetés az órai sorokból – teljesen SQL-ben.
  //    A korábbi JS-változat minden órai stops_json-t a workerben parse-olt;
  //    ez a 10 ms-os free-tier CPU-limitbe nem fért bele, ezért 2026-11-21
  //    óta egyetlen line_day sor sem készült. Most a D1 végzi a munkát, a
  //    worker csak egy utasítást küld.
  try {
    const r = await env.DB.prepare(LINE_DAY_SQL).bind(day).run();
    console.log(`[kfg] digest: ${day} – ${r.meta?.changes ?? 0} vonal a line_day-be`);
  } catch (e) {
    console.error(`[kfg] line_day levezetés hiba (${day}):`, e);
  }

  // 2) Napi digest: top késett vonalak + riasztások + üzemidő → daily_digest + ntfy
  //    Előbb: a tegnapi elküldetlen digest újraküldése (pl. ntfy-timeout)
  try {
    const tegnapiDigest = await env.DB.prepare(
      `SELECT payload FROM daily_digest WHERE day = ? AND sent = 0`,
    ).bind(day).first<{ payload: string }>();
    if (tegnapiDigest) {
      await digestKuldes(env, day, JSON.parse(tegnapiDigest.payload) as DigestPayload);
    }
  } catch (e) {
    console.error('[kfg] digest-újraküldés hiba:', e);
  }
  try {
    const top = await env.DB.prepare(
      `SELECT route_id, med, n, late FROM line_day WHERE day = ? AND n >= 5
       ORDER BY med DESC LIMIT 5`,
    ).bind(day).all<{ route_id: string; med: number; n: number; late: number }>();

    const riasztasok = await env.DB.prepare(
      `SELECT count(*) AS n FROM alert_log WHERE day = ?`,
    ).bind(day).first<{ n: number }>();

    const uptimeStmt = await env.DB.prepare(`SELECT n, ok FROM uptime_day WHERE day = ?`).bind(day).all<{ n: number; ok: number }>();
    const uptimeRow = uptimeStmt.results?.[0] ?? null;
    const dbBytes = (uptimeStmt.meta as { size_after?: number } | undefined)?.size_after;
    const dbMb = typeof dbBytes === 'number' ? Math.round(dbBytes / 1e6) : null;
    const uptime = uptimeRow && uptimeRow.n > 0 ? Math.round((uptimeRow.ok / uptimeRow.n) * 100) : null;

    const payload: DigestPayload = {
      nap: day,
      halozati_top: (top.results ?? []).map((t) => ({ route: t.route_id, perc: Math.round(t.med / 60), n: t.n })),
      riasztasok: riasztasok?.n ?? 0,
      uzemido: uptime,
      db_mb: dbMb,
    };

    const { sent, error: sendError } = await digestKuldes(env, day, payload);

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
    env.DB.prepare(`DELETE FROM minute_compact WHERE minute_key < strftime('%Y-%m-%d %H:%M', 'now', '-2 days')`),
    env.DB.prepare(`DELETE FROM line_hour WHERE day < strftime('%Y-%m-%d', 'now', '-30 days')`),
    env.DB.prepare(`DELETE FROM fetch_log WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')`),
    env.DB.prepare(`DELETE FROM heartbeat WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')`),
    env.DB.prepare(`DELETE FROM alert_log WHERE day < strftime('%Y-%m-%d', 'now', '-7 days')`),
    env.DB.prepare(`DELETE FROM api_status WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')`),
  ]);
  console.log(`[kfg] digest: retenciós takarítás kész (${day})`);
}

// ---------------------------------------------------------------------------
// Task-regiszter – minden ütemezés 1 cron triggerből
// ---------------------------------------------------------------------------

/**
 * A task-regiszter. Free tieren account-onként max 5 cron trigger áll
 * rendelkezésre, ezért EGY perc-tick fut és belül dönti el, mi esedékes.
 *
 *   collect  (perc)      – fetch 3 feed + parse + perc-doboz D1-be
 *   stopacc  (perc)      – perces stops_json → órai megálló-gyűjtő (stop_hour_acc)
 *   rollups  (óra :05)   – az előző óra line_hour/network_hour levezetése
 *   probe    (15p :07)   – API-egészség: BKK/Groq/ntfy/open-meteo → api_status
 *   digest   (nap 00:30) – line_day + napi összefoglaló + ntfy push + takarítás
 */
const TASKS: readonly Task[] = [
  { name: 'collect', everyMin: 1, offset: 0, run: taskCollect },
  { name: 'stopacc', everyMin: 1, offset: 0, run: taskStopAcc }, // a rollups ELŐTT fusson
  { name: 'rollups', everyMin: 60, offset: 5, run: taskRollups },
  { name: 'probe', everyMin: 15, offset: 7, run: taskProbe },
  { name: 'digest', everyMin: 1440, offset: 30, run: taskDigest },
];

/** A COLLECTOR ütemezett belépője – KIZÁRÓLAG a perces gyűjtés.
 *  (Az órai/15 perces/napi taskokat a kesesfigyelo-tasks Worker futtatja –
 *   külön cron, külön 10 ms-es CPU-keret.) */
export async function runScheduled(env: Env): Promise<void> {
  const now = new Date();
  const minuteIndex = Math.floor(now.getTime() / 60_000);
  const ctx: TaskContext = { env, minuteIndex, minuteKey: minuteKeyOf(now), day: dayOf(now) };
  try {
    await taskCollect(ctx);
  } catch (e) {
    console.error('[kfg] collect hiba:', e);
  }
}

export async function runCron(env: Env, includeCollect: boolean): Promise<void> {
  const now = new Date();
  const minuteIndex = Math.floor(now.getTime() / 60_000);
  const ctx: TaskContext = { env, minuteIndex, minuteKey: minuteKeyOf(now), day: dayOf(now) };

  const due = TASKS.filter((t) => (includeCollect || t.name !== 'collect') && minuteIndex % t.everyMin === t.offset);
  for (const task of due) {
    try {
      await task.run(ctx);
    } catch (e) {
      // Egy hibás task nem viheti el a többit; a következő percben újra.
      console.error(`[kfg] "${task.name}" task hibázott:`, e);
    }
  }

  if (due.length === 0) {
    console.log(`[kfg] ${ctx.minuteKey} – nincs esedékes task`);
  }
}
