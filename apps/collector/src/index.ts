/**
 * KFG_COLLECTOR belépési pont.
 *
 *  - scheduled(): a multiplexer perc-tickje (cron trigger).
 *  - fetch():    /api/*      – JSON adatvégpontok a frontendhez
 *                /healthz    – egészségügyi ping
 *                minden más  – a static assets (Astro build, ASSETS binding)
 */

import type { Env } from './env';
import { minuteKeyOf, dayOf, runScheduled } from './multiplexer';
import { apiAi, apiAlertsBody } from './ai';
import { loadStops, loadRoutes } from './staticData';

/**
 * Válasz-cache a Workers Cache API-jával (ingyenes, KV-írások nélkül!).
 *
 * A nyilvános UI 30–60 mp-enként pollolja az API-kat; cache nélkül egyetlen
 * folyamatosan nyitott lap is átlépné a D1 5M sor/nap olvasási capjét.
 * FIGYELEM: a KV free tier mindössze 1000 ÍRÁS/nap – ide NEM való.
 */
async function cached(request: Request, env: Env, key: string, ttlSec: number, produce: () => Promise<unknown>): Promise<Response> {
  const cache = caches.default;
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = `/__cache/${key}`;
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const hit = await cache.match(cacheKey);
  if (hit) {
    const res = new Response(hit.body, hit);
    res.headers.set('x-kfg-cache', 'hit');
    // A Cache API a zóna Browser Cache TTL-jét (4 óra) írja a tárolt válaszba;
    // a böngésző a saját, rövid TTL-ünket kapja, különben órákig régi adatot mutatna.
    res.headers.set('cache-control', `public, max-age=${Math.max(30, ttlSec)}`);
    return res;
  }
  let body: string;
  try {
    body = JSON.stringify(await produce());
  } catch (e) {
    // legyen LÁTHATÓ hiba, ne 1101-es rejtély – a kulcs/üzenet SOSEM tartalmaz titkot
    return Response.json(
      { error: `API belső hiba: ${e instanceof Error ? e.message : 'ismeretlen'}`, cacheKey: key },
      { status: 500 },
    );
  }
  const res = new Response(body, {
    headers: {
      'content-type': 'application/json',
      'x-kfg-cache': 'miss',
      'cache-control': `public, max-age=${Math.max(30, ttlSec)}`,
    },
  });
  await cache.put(cacheKey, res.clone());
  return res;
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    console.log(`[kfg] tick ${minuteKeyOf(new Date())}`);
    try {
      await runScheduled(env);
    } catch (e) {
      // Sosem szabad kivétellel kiesni – a következő perc úgyis jön.
      console.error('[kfg] runScheduled kimentő hiba:', e);
    }
  },

  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/healthz') {
      return Response.json({ ok: true, service: 'kesesfigyelo-collector', time: new Date().toISOString() });
    }

    if (path === '/api/status') {
      return apiStatus(env);
    }
    if (path === '/api/overview') {
      return cached(request, env, 'overview', 60, () => apiOverviewBody(env));
    }
    if (path === '/api/alerts') {
      return cached(request, env, 'alerts', 120, () => apiAlertsBody(env));
    }
    if (path === '/api/map') {
      return cached(request, env, 'map', 30, () => apiMapBody(env));
    }
    if (path === '/api/routes') {
      return cached(request, env, 'routes', 3600, () => apiRoutesBody(env));
    }
    if (path === '/api/quality') {
      return cached(request, env, 'quality', 60, () => apiQualityBody(env));
    }
    if (path.startsWith('/api/line/')) {
      const route = decodeURIComponent(path.slice('/api/line/'.length));
      if (!/^[A-Za-z0-9_-]{1,20}$/.test(route)) {
        return Response.json({ error: 'Érvénytelen route_id' }, { status: 400 });
      }
      return cached(request, env, `line:${route}`, 300, () => apiLineBody(env, route));
    }
    if (path === '/api/ai' && request.method === 'POST') {
      return apiAi(request, env);
    }

    // Minden nem-API kérés a static assets (Astro build) felé megy.
    return env.ASSETS.fetch(request);
  },
};

// ---------------------------------------------------------------------------
// Végpontok
// ---------------------------------------------------------------------------

async function apiStatus(env: Env): Promise<Response> {
  const heartbeats = await env.DB.prepare(
    `SELECT minute_key, beat_ms, tasks, ok FROM heartbeat ORDER BY id DESC LIMIT 90`,
  ).all();
  return Response.json({
    service: 'kesesfigyelo-collector',
    minute: minuteKeyOf(new Date()),
    heartbeats: heartbeats.results ?? [],
  });
}

async function apiRoutesBody(env: Env): Promise<unknown> {
  const routes = await loadRoutes(env);
  if (!routes) throw new Error('routes.json nem érhető el');
  return routes;
}

async function apiOverviewBody(env: Env): Promise<unknown> {
  const now = new Date();
  const today = dayOf(now);
  const tegnapDt = new Date(now.getTime() - 24 * 3600 * 1000);
  const tegnap = dayOf(tegnapDt);

  // Legutolsó perc-doboz + az elmúlt 24 óra hálózati trendje (network_hour: 24 sor)
  // + denormalizált üzemidő
  const [minute, hours, uptimeRaw] = await Promise.all([
    env.DB.prepare(
      `SELECT minute_key, tu, vp, lines_json FROM minute_compact ORDER BY minute_key DESC LIMIT 1`,
    ).first<{ minute_key: string; tu: number; vp: number; lines_json: string }>(),
    env.DB.prepare(
      `SELECT day, hour, med, late, n, veh FROM network_hour
       WHERE (day = ? AND hour <= ?) OR (day = ? AND hour > ?) ORDER BY day, hour`,
    ).bind(today, now.getUTCHours(), tegnap, tegnapDt.getUTCHours()).all(),
    env.DB.prepare(`SELECT n, ok FROM uptime_day WHERE day = ?`).bind(today).first<{ n: number; ok: number }>(),
  ]);

  const uptime = uptimeRaw && uptimeRaw.n > 0 ? Math.round((uptimeRaw.ok / uptimeRaw.n) * 100) : null;

  const trendArr = ((hours.results ?? []) as Array<{ day: string; hour: number; med: number | null; late: number; n: number; veh: number }>).map((r) => ({
    ora: `${r.day} ${String(r.hour).padStart(2, '0')}`,
    med: r.med,
    late: r.late,
    n: r.n,
    veh: r.veh,
  }));

  // KPI-k a legutóbbi percből
  let lines: Record<string, { n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number }> = {};
  let alerts: Array<{ r: string[]; h: string }> = [];
  if (minute) {
    try {
      const parsed = JSON.parse(minute.lines_json) as { lines: typeof lines; alerts: typeof alerts };
      lines = parsed.lines ?? {};
      alerts = parsed.alerts ?? [];
    } catch {
      // sérült – üres marad
    }
  }
  const lineArr = Object.entries(lines)
    .filter(([, s]) => s.n > 0)
    .map(([route, s]) => ({ route, ...s }))
    .sort((a, b) => b.med - a.med);
  const meds = lineArr.map((l) => l.med).sort((a, b) => a - b);
  const kpis = {
    halozati_med: meds.length > 0 ? meds[Math.floor(meds.length / 2)] : null,
    legrosszabb: lineArr[0] ?? null,
    legjobb: lineArr[lineArr.length - 1] ?? null,
    jaratok_szama: lineArr.length,
    kesesben: lineArr.filter((l) => l.med >= 300).length,
    jarmuvek: minute?.vp ?? 0,
    riasztasok: alerts.length,
  };

  return {
    perc: minute?.minute_key ?? null,
    uptime,
    kpis,
    trend: trendArr.slice(-24),
    top_kesettek: lineArr.slice(0, 15),
    riasztasok: alerts,
  };
}

async function apiLineBody(env: Env, route: string): Promise<unknown> {
  const today = dayOf(new Date());
  const [hours, days, stops, minuteRows] = await Promise.all([
    env.DB.prepare(
      `SELECT day, hour, n, avg, med, p90, max, late, veh, res_n, stops_json
       FROM line_hour WHERE route_id = ? ORDER BY day DESC, hour DESC LIMIT 72`,
    ).bind(route).all(),
    env.DB.prepare(
      `SELECT day, n, avg, med, p90, max, late, veh, res_n FROM line_day
       WHERE route_id = ? ORDER BY day DESC LIMIT 30`,
    ).bind(route).all(),
    loadStops(env),
    // A mai nap PERCES görbéje (D1-oldali json_extract – olcsó, cache-elt).
    // FIGYELEM: a számmal kezdődő route-kulcsokhoz idézett path kell ($."0670"),
    // különben az SQLite tömbindexnek értelmezné.
    env.DB.prepare(
      `SELECT minute_key,
              json_extract(lines_json, '$.lines."' || ? || '".med') AS med,
              json_extract(lines_json, '$.lines."' || ? || '".n') AS n
       FROM minute_compact
       WHERE minute_key >= ?
       ORDER BY minute_key`,
    ).bind(route, route, `${today} 00:00`).all<{ minute_key: string; med: number | null; n: number | null }>(),
  ]);

  const hoursArr = ((hours.results ?? []) as Array<Record<string, unknown>>).map((h) => {
    let stopList: Array<{ stop: string; sum: number; n: number; name?: string }> = [];
    if (h.stops_json) {
      try {
        stopList = (JSON.parse(h.stops_json as string) as Array<{ stop: string; sum: number; n: number }>).map((s) => ({
          ...s,
          name: stops?.[s.stop]?.name,
        }));
      } catch {
        // sérült – üres
      }
    }
    const { stops_json: _s, ...rest } = h;
    return { ...rest, stops: stopList };
  });

  const minutes = (minuteRows.results ?? []).map((r) => ({
    t: r.minute_key.slice(11),
    med: r.n ? r.med : null, // n=0 → nincs valós megfigyelés ezen a percben
  }));

  return { route, hours: hoursArr, days: days.results ?? [], minutes };
}

async function apiMapBody(env: Env): Promise<unknown> {
  const [latest, stops] = await Promise.all([
    env.DB.prepare(
      `SELECT minute_key, vehicles_json FROM minute_digests
       WHERE vehicles_json IS NOT NULL ORDER BY minute_key DESC LIMIT 1`,
    ).first<{ minute_key: string; vehicles_json: string }>(),
    loadStops(env),
  ]);
  let vehicles: unknown[] = [];
  let perc: string | null = null;
  if (latest) {
    try {
      perc = latest.minute_key;
      vehicles = (JSON.parse(latest.vehicles_json) as Array<{ route: string; lat: number; lon: number; vid: string }>)
        .filter((v) => v.lat !== 0 && v.lon !== 0);
    } catch {
      // sérült – üres
    }
  }
  return { perc, vehicles, stops };
}

async function apiQualityBody(env: Env): Promise<unknown> {
  const ma = dayOf(new Date());
  const tegnapDt = new Date(Date.now() - 24 * 3600 * 1000);
  const tegnap = dayOf(tegnapDt);
  const [hb24, fetches, resolveRows, probes] = await Promise.all([
    env.DB.prepare(
      `SELECT count(*) AS n, sum(ok) AS ok, min(minute_key) AS elso, max(minute_key) AS utolso
       FROM (SELECT minute_key, ok FROM heartbeat ORDER BY id DESC LIMIT 1440)`,
    ).first(),
    env.DB.prepare(
      `SELECT result, count(*) AS n FROM (
         SELECT result FROM fetch_log ORDER BY id DESC LIMIT 4320) GROUP BY result`,
    ).all(),
    env.DB.prepare(
      `SELECT day, hour, total, resolved FROM resolve_hour
       WHERE day IN (?, ?) ORDER BY day DESC, hour DESC LIMIT 24`,
    ).bind(ma, tegnap).all<{ day: string; hour: number; total: number; resolved: number }>(),
    env.DB.prepare(
      `SELECT service, ok, latency_ms, error, created_at FROM api_status
       WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')
       ORDER BY id DESC LIMIT 64`,
    ).all(),
  ]);

  const resolveStats = (resolveRows.results ?? []).map((r) => ({
    ora: `${r.day.slice(5)} ${String(r.hour).padStart(2, '0')}`,
    total: r.total,
    resolved: r.resolved,
    arany: r.total > 0 ? Math.round((r.resolved / r.total) * 100) : 0,
  }));
  return {
    uzemido_24h: hb24,
    fetch_24h: fetches.results ?? [],
    feloldas: resolveStats,
    probe: probes.results ?? [],
  };
}
