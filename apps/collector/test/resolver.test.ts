import { describe, expect, it } from 'vitest';
import { budapestMidnightUtc, resolveHour, resolveHourWeighted, StaticLookup, type PendEntry } from '../src/resolver';
import { fixtureBuffer, fixtureText } from './helpers';

const utc = (y: number, m: number, d: number, h = 0): number => Date.UTC(y, m - 1, d, h) / 1000;

describe('budapestMidnightUtc', () => {
  it('uses UTC+1 in winter and UTC+2 in summer', () => {
    expect(budapestMidnightUtc('20261201')).toBe(utc(2026, 11, 30, 23));
    expect(budapestMidnightUtc('20260701')).toBe(utc(2026, 6, 30, 22));
  });

  it('follows the GTFS "noon minus 12 h" rule on DST change days (2026-03-29, 2026-10-25)', () => {
    // a szolgáltatási nap déli órájának offsetje számít
    expect(budapestMidnightUtc('20260328')).toBe(utc(2026, 3, 27, 23));
    expect(budapestMidnightUtc('20260329')).toBe(utc(2026, 3, 28, 22));
    expect(budapestMidnightUtc('20261024')).toBe(utc(2026, 10, 23, 22));
    expect(budapestMidnightUtc('20261025')).toBe(utc(2026, 10, 24, 23));
  });
});

/** fixtures/gtfs-mini/stop_times.txt → trip → [(seq, secs)] */
function miniSchedule(): Map<string, Array<[number, number]>> {
  const out = new Map<string, Array<[number, number]>>();
  const [, ...rows] = fixtureText('gtfs-mini/stop_times.txt').trim().split('\n');
  for (const row of rows) {
    const [trip, , , dep, seq] = row.split(',');
    const [h, m, s] = dep.split(':').map(Number);
    const arr = out.get(trip) ?? [];
    arr.push([Number(seq), h * 3600 + m * 60 + s]);
    out.set(trip, arr);
  }
  return out;
}

describe('StaticLookup (KFG2 artifact built from fixtures/gtfs-mini)', () => {
  const lookup = StaticLookup.parse(fixtureBuffer('static/stop_times_20261201.bin'));
  const schedule = miniSchedule();

  it('indexes every trip of the mini GTFS', () => {
    expect(lookup.tripCount()).toBe(schedule.size);
    expect(lookup.tripCount()).toBe(20);
  });

  it('returns the scheduled departure for every (trip, stop_sequence) in stop_times.txt', () => {
    let checked = 0;
    for (const [trip, rows] of schedule) {
      for (const [seq, secs] of rows) {
        expect(lookup.scheduledSecs(trip, seq)).toBe(secs);
        checked++;
      }
    }
    expect(checked).toBe(340);
  });

  it('uses the first stop when the sequence is unknown, the nearest lower one for gaps', () => {
    const [trip, rows] = [...schedule][0];
    expect(lookup.scheduledSecs(trip, null)).toBe(rows[0][1]);
    const last = rows[rows.length - 1];
    expect(lookup.scheduledSecs(trip, last[0] + 50)).toBe(last[1]);
    expect(lookup.scheduledSecs(trip, rows[0][0] - 1)).toBeNull(); // nincs alatta megálló
  });

  it('returns null for an unknown trip', () => {
    expect(lookup.scheduledSecs('NO_SUCH_TRIP', 1)).toBeNull();
  });

  it('rejects an unknown magic', () => {
    expect(() => StaticLookup.parse(new Uint8Array(32).buffer)).toThrow(/magic/);
  });
});

/** Legacy KFG1 artifact: id-rendezett index, bucket nélkül. */
function buildKfg1(trips: Record<string, Array<[number, number]>>): ArrayBuffer {
  const enc = new TextEncoder();
  const ids = Object.keys(trips).sort();
  const index: number[] = [];
  const data: number[] = [];
  const u16 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff];
  const u32 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
  for (const id of ids) {
    const b = enc.encode(id);
    index.push(b.length, ...b, ...u16(0), ...u16(trips[id].length), ...u32(data.length));
    for (const [seq, secs] of trips[id]) data.push(...u32(secs), ...u16(seq));
  }
  const headerLen = 25;
  const header = [...enc.encode('KFG1'), 1, ...u32(ids.length), ...u32(0), ...u32(headerLen), ...u32(headerLen + index.length), ...u32(0)];
  return new Uint8Array([...header, ...index, ...data]).buffer;
}

describe('StaticLookup (legacy KFG1)', () => {
  it('finds trips by binary search', () => {
    const lookup = StaticLookup.parse(buildKfg1({ A: [[1, 100]], B: [[1, 200], [3, 260]], C: [[2, 300]] }));
    expect(lookup.tripCount()).toBe(3);
    expect(lookup.scheduledSecs('B', 3)).toBe(260);
    expect(lookup.scheduledSecs('B', 2)).toBe(200);
    expect(lookup.scheduledSecs('C', 2)).toBe(300);
    expect(lookup.scheduledSecs('D', 1)).toBeNull();
  });
});

describe('delay resolution', () => {
  const lookup = StaticLookup.parse(fixtureBuffer('static/stop_times_20261201.bin'));
  const midnight = budapestMidnightUtc('20261201');
  const [trip, rows] = [...miniSchedule()][0];
  const [seq, secs] = rows[1];
  const at = (delay: number): number => midnight + secs + delay;

  it('resolveHour: delay = estimated − (service-day midnight + scheduled)', () => {
    const entries: PendEntry[] = [
      { t: trip, r: 'R', d: '20261201', s: seq, e: at(120) },
      { t: trip, r: 'R', d: '20261201', s: seq, e: at(-600) }, // -10 perc: sávon kívül
      { t: trip, r: 'R', d: '20261201', s: seq, e: at(4 * 3600) }, // +4 óra: sávon kívül
      { t: 'UNKNOWN', r: 'R', d: '20261201', s: 1, e: at(0) },
    ];
    const res = resolveHour(lookup, entries, budapestMidnightUtc);
    expect(res.delays).toEqual([{ route: 'R', delay: 120 }]);
    expect(res.failed).toBe(3);
    expect(res.byDate).toEqual({ '20261201': 4 });
  });

  it('resolveHourWeighted: per-route weighted sum, max and late count (>= 300 s)', () => {
    const res = resolveHourWeighted(lookup, [
      { t: trip, r: 'R', s: seq, e: at(60), w: 2 },
      { t: trip, r: 'R', s: seq, e: at(420), w: 1 },
      { t: trip, r: 'Q', s: seq, e: at(0), w: 1 },
      { t: 'UNKNOWN', r: 'R', s: 1, e: at(0), w: 5 },
    ], midnight);
    expect(res.byRoute.R).toEqual({ n: 3, sum: 60 * 2 + 420, max: 420, late: 1, d: [60, 60, 420] });
    expect(res.byRoute.Q).toEqual({ n: 1, sum: 0, max: 0, late: 0, d: [0] });
    expect(res.failedW).toBe(5);
  });
});
