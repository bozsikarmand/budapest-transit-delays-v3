/**
 * KFG_COLLECTOR belépési pont.
 *
 *  - scheduled(): a multiplexer perc-tickje (cron trigger).
 *  - fetch(): minimális állapot-végpont a healthcheckhez és a
 *    "üzemidő-bizonyítás" alapjához (fázis 4/6 bővíti).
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

    if (url.pathname !== '/') {
      return Response.json({ error: 'Nem található' }, { status: 404 });
    }

    // Legutóbbi heartbeatek és fetch-naplók – a gyűjtő élő bizonyítéka.
    const heartbeats = await env.DB.prepare(
      `SELECT minute_key, beat_ms, tasks, ok, created_at
       FROM heartbeat ORDER BY id DESC LIMIT 5`,
    ).all();

    const fetches = await env.DB.prepare(
      `SELECT feed_type, status_code, feed_timestamp, payload_bytes, result, error, created_at
       FROM fetch_log ORDER BY id DESC LIMIT 12`,
    ).all();

    return Response.json({
      service: 'kesesfigyelo-collector',
      minute: minuteKeyOf(new Date()),
      heartbeats: heartbeats.results ?? [],
      fetches: fetches.results ?? [],
    });
  },
};
