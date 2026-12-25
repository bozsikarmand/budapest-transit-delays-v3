/**
 * Statikus feloldó: a pending_json-ban gyűlt járatok késése a napi
 * stop_times artifactből (META KV, build-static.py termi).
 *
 * Képlet (a v2 kfg_vw_dep_delay_obs portja):
 *   késés_mp = becsült indulás (RT feed) − (szolgáltatási nap éjféle BP idő
 *   szerint + menetrendi departure_secs az artifactból)
 *
 * Az artifact formátuma: lásd scripts/build-static.py (KFG1 fejléc,
 * sorted trip-index, data sáv dep_secs(u32)+stop_seq(u16) párokkal).
 */

import { isPlausibleDelay } from './gtfsrt';

export interface PendEntry {
  t: string; // trip_id
  r: string; // route_id
  d: string; // start_date YYYYMMDD
  s: number | null; // stop_sequence
  e: number; // becsült indulás epoch mp
}

export interface ResolvedDelay {
  route: string;
  delay: number;
}

/** Europe/Budapest éjfél UTC epoch MÁSODPERCBEN az adott szolgáltatási napon. */
export function budapestMidnightUtc(yyyymmdd: string): number {
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  // CEST: az utolsó márciusi vasárnaptól az utolsó októberiig
  const lastSunday = (year: number, month: number): number => {
    const dt = new Date(Date.UTC(year, month, 0));
    return dt.getUTCDate() - dt.getUTCDay();
  };
  const isDst =
    (m > 3 && m < 10) ||
    (m === 3 && d >= lastSunday(y, 3)) ||
    (m === 10 && d < lastSunday(y, 10));
  const offsetH = isDst ? 2 : 1;
  return Date.UTC(y, m - 1, d) / 1000 - offsetH * 3600;
}

/** A KFG2 artifact memóriabeli nézete: hash-bucket lookup (~0,3 µs/trip). */
export class StaticLookup {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private readonly indexOff: number;
  private readonly dataBase: number;
  private readonly count: number;
  private readonly bucketOff: number;
  private readonly legacy: boolean;
  private readonly offsets: Uint32Array; // csak KFG1-höz

  private constructor(buffer: ArrayBuffer) {
    this.bytes = new Uint8Array(buffer);
    this.view = new DataView(buffer);
    const magic = this.view.getUint32(0, true);
    if (magic === 0x3247464b /* 'KFG2' LE */) {
      this.legacy = false;
      this.count = this.view.getUint32(5, true);
      this.indexOff = this.view.getUint32(13, true);
      this.dataBase = this.view.getUint32(17, true);
      this.bucketOff = this.view.getUint32(21, true);
      this.offsets = new Uint32Array(0);
    } else if (magic === 0x3147464b /* 'KFG1' LE */) {
      // régi formátum: id-rendezett index + bináris keresés
      this.legacy = true;
      this.count = this.view.getUint32(5, true);
      this.indexOff = this.view.getUint32(13, true);
      this.dataBase = this.view.getUint32(17, true);
      this.bucketOff = 0;
      this.offsets = new Uint32Array(this.count);
      let pos = this.indexOff;
      for (let i = 0; i < this.count; i++) {
        this.offsets[i] = pos;
        const idLen = this.view.getUint8(pos);
        pos += 1 + idLen + 8;
      }
    } else {
      throw new Error('Ismeretlen artifact-magic');
    }
  }

  static parse(buffer: ArrayBuffer): StaticLookup {
    return new StaticLookup(buffer);
  }

  tripCount(): number {
    return this.count;
  }

  private static djb2(needle: Uint8Array): number {
    let h = 5381;
    for (let i = 0; i < needle.length; i++) h = ((h << 5) + h + needle[i]) >>> 0;
    return h;
  }

  private readEntry(epos: number): { n: number; off: number } | null {
    const idLen = this.bytes[epos];
    const meta = epos + 1 + idLen;
    if (meta + 8 > this.bytes.length) return null;
    return {
      n: this.view.getUint16(meta + 2, true),
      off: this.view.getUint32(meta + 4, true),
    };
  }

  /** KFG2: bucket-scan; KFG1: bináris keresés. */
  private findEntry(needle: Uint8Array): { n: number; off: number } | null {
    if (this.legacy) return this.findEntryLegacy(needle);
    const h = StaticLookup.djb2(needle) & 0xFFFF;
    const from = this.view.getUint32(this.bucketOff + h * 4, true);
    const to = this.view.getUint32(this.bucketOff + (h + 1) * 4, true);
    let pos = this.indexOff + from;
    const end = this.indexOff + to;
    while (pos < end) {
      const idLen = this.bytes[pos];
      const idStart = pos + 1;
      let eq = idLen === needle.length;
      if (eq) {
        for (let i = 0; i < idLen; i++) {
          if (this.bytes[idStart + i] !== needle[i]) {
            eq = false;
            break;
          }
        }
      }
      const meta = idStart + idLen;
      if (eq) {
        return { n: this.view.getUint16(meta + 2, true), off: this.view.getUint32(meta + 4, true) };
      }
      pos = meta + 8;
    }
    return null;
  }

  private findEntryLegacy(needle: Uint8Array): { n: number; off: number } | null {
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const epos = this.offsets[mid];
      const idLen = this.bytes[epos];
      const idStart = epos + 1;
      let cmp = 0;
      const minLen = Math.min(idLen, needle.length);
      for (let i = 0; i < minLen; i++) {
        cmp = this.bytes[idStart + i] - needle[i];
        if (cmp !== 0) break;
      }
      if (cmp === 0) cmp = idLen - needle.length;
      if (cmp === 0) return this.readEntry(epos);
      if (cmp < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  }

  /**
   * Egy járat menetrendi indulása mp-ben (a szolgáltatási nap éjfélétől)
   * az adott stop_sequence-nél; ha a seq hiányzik, a legközelebbi alatta lévő.
   */
  scheduledSecs(tripId: string, stopSeq: number | null): number | null {
    const t = this.findEntry(StaticLookup.encoder.encode(tripId));
    if (!t) return null;
    let best: number | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < t.n; i++) {
      const p = this.dataBase + t.off + i * 6;
      const secs = this.view.getUint32(p, true);
      const seq = this.view.getUint16(p + 4, true);
      if (stopSeq === null) return secs; // első megálló
      const dist = stopSeq - seq;
      if (dist === 0) return secs;
      if (dist > 0 && dist < bestDist) {
        bestDist = dist;
        best = secs;
      }
    }
    return best;
  }

  private static encoder = new TextEncoder();
}

/**
 * Súlyozott, dedupolt feloldás: chunk-on belüli (trip, seq) cache-sel.
 * Visszaadja a VONALANKÉNTI súlyozott aggregált késést (n = megfigyelésszám).
 */
export function resolveHourWeighted(
  lookup: StaticLookup,
  entries: Array<{ t: string; r: string; s: number | null; e: number; w: number }>,
  midnightSec: number,
): { byRoute: Record<string, { n: number; sum: number; max: number; late: number; d: number[] }>; failedW: number } {
  const byRoute: Record<string, { n: number; sum: number; max: number; late: number; d: number[] }> = {};
  const schedCache = new Map<string, number | null>();
  let failedW = 0;
  for (const p of entries) {
    const cacheKey = `${p.t}|${p.s ?? ''}`;
    let sched = schedCache.get(cacheKey);
    if (sched === undefined) {
      sched = lookup.scheduledSecs(p.t, p.s);
      schedCache.set(cacheKey, sched);
    }
    if (sched === null) {
      failedW += p.w;
      continue;
    }
    const delay = p.e - (midnightSec + sched);
    if (!isPlausibleDelay(delay)) {
      failedW += p.w;
      continue;
    }
    let agg = byRoute[p.r];
    if (!agg) agg = byRoute[p.r] = { n: 0, sum: 0, max: -Infinity, late: 0, d: [] };
    agg.n += p.w;
    agg.sum += delay * p.w;
    for (let i = 0; i < p.w; i++) agg.d.push(delay);
    if (delay > agg.max) agg.max = delay;
    if (delay >= 300) agg.late += p.w;
  }
  return { byRoute, failedW };
}

/** A v2 formula szerinti feloldás (tesztekhez, dedup nélküli listához). */
export function resolveHour(
  lookup: StaticLookup,
  entries: PendEntry[],
  midnightOf: (yyyymmdd: string) => number,
): { delays: ResolvedDelay[]; failed: number; byDate: Record<string, number> } {
  const delays: ResolvedDelay[] = [];
  let failed = 0;
  const byDate: Record<string, number> = {};
  for (const p of entries) {
    byDate[p.d] = (byDate[p.d] ?? 0) + 1;
    const sched = lookup.scheduledSecs(p.t, p.s);
    if (sched === null) {
      failed++;
      continue;
    }
    const delay = p.e - (midnightOf(p.d) + sched);
    // ésszerű sáv: −5 perc és +3 óra között fogadunk el értéket
    if (!isPlausibleDelay(delay)) {
      failed++;
      continue;
    }
    delays.push({ route: p.r, delay });
  }
  return { delays, failed, byDate };
}
