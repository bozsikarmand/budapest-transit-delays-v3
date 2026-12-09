import { describe, expect, it } from 'vitest';
import {
  decodeFeed,
  resolveRouteId,
  type AlertRecord,
  type TripUpdateRecord,
  type VehiclePositionRecord,
} from '../src/gtfsrt';
import { bf, cat, entity, feed, ff, fixtureBytes, stu, tripDesc, tripUpdate, vf } from './helpers';

const T0 = 1_796_116_800; // 2026-12-01 09:20 UTC

function tripUpdates(payload: Uint8Array, opts = {}): TripUpdateRecord[] {
  const out: TripUpdateRecord[] = [];
  decodeFeed(payload, { onTripUpdate: (r) => out.push(r) }, opts);
  return out;
}

describe('TripUpdate decoding (synthetic)', () => {
  it('derives the vehicle delay from realcity anchors (field 1006) as the median', () => {
    const tu = tripUpdate('T1', 'R1', [
      stu(1, 'S1', T0 + 30, T0), // +30 s
      stu(2, 'S2', T0 + 400, T0 + 300), // +100 s
      stu(3, 'S3', T0 + 900, T0 + 600), // +300 s
    ], 'BUS42');
    const [rec] = tripUpdates(feed(T0, entity('e1', 'tu', tu)));
    expect(rec).toMatchObject({ tripId: 'T1', routeId: 'R1', vehicleId: 'BUS42', startDate: '20261201', delay: 100, pend: null });
    // a késés >= 60 mp, így a megállónkénti késések is jönnek
    expect(rec.stopDelays).toEqual([
      { stopId: 'S1', delay: 30 },
      { stopId: 'S2', delay: 100 },
      { stopId: 'S3', delay: 300 },
    ]);
  });

  it('omits per-stop delays for an on-time vehicle (< 60 s)', () => {
    const tu = tripUpdate('T1', 'R1', [stu(1, 'S1', T0 + 10, T0)]);
    const [rec] = tripUpdates(feed(T0, entity('e1', 'tu', tu)));
    expect(rec.delay).toBe(10);
    expect(rec.stopDelays).toEqual([]);
  });

  it('marks trips without anchors as pending static resolution (first STU)', () => {
    const tu = tripUpdate('T2', 'R1', [stu(4, 'S4', T0 + 120), stu(5, 'S5', T0 + 240)]);
    const [rec] = tripUpdates(feed(T0, entity('e1', 'tu', tu)));
    expect(rec.delay).toBeNull();
    expect(rec.pend).toEqual({ stopSeq: 4, estDep: T0 + 120 });
  });

  it('drops a trip update with no usable stop time', () => {
    const tu = cat(tripDesc('T3', 'R1'));
    expect(tripUpdates(feed(T0, entity('e1', 'tu', tu)))).toEqual([]);
  });

  it('falls back to the arrival time when there is no departure event', () => {
    const arrOnly = cat(vf(1, 1), bf(2, vf(2, T0 + 90)), bf(4, 'S1'), bf(1006, bf(1, vf(2, T0))));
    const tu = cat(tripDesc('T4', 'R1'), bf(2, arrOnly));
    expect(tripUpdates(feed(T0, entity('e1', 'tu', tu)))[0].delay).toBe(90);
  });
});

describe('VehiclePosition and Alert decoding (synthetic)', () => {
  it('reads trip, float32 position, timestamp and vehicle id', () => {
    const vp = cat(
      bf(1, cat(bf(1, 'T1'), bf(5, 'R9'))),
      bf(2, cat(ff(1, 47.4979), ff(2, 19.0402))),
      vf(5, T0),
      bf(8, bf(1, 'V7')),
    );
    const out: VehiclePositionRecord[] = [];
    decodeFeed(feed(T0, entity('v1', 'vp', vp)), { onVehiclePosition: (r) => out.push(r) });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ tripId: 'T1', routeId: 'R9', vehicleId: 'V7', timestamp: T0 });
    expect(out[0].lat).toBeCloseTo(47.4979, 4);
    expect(out[0].lon).toBeCloseTo(19.0402, 4);
  });

  it('skips a vehicle without position', () => {
    const vp = cat(bf(1, bf(1, 'T1')), vf(5, T0));
    const out: VehiclePositionRecord[] = [];
    decodeFeed(feed(T0, entity('v1', 'vp', vp)), { onVehiclePosition: (r) => out.push(r) });
    expect(out).toEqual([]);
  });

  it('prefers the Hungarian translation and collects informed routes', () => {
    const tr = (text: string, lang: string): Uint8Array => bf(1, cat(bf(1, text), bf(2, lang)));
    const alert = cat(
      bf(5, bf(2, '3470')),
      bf(5, bf(5, 'STOP1')), // csak megálló – nincs route
      bf(10, cat(tr('Tram 47 diverted', 'en'), tr('A 47-es villamos terelve', 'hu'))),
      bf(11, tr('Only English description', 'en')),
    );
    const out: AlertRecord[] = [];
    decodeFeed(feed(T0, entity('a1', 'alert', alert)), { onAlert: (r) => out.push(r) });
    expect(out).toEqual([{ routes: ['3470'], header: 'A 47-es villamos terelve', description: 'Only English description' }]);
  });

  it('lists each informed route once (BKK repeats it per stop)', () => {
    const perStop = (route: string, stop: string): Uint8Array => bf(5, cat(bf(2, route), bf(5, stop)));
    const alert = cat(perStop('1530', 'S1'), perStop('1530', 'S2'), perStop('0880', 'S3'), perStop('1530', 'S4'),
      bf(10, bf(1, cat(bf(1, 'Terelés'), bf(2, 'hu')))));
    const out: AlertRecord[] = [];
    decodeFeed(feed(T0, entity('a1', 'alert', alert)), { onAlert: (r) => out.push(r) });
    expect(out[0].routes).toEqual(['1530', '0880']);
  });
});

describe('decodeFeed control flow', () => {
  const many = feed(
    T0,
    ...Array.from({ length: 10 }, (_, i) => entity(`e${i}`, 'tu', tripUpdate(`T${i}`, 'R', [stu(1, 'S', T0 + i, T0)]))),
  );

  it('decodes every entity by default', () => {
    const res = decodeFeed(many, {});
    expect(res).toMatchObject({ done: true, entities: 10, decoded: 10, pos: many.length });
  });

  it('rotating sample: only index % mod === phase is decoded, all phases cover the feed', () => {
    const seen = new Set<string>();
    for (let phase = 0; phase < 3; phase++) {
      const recs = tripUpdates(many, { sample: { mod: 3, phase } });
      expect(recs.length).toBe(phase === 0 ? 4 : 3);
      for (const r of recs) {
        expect(Number(r.tripId.slice(1)) % 3).toBe(phase);
        seen.add(r.tripId);
      }
    }
    expect(seen.size).toBe(10);
  });

  it('stops cleanly on a truncated payload instead of throwing', () => {
    const cut = many.subarray(0, many.length - 5);
    const res = decodeFeed(cut, {});
    expect(res.entities).toBe(9);
    expect(res.done).toBe(true);
  });

  it('ignores callbacks that are not registered for the entity type', () => {
    const recs: unknown[] = [];
    decodeFeed(many, { onVehiclePosition: (r) => recs.push(r), onAlert: (r) => recs.push(r) });
    expect(recs).toEqual([]);
  });
});

describe('resolveRouteId', () => {
  it('uses route_id, else the trip_id prefix', () => {
    expect(resolveRouteId('X_1', '3010')).toBe('3010');
    expect(resolveRouteId('3470_ABC', '')).toBe('3470');
    expect(resolveRouteId('NOPREFIX', '')).toBe('NOPREFIX');
  });
});

describe('committed BKK samples (fixtures/rt)', () => {
  it('TripUpdates: 20 entities, 12 with realcity anchors, 8 pending static resolution', () => {
    const recs = tripUpdates(fixtureBytes('rt/trip_updates.pb'));
    expect(recs).toHaveLength(20);
    expect(new Set(recs.map((r) => r.routeId))).toEqual(new Set(['3010', '3470', '1005', '4780']));
    expect(recs.filter((r) => r.delay !== null)).toHaveLength(12);
    expect(recs.filter((r) => r.pend !== null)).toHaveLength(8);
    expect(recs.every((r) => r.startDate === '20261201')).toBe(true);
    const d = recs.find((r) => r.tripId === 'D26927137')!;
    expect(d.delay).toBe(246);
    expect(d.stopDelays).toHaveLength(6);
  });

  it('VehiclePositions: 24 vehicles inside Budapest', () => {
    const out: VehiclePositionRecord[] = [];
    decodeFeed(fixtureBytes('rt/vehicle_positions.pb'), { onVehiclePosition: (r) => out.push(r) });
    expect(out).toHaveLength(24);
    for (const v of out) {
      expect(v.lat).toBeGreaterThan(47.3);
      expect(v.lat).toBeLessThan(47.7);
      expect(v.lon).toBeGreaterThan(18.9);
      expect(v.lon).toBeLessThan(19.4);
    }
  });

  it('Alerts: 3 alerts with Hungarian headers', () => {
    const out: AlertRecord[] = [];
    decodeFeed(fixtureBytes('rt/alerts.pb'), { onAlert: (r) => out.push(r) });
    expect(out).toHaveLength(3);
    expect(out.flatMap((a) => a.routes)).toContain('3470');
    expect(out.every((a) => a.header.length > 0)).toBe(true);
  });
});
