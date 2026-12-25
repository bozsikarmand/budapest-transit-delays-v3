/**
 * Perc-aggregáló – a GTFS-RT rekordokból percdobozt épít.
 *
 * Kimenet (minute_compact sor):
 *  - lines: vonalanként {n, avg, med, p90, max, late} járműkésés-mutatók
 *  - vehicles: járműpozíciók száma vonalanként (VP feedből)
 *  - alerts: riasztások (route lista + magyar fejléc)
 *
 * Órai megálló-toplista: line_hour.stops_json alapja. A járművek véletlen
 * negyedének (STOP_SAMPLE) minden megállója számít, késéstől függetlenül: ha csak a késők vagy csak a perc legrosszabb megállói
 * maradnának meg, a megállóátlag felfelé torzulna.
 */

import { isPlausibleDelay, resolveRouteId, type AlertRecord, type TripUpdateRecord, type VehiclePositionRecord } from './gtfsrt';

/**
 * Percenként minden ennyiedik jármű megállóit gyűjtjük. Az összes jármű
 * ~110 KB/perc lenne (éles mérés, 2026-12-25), ami a 10 ms-os CPU-keretet
 * veszélyezteti. A kezdőpont percenként véletlen, így a minta nem torzít.
 */
export const STOP_SAMPLE = 4;

/** Medián és 90. percentilis a nyers késésekből. */
export function percentiles(delays: number[]): { med: number; p90: number } {
  const sorted = Float64Array.from(delays).sort();
  return { med: sorted[Math.floor(sorted.length / 2)] ?? 0, p90: sorted[Math.floor(sorted.length * 0.9)] ?? 0 };
}

/** Egy vonal perc-aggregátuma. */
interface LineAcc {
  delays: number[];
  vehicles: number;
}

interface StopAcc {
  /** összes késés-mp (toplistázáshoz elegendő) */
  sumDelay: number;
  n: number;
}

interface PendTrip {
  t: string; // trip_id
  r: string; // route_id (a feloldáskor az aggregáláshoz)
  d: string; // start_date YYYYMMDD (a szolgáltatási nap)
  s: number | null; // stop_sequence
  e: number; // becsült indulás (epoch mp)
}

export class MinuteAccumulator {
  private readonly lines = new Map<string, LineAcc>();
  private readonly stops = new Map<string, Map<string, StopAcc>>();
  private readonly alerts: AlertRecord[] = [];
  private readonly pends: PendTrip[] = [];
  private tuCount = 0;

  /** @param stopPhase hányadik járművel kezdődjön a megállók mintavétele */
  constructor(private readonly stopPhase = Math.floor(Math.random() * STOP_SAMPLE)) {}

  private vpCount = 0;

  addTripUpdate(rec: TripUpdateRecord): void {
    const route = resolveRouteId(rec.tripId, rec.routeId);
    if (!route) return; // vonal nélküli rekord nem kerülhet az aggregátumba
    if (rec.delay === null) {
      // menetrendi horgony hiányzik – statikus feloldásra vár (fázis 3)
      if (rec.pend && rec.startDate) {
        this.pends.push({ t: rec.tripId, r: route, d: rec.startDate, s: rec.pend.stopSeq, e: rec.pend.estDep });
      }
      return;
    }
    if (!isPlausibleDelay(rec.delay)) return;
    let acc = this.lines.get(route);
    if (!acc) {
      acc = { delays: [], vehicles: 0 };
      this.lines.set(route, acc);
    }
    acc.delays.push(rec.delay);

    // megálló-gyűjtő (toplistához)
    if (rec.stopDelays.length > 0 && this.tuCount % STOP_SAMPLE === this.stopPhase) {
      let byStop = this.stops.get(route);
      if (!byStop) {
        byStop = new Map();
        this.stops.set(route, byStop);
      }
      for (const sd of rec.stopDelays) {
        if (!isPlausibleDelay(sd.delay)) continue;
        let s = byStop.get(sd.stopId);
        if (!s) {
          s = { sumDelay: 0, n: 0 };
          byStop.set(sd.stopId, s);
        }
        s.sumDelay += sd.delay;
        s.n++;
      }
    }
    this.tuCount++;
  }

  addVehiclePosition(rec: VehiclePositionRecord): void {
    const route = resolveRouteId(rec.tripId, rec.routeId);
    if (!route) return;
    const acc = this.lines.get(route);
    if (acc) acc.vehicles++;
    else this.lines.set(route, { delays: [], vehicles: 1 });
    this.vpCount++;
  }

  addAlert(rec: AlertRecord): void {
    this.alerts.push(rec);
  }

  get tripUpdateCount(): number {
    return this.tuCount;
  }

  get vehicleCount(): number {
    return this.vpCount;
  }

  get alertCount(): number {
    return this.alerts.length;
  }

  /** A parse-olt riasztások nyers listája (naplózáshoz). */
  get alertRecords(): AlertRecord[] {
    return this.alerts;
  }

  /** Vonalszám (a line_hour sor-szám becsléséhez). */
  get lineCount(): number {
    return this.lines.size;
  }

  private static stats(delays: number[]): { n: number; avg: number; med: number; p90: number; max: number; late: number } | null {
    if (delays.length === 0) return null;
    const sorted = [...delays].sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    const late = sorted.filter((d) => d >= 300).length; // ≥5 perc = késett
    return {
      n: sorted.length,
      avg: Math.round(sum / sorted.length),
      med: sorted[Math.floor(sorted.length / 2)],
      p90: sorted[Math.floor(sorted.length * 0.9)],
      max: sorted[sorted.length - 1],
      late,
    };
  }

  /** Megállónkénti késésösszegek vonalanként (az óránkénti gyűjtőbe való). */
  stopsJson(): Record<string, Array<{ stop: string; sum: number; n: number }>> {
    const out: Record<string, Array<{ stop: string; sum: number; n: number }>> = {};
    for (const [route, byStop] of this.stops) {
      const arr = [...byStop.entries()]
        .map(([stop, s]) => ({ stop, sum: s.sumDelay, n: s.n }));
      if (arr.length > 0) out[route] = arr;
    }
    return out;
  }

  /** A perc végleges JSON-ja a minute_compact táblába. */
  snapshotJson(): string {
    const lines: Record<string, { n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number }> = {};
    for (const [route, acc] of this.lines) {
      const st = MinuteAccumulator.stats(acc.delays);
      if (st) lines[route] = { ...st, veh: acc.vehicles };
      else if (acc.vehicles > 0) lines[route] = { n: 0, avg: 0, med: 0, p90: 0, max: 0, late: 0, veh: acc.vehicles };
    }
    return JSON.stringify({
      lines,
      alerts: this.alerts.slice(0, 20).map((a) => ({ r: a.routes.slice(0, 10), h: a.header.slice(0, 120) })),
    });
  }

  /** A digeszt vonalai: a perces mutatók és a nyers késések (d) az órai percentilisekhez. */
  linesDigest(): Record<string, { n: number; med: number; d?: number[] }> {
    const out: Record<string, { n: number; med: number; d?: number[] }> = this.linesCompact();
    for (const [route, acc] of this.lines) {
      if (acc.delays.length > 0) out[route].d = acc.delays;
    }
    return out;
  }

  /** Statikus feloldásra váró járatok (a collectban azonnal oldjuk fel). */
  pendingJson(): string {
    return JSON.stringify(this.pends);
  }

  /** A perces pending listája route-tal (perces statikus feloldáshoz). */
  pendingList(): Array<{ t: string; r: string; d: string; s: number | null; e: number; w: number }> {
    return this.pends.map((p) => ({ ...p, w: 1 }));
  }

  /** Vonalankénti perces aggregátum (linacc – az órai levezetéshez). */
  linesCompact(): Record<string, { n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number }> {
    const parsed = JSON.parse(this.snapshotJson()) as {
      lines: Record<string, { n: number; avg: number; med: number; p90: number; max: number; late: number; veh: number }>;
    };
    return parsed.lines;
  }

  get pendingCount(): number {
    return this.pends.length;
  }
}

// ---------------------------------------------------------------------------
// Órai megálló-gyűjtő (stop_hour_acc): a perces stops_json-ok összeolvasztása
// ---------------------------------------------------------------------------

/** route → stop → [késésösszeg, darab] */
export type StopHourAcc = Record<string, Record<string, [number, number]>>;

/** Egy perces digeszt stops_json-jának ({route:[{stop,sum,n}]}) hozzáadása. */
export function mergeMinuteStops(
  acc: StopHourAcc,
  minute: Record<string, Array<{ stop: string; sum: number; n: number }>>,
): void {
  for (const [route, arr] of Object.entries(minute)) {
    const byStop = (acc[route] ??= {});
    for (const s of arr) {
      const cur = byStop[s.stop];
      if (cur) {
        cur[0] += s.sum ?? 0;
        cur[1] += s.n ?? 0;
      } else {
        byStop[s.stop] = [s.sum ?? 0, s.n ?? 0];
      }
    }
  }
}

/** A gyűjtő vonalankénti (route, stop) összegei – ugyanaz az alak, mint az
 *  órai SQL-összesítés soraié. */
export function stopRowsFromAcc(acc: StopHourAcc): Array<{ route: string; stop: string; sum: number; n: number }> {
  const out: Array<{ route: string; stop: string; sum: number; n: number }> = [];
  for (const [route, byStop] of Object.entries(acc)) {
    for (const [stop, [sum, n]] of Object.entries(byStop)) out.push({ route, stop, sum, n });
  }
  return out;
}
