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
 * Válasz-cache 60 mp-re META KV-ben.
 *
 * A nyilvános UI 30–60 mp-enként pollolja az API-kat; cache nélkül egyetlen
 * folyamatosan nyitott lap is átlépné a D1 5M sor/nap olvasási capjét.
 * A cache-gyakoriság független a nézettségtől: max 1440 D1-lekérdezés/nap/API.
 */
async function cached(env: Env, key: string, ttlSec: number, produce: () => Promise<unknown>): Promise<Response> {
  const hit = await env.META.get(`apicache:${key}`);
  if (hit) {
    return new Response(hit, { headers: { 'content-type': 'application/json', 'x-kfg-cache': 'hit' } });
  }
  let body: string;
  try {
    body = JSON.stringify(await produce());
    // KV TTL-minimum 60 s – a kisebb értékeket felhúzzuk
    await env.META.put(`apicache:${key}`, body, { expirationTtl: Math.max(60, ttlSec) });
  } catch (e) {
    // legyen LÁTHATÓ hiba, ne 1101-es rejtély – a kulcs/üzenet SOSEM tartalmaz titkot
    return Response.json(
      { error: `API belső hiba: ${e instanceof Error ? e.message : 'ismeretlen'}`, cacheKey: key },
      { status: 500 },
    );
  }
  return new Response(body, { headers: { 'content-type': 'application/json', 'x-kfg-cache': 'miss' } });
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
      return cached(env, 'overview', 60, () => apiOverviewBody(env));
    }
    if (path === '/api/alerts') {
      return cached(env, 'alerts', 120, () => apiAlertsBody(env));
    }
    if (path === '/api/map') {
      return cached(env, 'map', 30, () => apiMapBody(env));
    }
    if (path === '/api/routes') {
      return cached(env, 'routes', 3600, () => apiRoutesBody(env));
    }
    if (path === '/api/quality') {
      return cached(env, 'quality', 60, () => apiQualityBody(env));
    }
    if (path.startsWith('/api/line/')) {
      const route = decodeURIComponent(path.slice('/api/line/'.length));
      if (!/^[A-Za-z0-9_-]{1,20}$/.test(route)) {
        return Response.json({ error: 'Érvénytelen route_id' }, { status: 400 });
      }
      return cached(env, `line:${route}`, 300, () => apiLineBody(env, route));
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
    env.META.get(`uptime:${today}`),
  ]);

  let uptime: number | null = null;
  if (uptimeRaw) {
    try {
      const u = JSON.parse(uptimeRaw) as { n: number; ok: number };
      uptime = u.n > 0 ? Math.round((u.ok / u.n) * 100) : null;
    } catch {
      uptime = null;
    }
  }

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
  const [hours, days, stops] = await Promise.all([
    env.DB.prepare(
      `SELECT day, hour, n, avg, med, p90, max, late, veh, res_n, stops_json
       FROM line_hour WHERE route_id = ? ORDER BY day DESC, hour DESC LIMIT 72`,
    ).bind(route).all(),
    env.DB.prepare(
      `SELECT day, n, avg, med, p90, max, late, veh, res_n FROM line_day
       WHERE route_id = ? ORDER BY day DESC LIMIT 30`,
    ).bind(route).all(),
    loadStops(env),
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

  return { route, hours: hoursArr, days: days.results ?? [] };
}

async function apiMapBody(env: Env): Promise<unknown> {
  const [latest, stops] = await Promise.all([
    env.META.get('latest:vp'),
    loadStops(env),
  ]);
  let vehicles: unknown[] = [];
  let perc: string | null = null;
  if (latest) {
    try {
      const parsed = JSON.parse(latest) as { minute: string; vehicles: Array<{ route: string; lat: number; lon: number; vid: string }> };
      perc = parsed.minute;
      vehicles = parsed.vehicles.filter((v) => v.lat !== 0 && v.lon !== 0);
    } catch {
      // sérült – üres
    }
  }
  return { perc, vehicles, stops };
}

async function apiQualityBody(env: Env): Promise<unknown> {
  const [hb24, fetches, resolveKeys, probes] = await Promise.all([
    env.DB.prepare(
      `SELECT count(*) AS n, sum(ok) AS ok, min(minute_key) AS elso, max(minute_key) AS utolso
       FROM (SELECT minute_key, ok FROM heartbeat ORDER BY id DESC LIMIT 1440)`,
    ).first(),
    env.DB.prepare(
      `SELECT result, count(*) AS n FROM (
         SELECT result FROM fetch_log ORDER BY id DESC LIMIT 4320) GROUP BY result`,
    ).all(),
    env.META.list({ prefix: 'resolve:' }),
    env.DB.prepare(
      `SELECT service, ok, latency_ms, error, created_at FROM api_status
       WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')
       ORDER BY id DESC LIMIT 64`,
    ).all(),
  ]);

  const resolveStats: Array<{ ora: string; total: number; resolved: number; arany: number }> = [];
  for (const key of resolveKeys.keys.slice(-24)) {
    const raw = await env.META.get(key.name);
    if (!raw) continue;
    try {
      const s = JSON.parse(raw) as { total: number; resolved: number };
      resolveStats.push({ ora: key.name.slice(8), total: s.total, resolved: s.resolved, arany: s.total > 0 ? Math.round((s.resolved / s.total) * 100) : 0 });
    } catch {
      // sérült – átugorjuk
    }
  }

  return {
    uzemido_24h: hb24,
    fetch_24h: fetches.results ?? [],
    feloldas: resolveStats,
    probe: probes.results ?? [],
  };
}
