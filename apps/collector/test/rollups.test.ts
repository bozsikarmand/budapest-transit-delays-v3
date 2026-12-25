import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { LINE_DAY_SQL, runRollupsFor } from '../src/multiplexer';

const MIGRATIONS = new URL('../../../d1/migrations/', import.meta.url);
let db: DatabaseSync;

/** A D1-kötés itt használt része a node:sqlite fölött. */
function fakeEnv(): Env {
  const prepare = (sql: string) => {
    const make = (args: SQLInputValue[]) => ({
      bind: (...a: SQLInputValue[]) => make(a),
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => ({ meta: db.prepare(sql).run(...args) }),
    });
    return make([]);
  };
  return { DB: { prepare, batch: (s: Array<{ run(): unknown }>) => Promise.all(s.map((x) => x.run())) } } as unknown as Env;
}

const digest = (minute: string, lines: unknown, resolved: object | null = null) =>
  db.prepare('INSERT INTO minute_digests (minute_key, lines_json, resolved_json) VALUES (?, ?, ?)').run(
    minute, JSON.stringify({ lines }), resolved && JSON.stringify({ routes: resolved, failed: 0 }),
  );
const line = (d: number[]) => {
  const s = [...d].sort((a, b) => a - b);
  return {
    n: d.length, avg: Math.round(d.reduce((a, b) => a + b, 0) / (d.length || 1)), med: s[Math.floor(d.length / 2)] ?? 0,
    p90: s[Math.floor(d.length * 0.9)] ?? 0, max: s.at(-1) ?? 0, late: d.filter((x) => x >= 300).length, veh: 1,
  };
};
const hourRow = (route: string) => db.prepare('SELECT * FROM line_hour WHERE route_id = ?').get(route)!;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIGRATIONS).sort()) db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
});

describe('hourly rollup', () => {
  it('takes the median and p90 from every observation of the hour', async () => {
    // tíz perc: kilencben [10, 20], egyben [900, 1000]; a percek p90-einek maximuma 1000 lenne
    for (let m = 0; m < 9; m++) digest(`2026-12-20 10:0${m}`, { R: { ...line([10, 20]), d: [10, 20] } });
    digest('2026-12-20 10:09', { R: { ...line([900, 1000]), d: [900, 1000] } },
      { R: { n: 5, sum: 150, max: 30, late: 0, d: [30, 30, 30, 30, 30] } });
    await runRollupsFor(fakeEnv(), '2026-12-20', 10);
    // 25 megfigyelés: 9×10, 9×20, 5×30, 900, 1000
    expect(hourRow('R')).toMatchObject({ n: 25, med: 20, p90: 30, max: 1000, late: 2, res_n: 5 });
  });

  it('does not count minutes without observations as zero delay', async () => {
    digest('2026-12-20 10:00', { R: line([]), V: line([]) });
    digest('2026-12-20 10:01', { R: line([]), V: line([]) });
    digest('2026-12-20 10:02', { R: { ...line([80]), d: [80] }, V: line([]) });
    await runRollupsFor(fakeEnv(), '2026-12-20', 10);
    expect(hourRow('R')).toMatchObject({ n: 1, med: 80, p90: 80 });
    expect(db.prepare('SELECT med FROM network_hour').get()).toEqual({ med: 80 }); // a V vonalnak nincs adata
  });

  it('falls back to the per-minute figures for digests without raw delays', async () => {
    digest('2026-12-20 10:00', { R: line([10, 50]) });
    digest('2026-12-20 10:01', { R: line([10, 70]) });
    await runRollupsFor(fakeEnv(), '2026-12-20', 10);
    expect(hourRow('R')).toMatchObject({ n: 4, med: 70, p90: 70 });
  });
});

describe('daily rollup', () => {
  it('weights p90 by observations and ignores empty hours in the median', () => {
    const ins = db.prepare('INSERT INTO line_hour (day, hour, route_id, n, avg, med, p90) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run('2026-12-20', 1, 'R', 0, 0, 0, 0);
    ins.run('2026-12-20', 2, 'R', 0, 0, 0, 0);
    ins.run('2026-12-20', 10, 'R', 90, 30, 40, 100);
    ins.run('2026-12-20', 11, 'R', 10, 30, 60, 1100);
    db.prepare(LINE_DAY_SQL).run('2026-12-20');
    expect(db.prepare('SELECT n, med, p90 FROM line_day').get()).toEqual({ n: 100, med: 60, p90: 200 });
  });
});
