/**
 * A járatoldal (/api/line) lekérdezései.
 *
 * A line_hour kulcsa (day, hour, route_id), a line_day-é (day, route_id), ezért
 * a puszta `WHERE route_id = ?` az egész táblát végigolvassa: oldalanként ~55 ezer
 * sor a D1 napi 5 milliós olvasási keretéből. A napok (és órák) felsorolásával a
 * meglévő kulcs is használható. Új index nem kell: minden sora írásnak számítana.
 */

/** A line_hour 30 napig él (lásd a digest takarítását), plusz a mai nap és egy nap ráhagyás. */
export const LINE_HOUR_DAYS = 32;
/** A legfeljebb 30 napi sort ennyi napra visszamenőleg keressük. */
export const LINE_DAY_DAYS = 60;

const HOURS = Array.from({ length: 24 }, (_, h) => h).join(',');

/** ?1 = route_id, ?2 = napok JSON-tömbje (recentDays) */
export const LINE_HOURS_SQL = `
SELECT day, hour, n, avg, med, p90, max, late, veh, res_n, stops_json
FROM line_hour
WHERE day IN (SELECT value FROM json_each(?2)) AND hour IN (${HOURS}) AND route_id = ?1
ORDER BY day DESC, hour DESC LIMIT 72`;

/** ?1 = route_id, ?2 = napok JSON-tömbje (recentDays) */
export const LINE_DAYS_SQL = `
SELECT day, n, avg, med, p90, max, late, veh, res_n
FROM line_day
WHERE day IN (SELECT value FROM json_each(?2)) AND route_id = ?1
ORDER BY day DESC LIMIT 30`;

/** Az utolsó `count` UTC-nap JSON-tömbként, a maival kezdve. */
export function recentDays(now: Date, count: number): string {
  const days = Array.from({ length: count }, (_, i) => new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10));
  return JSON.stringify(days);
}
