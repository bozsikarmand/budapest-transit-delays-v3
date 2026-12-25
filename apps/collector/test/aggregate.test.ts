import { describe, expect, it } from 'vitest';
import { MinuteAccumulator, STOP_SAMPLE, mergeMinuteStops, stopRowsFromAcc, type StopHourAcc } from '../src/aggregate';
import { decodeFeed, type TripUpdateRecord } from '../src/gtfsrt';
import { budapestMidnightUtc, resolveHourWeighted, StaticLookup } from '../src/resolver';
import { fixtureBuffer, fixtureBytes } from './helpers';

const tu = (p: Partial<TripUpdateRecord>): TripUpdateRecord => ({
  tripId: 'T', routeId: 'R', vehicleId: '', startDate: '20261201', delay: 0, stopDelays: () => [], pend: null, ...p,
});

describe('MinuteAccumulator', () => {
  it('computes n / avg / median / p90 / max / late per line', () => {
    const acc = new MinuteAccumulator();
    for (const d of [0, 30, 60, 120, 600, 30, 90, 300, 45, 15]) acc.addTripUpdate(tu({ delay: d }));
    const { lines } = JSON.parse(acc.snapshotJson());
    // rendezve: 0 15 30 30 45 60 90 120 300 600
    expect(lines.R).toEqual({ n: 10, avg: 129, med: 60, p90: 600, max: 600, late: 2, veh: 0 });
    expect(acc.tripUpdateCount).toBe(10);
  });

  it('falls back to the trip_id prefix and drops records without a line', () => {
    const acc = new MinuteAccumulator();
    acc.addTripUpdate(tu({ tripId: '3470_X', routeId: '', delay: 10 }));
    acc.addTripUpdate(tu({ tripId: '', routeId: '', delay: 10 }));
    expect(Object.keys(acc.linesCompact())).toEqual(['3470']);
  });

  it('drops feed delays outside −5 minutes to +3 hours', () => {
    const acc = new MinuteAccumulator();
    const stopDelays = () => [{ stopId: 'S1', delay: 73_750 }];
    for (const delay of [-300, 10_800, -301]) acc.addTripUpdate(tu({ routeId: 'A', delay }));
    acc.addTripUpdate(tu({ routeId: 'A', delay: 10_801, stopDelays }));
    acc.addTripUpdate(tu({ routeId: 'B', delay: 73_750, stopDelays }));
    expect(acc.linesCompact()).toEqual({ A: { n: 2, avg: 5250, med: 10_800, p90: 10_800, max: 10_800, late: 1, veh: 0 } });
    expect(acc.stopsJson()).toEqual({});
    expect(acc.tripUpdateCount).toBe(2);
    expect(acc.pendingList()).toEqual([]);
  });

  it('counts vehicles and keeps vehicle-only lines with n = 0', () => {
    const acc = new MinuteAccumulator();
    acc.addTripUpdate(tu({ routeId: 'A', delay: 20 }));
    const vp = { tripId: '', vehicleId: 'V', lat: 47.5, lon: 19, timestamp: 0 };
    acc.addVehiclePosition({ ...vp, routeId: 'A' });
    acc.addVehiclePosition({ ...vp, routeId: 'B' });
    acc.addVehiclePosition({ ...vp, routeId: 'B' });
    expect(acc.linesCompact()).toEqual({
      A: { n: 1, avg: 20, med: 20, p90: 20, max: 20, late: 0, veh: 1 },
      B: { n: 0, avg: 0, med: 0, p90: 0, max: 0, late: 0, veh: 2 },
    });
    expect(acc.vehicleCount).toBe(3);
  });

  it('queues anchor-less trips for static resolution instead of counting them', () => {
    const acc = new MinuteAccumulator();
    acc.addTripUpdate(tu({ tripId: 'P1', delay: null, pend: { stopSeq: 3, estDep: 1000 } }));
    acc.addTripUpdate(tu({ tripId: 'P2', delay: null, startDate: '', pend: { stopSeq: 3, estDep: 1000 } })); // dátum nélkül nem oldható fel
    expect(acc.tripUpdateCount).toBe(0);
    expect(acc.pendingList()).toEqual([{ t: 'P1', r: 'R', d: '20261201', s: 3, e: 1000, w: 1 }]);
  });

  it('samples the stops of every 8th vehicle, late or not, and drops implausible delays', () => {
    const acc = new MinuteAccumulator(1);
    for (let i = 0; i < 2 * STOP_SAMPLE; i++) {
      const late = i === 1;
      acc.addTripUpdate(tu({ delay: late ? 120 : 0, stopDelays: () => [{ stopId: 'S0', delay: late ? 1000 : -i }, { stopId: 'S1', delay: 73_750 }] }));
    }
    // az 1. és a 9. indexű jármű; az utóbbi pontos, mégis számít
    expect(acc.stopsJson().R).toEqual([{ stop: 'S0', sum: 991, n: 2 }]);
  });

  it('puts the raw delays into the digest only', () => {
    const acc = new MinuteAccumulator();
    acc.addTripUpdate(tu({ delay: 40 }));
    acc.addTripUpdate(tu({ delay: 20 }));
    expect(acc.linesDigest().R.d).toEqual([40, 20]);
    expect(acc.snapshotJson()).not.toContain('"d"');
  });

  it('truncates alerts to 20 entries, 10 routes and 120 characters', () => {
    const acc = new MinuteAccumulator();
    for (let i = 0; i < 25; i++) acc.addAlert({ routes: Array.from({ length: 12 }, (_, j) => `R${j}`), header: 'x'.repeat(200), description: '' });
    const { alerts } = JSON.parse(acc.snapshotJson());
    expect(alerts).toHaveLength(20);
    expect(alerts[0].r).toHaveLength(10);
    expect(alerts[0].h).toHaveLength(120);
    expect(acc.alertCount).toBe(25);
  });
});

describe('one collector minute from the committed samples', () => {
  it('decode → aggregate → static resolution', () => {
    const acc = new MinuteAccumulator();
    decodeFeed(fixtureBytes('rt/trip_updates.pb'), { onTripUpdate: (r) => acc.addTripUpdate(r) });
    decodeFeed(fixtureBytes('rt/vehicle_positions.pb'), { onVehiclePosition: (r) => acc.addVehiclePosition(r) });
    decodeFeed(fixtureBytes('rt/alerts.pb'), { onAlert: (r) => acc.addAlert(r) });

    const { lines, alerts } = JSON.parse(acc.snapshotJson());
    expect(lines).toEqual({
      '1005': { n: 3, avg: 98, med: 107, p90: 133, max: 133, late: 0, veh: 6 },
      '3010': { n: 3, avg: 12, med: 0, p90: 37, max: 37, late: 0, veh: 6 },
      '3470': { n: 3, avg: 92, med: 22, p90: 246, max: 246, late: 0, veh: 6 },
      '4780': { n: 3, avg: 131, med: 86, p90: 230, max: 230, late: 0, veh: 6 },
    });
    expect(alerts).toHaveLength(3);

    // a horgony nélküli 8 járat a mini KFG2 artifactből oldódik fel
    const lookup = StaticLookup.parse(fixtureBuffer('static/stop_times_20261201.bin'));
    const res = resolveHourWeighted(lookup, acc.pendingList(), budapestMidnightUtc('20261201'));
    expect(res.failedW).toBe(0);
    const n = Object.values(res.byRoute).reduce((s, a) => s + a.n, 0);
    expect(n).toBe(8);
    expect(res.byRoute['4780']).toMatchObject({ n: 2, sum: 42, max: 35, late: 0 });
  });
});

describe('stop_hour_acc merge', () => {
  it('sums (route, stop) pairs across minutes like the hourly SQL GROUP BY', () => {
    const minutes: Array<Record<string, Array<{ stop: string; sum: number; n: number }>>> = [
      { R1: [{ stop: 'A', sum: 120, n: 1 }, { stop: 'B', sum: 60, n: 1 }], R2: [{ stop: 'A', sum: 300, n: 2 }] },
      { R1: [{ stop: 'A', sum: 180, n: 2 }] },
      { R2: [{ stop: 'C', sum: 90, n: 1 }, { stop: 'A', sum: 30, n: 1 }] },
    ];
    let acc: StopHourAcc = {};
    for (const m of minutes) {
      mergeMinuteStops(acc, m);
      acc = JSON.parse(JSON.stringify(acc)); // a D1-be írás/visszaolvasás körút
    }
    const rows = stopRowsFromAcc(acc).sort((a, b) => (a.route + a.stop).localeCompare(b.route + b.stop));
    expect(rows).toEqual([
      { route: 'R1', stop: 'A', sum: 300, n: 3 },
      { route: 'R1', stop: 'B', sum: 60, n: 1 },
      { route: 'R2', stop: 'A', sum: 330, n: 3 },
      { route: 'R2', stop: 'C', sum: 90, n: 1 },
    ]);
  });

  it('accepts the MinuteAccumulator stopsJson output', () => {
    const acc = new MinuteAccumulator(0);
    acc.addTripUpdate(tu({ routeId: 'R', delay: 120, stopDelays: () => [{ stopId: 'S1', delay: 120 }] }));
    const hour: StopHourAcc = {};
    mergeMinuteStops(hour, acc.stopsJson());
    mergeMinuteStops(hour, acc.stopsJson());
    expect(stopRowsFromAcc(hour)).toEqual([{ route: 'R', stop: 'S1', sum: 240, n: 2 }]);
  });
});
