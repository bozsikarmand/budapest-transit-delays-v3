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

/** A KFG1 artifact memóriabeli nézete: sorted trip-index, lusta keresés. */
export class StaticLookup {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private readonly indexOff: number;
  private readonly dataBase: number;
  private readonly count: number;
  private readonly offsets: Uint32Array; // index-beli trip-bejegyzések pozíciói

  private constructor(buffer: ArrayBuffer) {
    this.bytes = new Uint8Array(buffer);
    this.view = new DataView(buffer);
    if (this.view.getUint32(0, true) !== 0x3147464b /* 'KFG1' LE */) {
      throw new Error('Nem KFG1 artifact');
    }
    this.count = this.view.getUint32(5, true);
    this.indexOff = this.view.getUint32(13, true);
    this.dataBase = this.view.getUint32(17, true);

    // Egyetlen lineáris áthaladás: bejegyzés-pozíciók (string-decode NÉLKÜL –
    // 40 ezer TextDecoder hívás ~20-30 ms CPU lenne, a lusta bináris keresés
    // csak ~15 byte-összehasonlítást végez).
    this.offsets = new Uint32Array(this.count);
    let pos = this.indexOff;
    for (let i = 0; i < this.count; i++) {
      this.offsets[i] = pos;
      const idLen = this.view.getUint8(pos);
      pos += 1 + idLen + 8;
    }
  }

  static parse(buffer: ArrayBuffer): StaticLookup {
    return new StaticLookup(buffer);
  }

  tripCount(): number {
    return this.count;
  }

  /** Byte-szintű bináris keresés a sorted indexen (UTF-8 sorrend = kódpont-sorrend). */
  private findEntry(needle: Uint8Array): { n: number; off: number } | null {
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
      if (cmp === 0) {
        const meta = idStart + idLen;
        return {
          n: this.view.getUint16(meta + 2, true),
          off: this.view.getUint32(meta + 4, true),
        };
      }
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
 * Egy óra pending bejegyzéseinek feloldása egy artifacttal.
 * Visszaadja a feloldott késéseket és a sikertelen számot.
 */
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
    if (delay < -300 || delay > 10_800) {
      failed++;
      continue;
    }
    delays.push({ route: p.r, delay });
  }
  return { delays, failed, byDate };
}
