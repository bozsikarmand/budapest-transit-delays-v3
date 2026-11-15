/**
 * Ütemező-multiplexer.
 *
 * Free tieren account-onként max 5 cron trigger áll rendelkezésre, ezért
 * EGY perc-tick fut és belül dönti el, mely feladatok esedékesek
 * (minuteIndex % everyMin == offset). Így az összes logikai ütemezésünk
 * 1 triggerből fut a végtelenségig.
 */

import { RT_FEEDS } from './feeds';
import type { Env } from './env';
import { fetchRtFeed, type FetchLogEntry } from './fetcher';

interface TaskContext {
  env: Env;
  minuteIndex: number; // epoch-perc sorszáma
  minuteKey: string; // 'YYYY-MM-DD HH:MM' (UTC)
  logs: FetchLogEntry[];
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

/** Percenkénti gyűjtés: 3 feed letöltése párhuzamosan + napló + heartbeat. */
async function taskCollect(ctx: TaskContext): Promise<void> {
  const results = await Promise.all(RT_FEEDS.map((feed) => fetchRtFeed(ctx.env, feed)));
  ctx.logs.push(...results);

  const statements: D1PreparedStatement[] = results.map((r) =>
    ctx.env.DB.prepare(
      `INSERT INTO fetch_log (feed_type, status_code, feed_timestamp, payload_bytes, result, error)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(r.feed_type, r.status_code, r.feed_timestamp, r.payload_bytes, r.result, r.error),
  );

  statements.push(
    ctx.env.DB.prepare(
      `INSERT INTO heartbeat (minute_key, beat_ms, tasks, ok)
       VALUES (?, ?, ?, ?)`,
    ).bind(
      ctx.minuteKey,
      Date.now(),
      JSON.stringify({ collect: true, feeds: results.map((r) => r.result) }),
      results.every((r) => r.result !== 'ERROR') ? 1 : 0,
    ),
  );

  // Egyetlen batch = egyetlen kör, ~4 sor (indexszel ~8 írt sor) percenként.
  try {
    await ctx.env.DB.batch(statements);
  } catch (e) {
    // A napló elveszhet, de a nyers KV-ban az adat megvan – a watchdog pótolja.
    console.error(`[kfg] D1 batch hiba (${ctx.minuteKey}):`, e);
  }
}

/**
 * A feladat-regiszter. A későbbi fázisok itt kapnak helyet:
 *   probe   (15 perc) – API-egészség: BKK/Groq/ntfy/open-meteo        [fázis 5]
 *   rollups (60 perc) – line_hour / line_day levezetés               [fázis 2]
 *   digest  (naponta) – napi összefoglaló + ntfy push                [fázis 5]
 */
const TASKS: readonly Task[] = [
  { name: 'collect', everyMin: 1, offset: 0, run: taskCollect },
];

export async function runScheduled(env: Env): Promise<void> {
  const now = new Date();
  const minuteIndex = Math.floor(now.getTime() / 60_000);
  const ctx: TaskContext = { env, minuteIndex, minuteKey: minuteKeyOf(now), logs: [] };

  const due = TASKS.filter((t) => minuteIndex % t.everyMin === t.offset);
  for (const task of due) {
    try {
      await task.run(ctx);
    } catch (e) {
      // Egy hibás feladat nem viheti el a többit; a watchdog pótolja.
      console.error(`[kfg] "${task.name}" feladat hibázott:`, e);
    }
  }

  if (due.length === 0) {
    console.log(`[kfg] ${ctx.minuteKey} – nincs esedékes feladat`);
  }
}
