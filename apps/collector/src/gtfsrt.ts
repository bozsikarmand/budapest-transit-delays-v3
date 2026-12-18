/**
 * GTFS-RT teljes decoder – egy áthaladásos, CPU-szegény.
 *
 * Nem épít nagy objektumfákat: minden mezőt subarray-nézetként ad át,
 * az aggregátor (aggregate.ts) callbacken keresztül fogyasztja.
 *
 * CPU-korlát: a hívó forgó mintavétellel (sample.mod/phase) szabja meg,
 * hány entitást dekódolunk; a kihagyottakat csak átugorjuk. Időalapú guard
 * Workersben nem működik, mert a Date.now() CPU-munka közben nem halad.
 * (Éles mérés 2026-11-30: a TRIP_UPDATES éjjel 0,65 MB, nappal 5–7 MB;
 * 2,8 MB-ig minden perc belefért, 4 MB fölött a percek negyede-fele
 * exceededCpu-val állt le.)
 *
 * Struktúra (gtfs-realtime.proto részlete):
 *   FeedMessage:  header(1), entity(2×)
 *   FeedEntity:   id(1), is_deleted(2), trip_update(3), vehicle(4), alert(5)
 *   TripUpdate:   trip(1), stop_time_update(2×), vehicle(3), timestamp(4)
 *   TripDescriptor: trip_id(1), route_id(5), direction_id(6)
 *   StopTimeUpdate: arrival(2), departure(3), stop_id(4)
 *   StopTimeEvent:  delay(1), time(2)
 *   VehiclePosition: trip(1), position(2), timestamp(5), vehicle(8)
 *   Position: lat(1, float), lon(2, float)
 *   Alert: informed_entity(5×), cause(6), effect(7), header_text(10), description_text(11)
 *   EntitySelector: route_id(2), stop_id(5)
 *   TranslatedString: translation(1×) → text(1), language(2)
 */

import { readVarint } from './protobuf';

const WT_VARINT = 0;
const WT_64 = 1;
const WT_BLOB = 2;
const WT_32 = 5;

const td = new TextDecoder();

function asText(v: Uint8Array): string {
  return td.decode(v);
}

function asFloat32(v: Uint8Array): number {
  return new DataView(v.buffer, v.byteOffset, v.byteLength).getFloat32(0, true);
}

/** Egy üzenet mezőinek bejárása (teljes, nem folytatható). */
export function walkFields(bytes: Uint8Array, cb: (field: number, wire: number, value: number | Uint8Array) => void): void {
  let pos = 0;
  const len = bytes.length;
  while (pos < len) {
    const [tag, afterTag] = readVarint(bytes, pos);
    pos = afterTag;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    let value: number | Uint8Array;
    if (wire === WT_VARINT) {
      const [v, next] = readVarint(bytes, pos);
      pos = next;
      value = v;
    } else if (wire === WT_BLOB) {
      const [blen, next] = readVarint(bytes, pos);
      pos = next + blen;
      value = bytes.subarray(next, pos);
    } else if (wire === WT_32) {
      value = bytes.subarray(pos, pos + 4);
      pos += 4;
    } else if (wire === WT_64) {
      value = bytes.subarray(pos, pos + 8);
      pos += 8;
    } else {
      throw new Error(`Ismeretlen wire-type: ${wire}`);
    }
    if (pos > len) return; // sérült vég – engedjük el nyugodtan
    cb(field, wire, value);
  }
}

// ---------------------------------------------------------------------------
// TripUpdates
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// TripUpdates – lapos, closure-mentes gyorsút (a nested walkFields ~17 ms lett,
// a free-tier 10 ms-es CPU-limitje miatt ez a forró útvonal kézzel írt loop)
// ---------------------------------------------------------------------------

export interface TripUpdateRecord {
  tripId: string;
  routeId: string;
  vehicleId: string;
  /** TripDescriptor.start_date (YYYYMMDD) – a statikus feloldáshoz kell. */
  startDate: string;
  /** A jármű késése: az STU késleltetések mediánja (mp); null = menetrendi horgony hiányzik. */
  delay: number | null;
  /** Megállónkénti késleltetés a toplistához. */
  stopDelays: Array<{ stopId: string; delay: number }>;
  /** Későbbi statikus feloldáshoz: első ismert becsült indulás. */
  pend: { stopSeq: number | null; estDep: number } | null;
}

/** Egy mező értékének átugrása; visszaadja az új pozíciót. */
function skipValue(bytes: Uint8Array, pos: number, wire: number): number {
  if (wire === WT_VARINT) return readVarint(bytes, pos)[1];
  if (wire === WT_BLOB) {
    const [len, next] = readVarint(bytes, pos);
    return next + len;
  }
  if (wire === WT_32) return pos + 4;
  if (wire === WT_64) return pos + 8;
  return bytes.length; // ismeretlen: megállunk
}

/** StopTimeEvent-ből a time (2) varint kinyerése; null ha nincs. */
function eventTime(bytes: Uint8Array): number | null {
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, afterTag] = readVarint(bytes, pos);
    pos = afterTag;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (field === 2 && wire === WT_VARINT) return readVarint(bytes, pos)[0];
    pos = skipValue(bytes, pos, wire);
  }
  return null;
}

interface StuInfo {
  stopBytes: Uint8Array | null;
  stopSeq: number | null;
  /** becsült − menetrendi indulás (mp); null ha nem számítható */
  depDelay: number | null;
  /** esemény-blob pozíciók (lustához) */
  depStart: number;
  depLen: number;
  arrStart: number;
  arrLen: number;
}

function decodeStuFlat(bytes: Uint8Array): StuInfo {
  let stopBytes: Uint8Array | null = null;
  let stopSeq: number | null = null;
  // esemény-blob pozíciók – csak akkor parse-oljuk, ha a realcity
  // kiterjesztésben van menetrendi horgony (a BKK 86%-ban NEM küldi:
  // felesleges 26 ezer esemény bejárása helyett csak ugrunk át rajtuk)
  let arrStart = -1, arrLen = 0, depStart = -1, depLen = 0;
  let schedDep: number | null = null;
  let schedArr: number | null = null;

  let pos = 0;
  while (pos < bytes.length) {
    const [tag, afterTag] = readVarint(bytes, pos);
    pos = afterTag;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire !== WT_BLOB) {
      if (field === 1 && wire === WT_VARINT) stopSeq = readVarint(bytes, pos)[0];
      pos = skipValue(bytes, pos, wire);
      continue;
    }
    const [blen, blobStart] = readVarint(bytes, pos);
    pos = blobStart + blen;
    if (field === 2) {
      arrStart = blobStart;
      arrLen = blen;
    } else if (field === 3) {
      depStart = blobStart;
      depLen = blen;
    } else if (field === 4) stopBytes = bytes.subarray(blobStart, pos);
    else if (field === 1006) {
      // realcity kiterjesztés: scheduled_arrival=1, scheduled_departure=2
      let ep = blobStart;
      const end = blobStart + blen;
      while (ep < end) {
        const [etag, eafter] = readVarint(bytes, ep);
        ep = eafter;
        const ef = Math.floor(etag / 8);
        const ew = etag & 7;
        if (ew === WT_BLOB) {
          const [elen, estart] = readVarint(bytes, ep);
          ep = estart + elen;
          if (ef === 2) schedDep = eventTime(bytes.subarray(estart, estart + elen));
          else if (ef === 1) schedArr = eventTime(bytes.subarray(estart, estart + elen));
        } else {
          ep = skipValue(bytes, ep, ew);
        }
      }
    }
  }

  // A v2 formula: késés_mp = becsült indulás − menetrendi indulás.
  // A BKK NEM tölti a delay mezőt – a realcity kiterjesztésből számoljuk.
  let depTime: number | null = null;
  let arrTime: number | null = null;
  if (schedDep !== null || schedArr !== null) {
    if (depStart >= 0) depTime = eventTime(bytes.subarray(depStart, depStart + depLen));
    if (arrStart >= 0) arrTime = eventTime(bytes.subarray(arrStart, arrStart + arrLen));
  }
  const est = depTime ?? arrTime;
  const sched = schedDep ?? schedArr;
  return {
    stopBytes,
    stopSeq,
    depDelay: est !== null && sched !== null ? est - sched : null,
    depStart,
    depLen,
    arrStart,
    arrLen,
  };
}

function decodeTripUpdate(bytes: Uint8Array): TripUpdateRecord | null {
  let tripId = '';
  let routeId = '';
  let vehicleId = '';
  let startDate = '';
  const delays: number[] = [];
  // stop_id dekódolás lustán: csak késett járásnál kell (a TextDecoder dominálna)
  const stopBytesDelays: Array<{ b: Uint8Array; d: number }> = [];
  // első STU hivatkozása – későbbi statikus feloldáshoz (a BKK 86%-ban nem
  // küldi a menetrendi horgonyt; a v2 statikus GTFS-ből pótolta)
  let firstStu: { bytes: Uint8Array; stopSeq: number | null } | null = null;

  let pos = 0;
  while (pos < bytes.length) {
    const [tag, afterTag] = readVarint(bytes, pos);
    pos = afterTag;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire !== WT_BLOB) {
      pos = skipValue(bytes, pos, wire);
      continue;
    }
    const [blen, blobStart] = readVarint(bytes, pos);
    pos = blobStart + blen;
    if (field === 1) {
      // TripDescriptor: trip_id(1), route_id(5)
      let tp = blobStart;
      const tend = blobStart + blen;
      while (tp < tend) {
        const [ttag, tafter] = readVarint(bytes, tp);
        tp = tafter;
        const tf = Math.floor(ttag / 8);
        const tw = ttag & 7;
        if (tw === WT_BLOB) {
          const [tlen, tstart] = readVarint(bytes, tp);
          tp = tstart + tlen;
          if (tf === 1) tripId = asText(bytes.subarray(tstart, tp));
          else if (tf === 5) routeId = asText(bytes.subarray(tstart, tp));
          else if (tf === 3) startDate = asText(bytes.subarray(tstart, tp));
        } else {
          tp = skipValue(bytes, tp, tw);
        }
      }
    } else if (field === 2) {
      const stuBytes = bytes.subarray(blobStart, blobStart + blen);
      const stu = decodeStuFlat(stuBytes);
      if (firstStu === null) firstStu = { bytes: stuBytes, stopSeq: stu.stopSeq };
      if (stu.depDelay !== null) {
        delays.push(stu.depDelay);
        if (stu.stopBytes) stopBytesDelays.push({ b: stu.stopBytes, d: stu.depDelay });
      }
    } else if (field === 3) {
      let vp = blobStart;
      const vend = blobStart + blen;
      while (vp < vend) {
        const [vtag, vafter] = readVarint(bytes, vp);
        vp = vafter;
        const vf = Math.floor(vtag / 8);
        const vw = vtag & 7;
        if (vw === WT_BLOB) {
          const [vlen, vstart] = readVarint(bytes, vp);
          vp = vstart + vlen;
          if (vf === 1) vehicleId = asText(bytes.subarray(vstart, vp));
        } else {
          vp = skipValue(bytes, vp, vw);
        }
      }
    }
  }

  if (delays.length === 0) {
    // Menetrendi horgony nincs – statikus feloldásra vár (fázis 3).
    // Egyetlen STU eseményét parse-oljuk vissza (az elsőt – tipikusan
    // járat-indulás közeli, az "indulási késés" jó közelítése).
    let pend: { stopSeq: number | null; estDep: number } | null = null;
    if (firstStu) {
      const stu = decodeStuFlat(firstStu.bytes);
      const est = (stu.depStart >= 0 ? eventTime(firstStu.bytes.subarray(stu.depStart, stu.depStart + stu.depLen)) : null)
        ?? (stu.arrStart >= 0 ? eventTime(firstStu.bytes.subarray(stu.arrStart, stu.arrStart + stu.arrLen)) : null);
      if (est !== null) pend = { stopSeq: firstStu.stopSeq, estDep: est };
    }
    if (pend === null) return null;
    return { tripId, routeId, vehicleId, startDate, delay: null, stopDelays: [], pend };
  }
  delays.sort((a, b) => a - b);
  const delay = delays[Math.floor(delays.length / 2)];

  let stopDelays: Array<{ stopId: string; delay: number }> = [];
  if (delay >= 60) {
    stopDelays = stopBytesDelays.map((s) => ({ stopId: asText(s.b), delay: s.d }));
  }

  return { tripId, routeId, vehicleId, startDate, delay, stopDelays, pend: null };
}

// ---------------------------------------------------------------------------
// VehiclePositions
// ---------------------------------------------------------------------------

export interface VehiclePositionRecord {
  tripId: string;
  routeId: string;
  vehicleId: string;
  lat: number;
  lon: number;
  timestamp: number;
}

function decodeVehiclePosition(bytes: Uint8Array): VehiclePositionRecord | null {
  let tripId = '';
  let routeId = '';
  let vehicleId = '';
  let lat = 0;
  let lon = 0;
  let timestamp = 0;
  let hasPosition = false;

  walkFields(bytes, (field, wire, value) => {
    if (field === 1 && wire === WT_BLOB) {
      walkFields(value as Uint8Array, (f2, w2, v2) => {
        if (f2 === 1 && w2 === WT_BLOB) tripId = asText(v2 as Uint8Array);
        else if (f2 === 5 && w2 === WT_BLOB) routeId = asText(v2 as Uint8Array);
      });
    } else if (field === 2 && wire === WT_BLOB) {
      walkFields(value as Uint8Array, (f2, w2, v2) => {
        if (f2 === 1 && w2 === WT_32) lat = asFloat32(v2 as Uint8Array);
        else if (f2 === 2 && w2 === WT_32) lon = asFloat32(v2 as Uint8Array);
      });
      hasPosition = true;
    } else if (field === 5 && wire === WT_VARINT) {
      timestamp = value as number;
    } else if (field === 8 && wire === WT_BLOB) {
      walkFields(value as Uint8Array, (f2, w2, v2) => {
        if (f2 === 1 && w2 === WT_BLOB) vehicleId = asText(v2 as Uint8Array);
      });
    }
  });

  if (!hasPosition) return null;
  return { tripId, routeId, vehicleId, lat, lon, timestamp };
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export interface AlertRecord {
  routes: string[];
  header: string;
  description: string;
}

function translatedText(bytes: Uint8Array, language: string): string {
  let text = '';
  walkFields(bytes, (field, wire, value) => {
    if (field === 1 && wire === WT_BLOB) {
      let t = '';
      let lang = '';
      walkFields(value as Uint8Array, (f2, w2, v2) => {
        if (f2 === 1 && w2 === WT_BLOB) t = asText(v2 as Uint8Array);
        else if (f2 === 2 && w2 === WT_BLOB) lang = asText(v2 as Uint8Array);
      });
      if (t && (lang === language || text === '')) text = t;
    }
  });
  return text;
}

function decodeAlert(bytes: Uint8Array): AlertRecord {
  const routes: string[] = [];
  let header = '';
  let description = '';

  walkFields(bytes, (field, wire, value) => {
    if (field === 5 && wire === WT_BLOB) {
      walkFields(value as Uint8Array, (f2, w2, v2) => {
        if (f2 === 2 && w2 === WT_BLOB) routes.push(asText(v2 as Uint8Array));
      });
    } else if (field === 10 && wire === WT_BLOB) {
      header = translatedText(value as Uint8Array, 'hu');
    } else if (field === 11 && wire === WT_BLOB) {
      description = translatedText(value as Uint8Array, 'hu');
    }
  });

  // A BKK megállónként külön informed_entity-t küld, így ugyanaz a vonal sokszor
  // szerepelne; a napló pedig csak 20 elemet tárol, ami kiszorítaná a többi vonalat.
  return { routes: [...new Set(routes)], header, description };
}

// ---------------------------------------------------------------------------
// FeedMessage – folytatható top-szint (szeleteléshez)
// ---------------------------------------------------------------------------

export interface FeedCallbacks {
  onTripUpdate?: (rec: TripUpdateRecord) => void;
  onVehiclePosition?: (rec: VehiclePositionRecord) => void;
  onAlert?: (rec: AlertRecord) => void;
}

export interface DecodeResult {
  /** Igaz, ha a feed végére értünk. */
  done: boolean;
  /** Abszolút byte-pozíció a payloadban (folytatáshoz). */
  pos: number;
  /** Az összes entitás száma a feedben. */
  entities: number;
  /** Ebből ténylegesen dekódolt (mintavételnél kevesebb). */
  decoded: number;
}

/**
 * Forgó mintavétel: csak az `index % mod === phase` entitásokat dekódoljuk,
 * a többit átugorjuk (csak a hosszukat olvassuk). A phase percenként forog,
 * így `mod` perc alatt minden entitás sorra kerül.
 */
export interface DecodeSample {
  mod: number;
  phase: number;
}

export function decodeFeed(
  payload: Uint8Array,
  cb: FeedCallbacks,
  opts: { startPos?: number; sample?: DecodeSample } = {},
): DecodeResult {
  // Megjegyzés: Workersben a Date.now() CPU-munka közben nem halad (csak
  // I/O-nál), ezért időalapú guard itt nem működik; a CPU-t a hívó a
  // mintavételi aránnyal (sample.mod) korlátozza, a feed mérete alapján.
  let pos = opts.startPos ?? 0;
  let entities = 0;
  let decoded = 0;
  const mod = Math.max(1, opts.sample?.mod ?? 1);
  const phase = ((opts.sample?.phase ?? 0) % mod + mod) % mod;

  while (pos < payload.length) {
    const [tag, afterTag] = readVarint(payload, pos);
    pos = afterTag;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;

    if (field === 2 && wire === WT_BLOB) {
      const [blen, blobStart] = readVarint(payload, pos);
      pos = blobStart + blen;
      if (pos > payload.length) break;
      const idx = entities++;
      if (mod > 1 && idx % mod !== phase) continue;
      decoded++;
      const entity = payload.subarray(blobStart, pos);
      try {
        walkFields(entity, (f2, w2, v2) => {
          if (w2 !== WT_BLOB) return;
          if (f2 === 3 && cb.onTripUpdate) {
            const rec = decodeTripUpdate(v2 as Uint8Array);
            if (rec) cb.onTripUpdate(rec);
          } else if (f2 === 4 && cb.onVehiclePosition) {
            const rec = decodeVehiclePosition(v2 as Uint8Array);
            if (rec) cb.onVehiclePosition(rec);
          } else if (f2 === 5 && cb.onAlert) {
            cb.onAlert(decodeAlert(v2 as Uint8Array));
          }
        });
      } catch (e) {
        // egy rossz entitás nem viheti el a feedet
        console.warn('[kfg] entitás-decode figyelmeztetés:', (e as Error).message);
      }
    } else if (wire === WT_BLOB) {
      const [blen, blobStart] = readVarint(payload, pos);
      pos = blobStart + blen;
    } else if (wire === WT_VARINT) {
      const [, next] = readVarint(payload, pos);
      pos = next;
    } else if (wire === WT_32) {
      pos += 4;
    } else if (wire === WT_64) {
      pos += 8;
    } else {
      break;
    }
    if (pos > payload.length) break;
  }

  return { done: pos >= payload.length, pos, entities, decoded };
}

/** Ésszerű késés (mp): −5 perc és +3 óra között. A sávon kívüli érték hibás adat, eldobjuk. */
export function isPlausibleDelay(delay: number): boolean {
  return delay >= -300 && delay <= 10_800;
}

/** Route-azonosító: TripDescriptor.route_id, fallback a trip_id első tagja. */
export function resolveRouteId(tripId: string, routeId: string): string {
  if (routeId) return routeId;
  const i = tripId.indexOf('_');
  return i > 0 ? tripId.slice(0, i) : tripId;
}
