/**
 * KFG_COLLECTOR belépési pont.
 *
 *  - scheduled(): a multiplexer perc-tickje (cron trigger).
 *  - fetch():  /            – minimális élő státusz-oldal (HTML)
 *             /api/status  – ugyanaz JSON-ben
 *             /healthz     – egészségügyi ping
 */

import type { Env } from './env';
import { minuteKeyOf, runScheduled } from './multiplexer';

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

    if (url.pathname === '/healthz') {
      return Response.json({ ok: true, service: 'kesesfigyelo-collector', time: new Date().toISOString() });
    }

    if (url.pathname !== '/' && url.pathname !== '/api/status') {
      return Response.json({ error: 'Nem található' }, { status: 404 });
    }

    // Legutóbbi heartbeatek + az elmúlt óra naplója + legfrissebb perc-doboz
    const [hb, fetches, minute] = await Promise.all([
      env.DB.prepare(
        `SELECT minute_key, beat_ms, tasks, ok FROM heartbeat ORDER BY id DESC LIMIT 90`,
      ).all<{ minute_key: string; beat_ms: number; tasks: string; ok: number }>(),
      env.DB.prepare(
        `SELECT feed_type, status_code, result, error, created_at FROM fetch_log
         ORDER BY id DESC LIMIT 12`,
      ).all(),
      env.DB.prepare(
        `SELECT minute_key, tu, vp, lines_json FROM minute_compact ORDER BY minute_key DESC LIMIT 1`,
      ).first<{ minute_key: string; tu: number; vp: number; lines_json: string }>(),
    ]);

    const heartbeats = hb.results ?? [];
    const okCount = heartbeats.filter((h) => h.ok === 1).length;
    let topLines: Array<{ route: string; med: number; n: number }> = [];
    let alerts: Array<{ r: string[]; h: string }> = [];
    if (minute) {
      try {
        const parsed = JSON.parse(minute.lines_json) as {
          lines: Record<string, { n: number; med: number }>;
          alerts: Array<{ r: string[]; h: string }>;
        };
        topLines = Object.entries(parsed.lines)
          .filter(([, s]) => s.n > 0)
          .map(([route, s]) => ({ route, med: s.med, n: s.n }))
          .sort((a, b) => b.med - a.med)
          .slice(0, 10);
        alerts = parsed.alerts ?? [];
      } catch {
        // sérült lines_json – üres marad
      }
    }

    const status = {
      service: 'kesesfigyelo-collector',
      minute: minuteKeyOf(new Date()),
      uptime: {
        percek: heartbeats.length,
        ok: okCount,
        arany: heartbeats.length > 0 ? Math.round((okCount / heartbeats.length) * 100) : null,
      },
      legutobbi_perc: minute
        ? { minute_key: minute.minute_key, trip_update: minute.tu, jarmu: minute.vp }
        : null,
      top_kesett_vonalak: topLines,
      riasztasok: alerts,
      fetches: (fetches.results ?? []).slice(0, 6),
    };

    if (url.pathname === '/api/status') {
      return Response.json(status);
    }

    const esc = (s: unknown): string =>
      String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

    const keslesek = topLines
      .map(
        (l) =>
          `<tr><td>${esc(l.route)}</td><td class="${l.med >= 300 ? 'rossz' : l.med >= 60 ? 'közepes' : ''}">${l.med} mp</td><td>${l.n} jármű</td></tr>`,
      )
      .join('');

    const html = `<!doctype html>
<html lang="hu">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>Késésfigyelő v3 – gyűjtő státusz</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0d1117; color: #e6edf3; max-width: 760px; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1rem; color: #8b949e; margin-top: 2rem; }
  table { border-collapse: collapse; width: 100%; }
  td, th { padding: .35rem .6rem; border-bottom: 1px solid #21262d; text-align: left; font-size: .95rem; }
  .rossz { color: #f85149; font-weight: 600; } .közepes { color: #d29922; }
  .kartya { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: .8rem 1rem; margin: .5rem 0; }
  .szam { font-size: 1.6rem; font-weight: 700; }
  .sor { display: flex; gap: 1rem; flex-wrap: wrap; }
  .kis { color: #8b949e; font-size: .85rem; }
  a { color: #58a6ff; }
</style>
</head>
<body>
<h1>🚍 Késésfigyelő v3 – gyűjtő státusz</h1>
<p class="kis">Percenkénti BKK GTFS-RT gyűjtő a Cloudflare free tieren. A teljes 9 oldalas felület a fázis 4-ben érkezik. Frissül 30 mp-ként.</p>

<div class="sor">
  <div class="kartya"><div class="szam">${status.uptime.arany ?? '–'}%</div><div class="kis">üzemidő (utolsó ${status.uptime.percek} perc)</div></div>
  <div class="kartya"><div class="szam">${esc(status.legutobbi_perc?.minute_key ?? '–')}</div><div class="kis">legutóbbi perc · ${esc(status.legutobbi_perc?.trip_update ?? 0)} trip update · ${esc(status.legutobbi_perc?.jarmu ?? 0)} jármű</div></div>
</div>

<h2>Legkésőbb lévő vonalak (legutóbbi perc)</h2>
<table><tr><th>vonal</th><th>medián késés</th><th>minta</th></tr>${keslesek || '<tr><td colspan="3" class="kis">nincs adat</td></tr>'}</table>

<h2>Aktív riasztások a feedben</h2>
${alerts.length > 0
  ? `<ul>${alerts.map((a) => `<li>${esc(a.h)} <span class="kis">(${(a.r ?? []).map(esc).join(', ')})</span></li>`).join('')}</ul>`
  : '<p class="kis">nincs riasztás (vagy a perc DUPLICATE volt – a riasztás-tábla a fázis 5-ben jön)</p>'}

<h2>Gépi végpontok</h2>
<p class="kis"><a href="/api/status">/api/status</a> (JSON) · <a href="/healthz">/healthz</a></p>
</body>
</html>`;

    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
};
