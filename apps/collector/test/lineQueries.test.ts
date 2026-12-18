import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { LINE_DAY_DAYS, LINE_DAYS_SQL, LINE_HOUR_DAYS, LINE_HOURS_SQL, recentDays } from '../src/lineQueries';

const NOW = new Date('2026-12-18T20:30:00Z');
const db = new DatabaseSync(':memory:');

/** Az eredeti, teljes táblát olvasó lekérdezések: az eredménynek ezekkel kell egyeznie. */
const OLD_HOURS = `SELECT day, hour, n, avg, med, p90, max, late, veh, res_n, stops_json
  FROM line_hour WHERE route_id = ?1 ORDER BY day DESC, hour DESC LIMIT 72`;
const OLD_DAYS = `SELECT day, n, avg, med, p90, max, late, veh, res_n
  FROM line_day WHERE route_id = ?1 ORDER BY day DESC LIMIT 30`;

const plan = (sql: string, days: number) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('DAILY', recentDays(NOW, days)) as Array<{ detail: string }>)
    .map((r) => r.detail).join('\n');

beforeAll(() => {
  db.exec(readFileSync(new URL('../../../d1/migrations/0002_aggregates.sql', import.meta.url), 'utf8'));
  for (const t of ['line_hour', 'line_day']) {
    const cols = db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all().map((c) => c.name);
    if (!cols.includes('res_n')) db.exec(`ALTER TABLE ${t} ADD COLUMN res_n INTEGER NOT NULL DEFAULT 0`);
  }
  const hour = db.prepare('INSERT INTO line_hour (day, hour, route_id, n, avg) VALUES (?, ?, ?, ?, ?)');
  const day = db.prepare('INSERT INTO line_day (day, route_id, n) VALUES (?, ?, ?)');
  // a 30 napos megőrzés minden napja; NIGHT éjjel jár, WEEKLY hetente egy órát
  (JSON.parse(recentDays(NOW, 31)) as string[]).forEach((d, i) => {
    for (let h = 0; h < 24; h++) {
      if (i === 0 && h > 19) continue;
      hour.run(d, h, 'DAILY', i * 24 + h, h);
      if (h < 4) hour.run(d, h, 'NIGHT', i, h);
      if (i % 7 === 0 && h === 12) hour.run(d, h, 'WEEKLY', i, h);
    }
    for (const r of ['DAILY', 'NIGHT']) day.run(d, r, i);
    if (i % 7 === 0) day.run(d, 'WEEKLY', i);
  });
});

describe('line page queries', () => {
  it.each(['DAILY', 'NIGHT', 'WEEKLY', 'UNKNOWN'])('return the same rows as a full scan (%s)', (route) => {
    const hours = db.prepare(LINE_HOURS_SQL).all(route, recentDays(NOW, LINE_HOUR_DAYS));
    const days = db.prepare(LINE_DAYS_SQL).all(route, recentDays(NOW, LINE_DAY_DAYS));
    expect(hours).toEqual(db.prepare(OLD_HOURS).all(route));
    expect(days).toEqual(db.prepare(OLD_DAYS).all(route));
    expect(hours).toHaveLength({ DAILY: 72, NIGHT: 72, WEEKLY: 5, UNKNOWN: 0 }[route]!);
  });

  it('use the whole primary key instead of scanning the table', () => {
    const hours = plan(LINE_HOURS_SQL, LINE_HOUR_DAYS);
    expect(hours).toMatch(/SEARCH line_hour .*\(day=\? AND hour=\? AND route_id=\?\)/);
    expect(hours).not.toMatch(/SCAN line_hour/);
    const days = plan(LINE_DAYS_SQL, LINE_DAY_DAYS);
    expect(days).toMatch(/SEARCH line_day .*\(day=\? AND route_id=\?\)/);
    expect(days).not.toMatch(/SCAN line_day/);
    expect(db.prepare(`EXPLAIN QUERY PLAN ${OLD_HOURS}`).all('DAILY').map((r) => r.detail).join()).toMatch(/SCAN line_hour/);
  });
});

describe('recentDays', () => {
  it('starts with today (UTC) and crosses months', () => {
    expect(recentDays(new Date('2027-01-01T00:30:00Z'), 3)).toBe('["2027-01-01","2026-12-31","2026-12-30"]');
  });
});
