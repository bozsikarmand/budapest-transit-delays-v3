/**
 * A repóba commitolt kis teszt/demó fixture-ök előállítása a teljes BKK-mintákból.
 *
 * Bemenet (nincs gitben, túl nagy):
 *   samples/trip_updates.pb, vehicle_positions.pb, alerts.pb – valódi GTFS-RT feedek
 *   samples/stop_times_YYYYMMDD.bin                          – ugyanazon nap valódi KFG2 artifactja
 *   <gtfs-dir>                                               – kicsomagolt BKK statikus GTFS
 *
 * Kimenet:
 *   fixtures/rt/*.pb          – ugyanazok a feedek 4 vonalra szűkítve (valódi wire-formátum,
 *                               az entitás-bájtok változatlanok, csak az STU-lista rövidül)
 *   fixtures/gtfs-mini/*.txt  – mini statikus GTFS a kiválasztott járatokhoz
 *
 * A KFG2 artifact ezután:
 *   python3 scripts/build-static.py --gtfs-dir fixtures/gtfs-mini --date 2026-12-01 --out-dir fixtures/static
 *
 * Használat: npx tsx scripts/make-fixtures.mts <samples-dir> <gtfs-dir>
 */

import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { readVarint } from '../apps/collector/src/protobuf';
import { decodeFeed } from '../apps/collector/src/gtfsrt';

const ROUTES = ['3010', '3470', '1005', '4780']; // tram 1, tram 47, bus 100E, trolleybus 78
const ANCHORED_PER_ROUTE = 3;
const PENDING_PER_ROUTE = 2;
const STU_KEEP = 6;
const VP_PER_ROUTE = 6;
const ALERTS = 3;
const SERVICE_DAY = '20261201';

const [samplesDir, gtfsDir] = process.argv.slice(2);
if (!samplesDir || !gtfsDir) {
  console.error('usage: tsx scripts/make-fixtures.mts <samples-dir> <gtfs-dir>');
  process.exit(1);
}
const OUT = join(import.meta.dirname, '..', 'fixtures');

// --- protobuf helpers ------------------------------------------------------

interface RawField { field: number; wire: number; start: number; valStart: number; end: number }

function fields(b: Uint8Array): RawField[] {
  const out: RawField[] = [];
  let pos = 0;
  while (pos < b.length) {
    const start = pos;
    const [tag, p1] = readVarint(b, pos);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    let valStart = p1;
    let end: number;
    if (wire === 0) end = readVarint(b, p1)[1];
    else if (wire === 2) {
      const [len, p2] = readVarint(b, p1);
      valStart = p2;
      end = p2 + len;
    } else if (wire === 5) end = p1 + 4;
    else if (wire === 1) end = p1 + 8;
    else throw new Error(`wire ${wire}`);
    out.push({ field, wire, start, valStart, end });
    pos = end;
  }
  return out;
}

function varint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

function blob(field: number, value: Uint8Array): Uint8Array {
  return concat([new Uint8Array([...varint(field * 8 + 2), ...varint(value.length)]), value]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const td = new TextDecoder();
const text = (b: Uint8Array, f: RawField): string => td.decode(b.subarray(f.valStart, f.end));
const sub = (b: Uint8Array, f: RawField): Uint8Array => b.subarray(f.valStart, f.end);

function feedParts(payload: Uint8Array): { header: Uint8Array; entities: Uint8Array[] } {
  let header = new Uint8Array();
  const entities: Uint8Array[] = [];
  for (const f of fields(payload)) {
    if (f.field === 1) header = payload.subarray(f.start, f.end);
    else if (f.field === 2) entities.push(sub(payload, f));
  }
  return { header, entities };
}

const buildFeed = (header: Uint8Array, entities: Uint8Array[]): Uint8Array =>
  concat([header, ...entities.map((e) => blob(2, e))]);

/** Route/trip of an entity's TripDescriptor (TU: field 3, VP: field 4). */
function tripOf(entity: Uint8Array, kind: number): { trip: string; route: string; body: Uint8Array } | null {
  const k = fields(entity).find((f) => f.field === kind && f.wire === 2);
  if (!k) return null;
  const body = sub(entity, k);
  const t = fields(body).find((f) => f.field === 1 && f.wire === 2);
  if (!t) return null;
  const td_ = sub(body, t);
  let trip = '';
  let route = '';
  for (const f of fields(td_)) {
    if (f.field === 1 && f.wire === 2) trip = text(td_, f);
    if (f.field === 5 && f.wire === 2) route = text(td_, f);
  }
  return { trip, route, body };
}

/** TU entity with only the first `keep` StopTimeUpdates (other bytes verbatim). */
function trimTripUpdate(entity: Uint8Array, keep: number): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const f of fields(entity)) {
    if (f.field !== 3) {
      parts.push(entity.subarray(f.start, f.end));
      continue;
    }
    const tu = sub(entity, f);
    const tuParts: Uint8Array[] = [];
    let n = 0;
    for (const g of fields(tu)) {
      if (g.field === 2 && n++ >= keep) continue;
      tuParts.push(tu.subarray(g.start, g.end));
    }
    parts.push(blob(3, concat(tuParts)));
  }
  return concat(parts);
}

/** stop_sequence → stop_id from all STUs of a TU body. */
function stuStops(tuBody: Uint8Array): Map<number, string> {
  const m = new Map<number, string>();
  for (const f of fields(tuBody)) {
    if (f.field !== 2) continue;
    const stu = sub(tuBody, f);
    let seq: number | null = null;
    let stop = '';
    for (const g of fields(stu)) {
      if (g.field === 1 && g.wire === 0) seq = readVarint(stu, g.valStart)[0];
      if (g.field === 4 && g.wire === 2) stop = text(stu, g);
    }
    if (seq !== null && stop) m.set(seq, stop);
  }
  return m;
}

function decodedTu(entity: Uint8Array): { delay: number | null; pend: boolean } | null {
  let res: { delay: number | null; pend: boolean } | null = null;
  decodeFeed(blob(2, entity), { onTripUpdate: (r) => (res = { delay: r.delay, pend: r.pend !== null }) });
  return res;
}

// --- KFG2 reader (full index walk) ----------------------------------------

function readArtifact(buf: Buffer): Map<string, Array<[number, number]>> {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const indexOff = v.getUint32(13, true);
  const dataOff = v.getUint32(17, true);
  const out = new Map<string, Array<[number, number]>>();
  let pos = indexOff;
  while (pos < dataOff) {
    const idLen = buf[pos];
    const id = buf.subarray(pos + 1, pos + 1 + idLen).toString('utf8');
    const meta = pos + 1 + idLen;
    const n = v.getUint16(meta + 2, true);
    const off = v.getUint32(meta + 4, true);
    const rows: Array<[number, number]> = [];
    for (let i = 0; i < n; i++) {
      const p = dataOff + off + i * 6;
      rows.push([v.getUint16(p + 4, true), v.getUint32(p, true)]);
    }
    out.set(id, rows);
    pos = meta + 8;
  }
  return out;
}

// --- CSV helpers -----------------------------------------------------------

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

const csvCell = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const csv = (header: string[], rows: string[][]): string =>
  [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';

async function csvRows(path: string, keep: (row: Record<string, string>) => boolean): Promise<Array<Record<string, string>>> {
  const rl = createInterface({ input: createReadStream(path) });
  let header: string[] | null = null;
  const out: Array<Record<string, string>> = [];
  for await (const raw of rl) {
    const line = raw.replace(/^﻿/, '');
    if (!header) {
      header = parseCsvLine(line);
      continue;
    }
    const cells = parseCsvLine(line);
    const row: Record<string, string> = {};
    header.forEach((h, i) => (row[h] = cells[i] ?? ''));
    if (keep(row)) out.push(row);
  }
  return out;
}

// --- main ------------------------------------------------------------------

async function main(): Promise<void> {
  mkdirSync(join(OUT, 'rt'), { recursive: true });
  mkdirSync(join(OUT, 'gtfs-mini'), { recursive: true });

  const artifact = readArtifact(readFileSync(join(samplesDir, `stop_times_${SERVICE_DAY}.bin`)));

  // TripUpdates
  const tuPayload = new Uint8Array(readFileSync(join(samplesDir, 'trip_updates.pb')));
  const tu = feedParts(tuPayload);
  const picked: Uint8Array[] = [];
  const trips = new Map<string, { route: string; stops: Map<number, string> }>();
  for (const route of ROUTES) {
    let anchored = 0;
    let pending = 0;
    for (const e of tu.entities) {
      const t = tripOf(e, 3);
      if (!t || t.route !== route || !artifact.has(t.trip)) continue;
      const trimmed = trimTripUpdate(e, STU_KEEP);
      const d = decodedTu(trimmed);
      if (!d) continue;
      if (d.delay !== null && anchored < ANCHORED_PER_ROUTE) anchored++;
      else if (d.delay === null && d.pend && pending < PENDING_PER_ROUTE) pending++;
      else continue;
      picked.push(trimmed);
      trips.set(t.trip, { route, stops: stuStops(t.body) });
    }
  }
  writeFileSync(join(OUT, 'rt', 'trip_updates.pb'), buildFeed(tu.header, picked));

  // VehiclePositions
  const vp = feedParts(new Uint8Array(readFileSync(join(samplesDir, 'vehicle_positions.pb'))));
  const vpPicked: Uint8Array[] = [];
  for (const route of ROUTES) {
    vpPicked.push(...vp.entities.filter((e) => tripOf(e, 4)?.route === route).slice(0, VP_PER_ROUTE));
  }
  writeFileSync(join(OUT, 'rt', 'vehicle_positions.pb'), buildFeed(vp.header, vpPicked));

  // Alerts: the smallest ones that mention one of the routes (fallback: smallest overall)
  const al = feedParts(new Uint8Array(readFileSync(join(samplesDir, 'alerts.pb'))));
  const mentions = (e: Uint8Array): boolean => ROUTES.some((r) => td.decode(e).includes(r));
  const sorted = [...al.entities].sort((a, b) => Number(mentions(b)) - Number(mentions(a)) || a.length - b.length);
  writeFileSync(join(OUT, 'rt', 'alerts.pb'), buildFeed(al.header, sorted.slice(0, ALERTS)));

  // Mini GTFS for the selected trips: schedule from the real artifact of the same day,
  // stop_ids from the RT STUs, completed from the current static GTFS where the trip still exists.
  const staticStops = await csvRows(join(gtfsDir, 'stop_times.txt'), (r) => trips.has(r.trip_id));
  for (const r of staticStops) {
    const t = trips.get(r.trip_id)!;
    const seq = Number(r.stop_sequence);
    if (!t.stops.has(seq)) t.stops.set(seq, r.stop_id);
  }
  const hms = (s: number): string =>
    [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, '0')).join(':');
  const stopTimes: string[][] = [];
  const usedStops = new Set<string>();
  for (const [trip, t] of [...trips].sort(([a], [b]) => a.localeCompare(b))) {
    const sched = artifact.get(trip);
    if (!sched) throw new Error(`trip ${trip} missing from the sample artifact`);
    for (const [seq, secs] of sched) {
      const stop = t.stops.get(seq);
      if (!stop) continue;
      usedStops.add(stop);
      stopTimes.push([trip, stop, hms(secs), hms(secs), String(seq)]);
    }
  }
  for (const s of trips.values()) for (const id of s.stops.values()) usedStops.add(id);

  const routeRows = await csvRows(join(gtfsDir, 'routes.txt'), (r) => ROUTES.includes(r.route_id));
  const stopRows = await csvRows(join(gtfsDir, 'stops.txt'), (r) => usedStops.has(r.stop_id));
  const G = join(OUT, 'gtfs-mini');
  writeFileSync(join(G, 'agency.txt'), csv(['agency_id', 'agency_name', 'agency_url', 'agency_timezone'], [['BKK', 'BKK', 'https://bkk.hu', 'Europe/Budapest']]));
  writeFileSync(join(G, 'routes.txt'), csv(
    ['route_id', 'agency_id', 'route_short_name', 'route_long_name', 'route_type', 'route_color'],
    routeRows.map((r) => [r.route_id, 'BKK', r.route_short_name, r.route_desc || r.route_long_name, r.route_type, r.route_color]),
  ));
  writeFileSync(join(G, 'stops.txt'), csv(
    ['stop_id', 'stop_name', 'stop_lat', 'stop_lon'],
    stopRows.map((r) => [r.stop_id, r.stop_name, r.stop_lat, r.stop_lon]).sort((a, b) => a[0].localeCompare(b[0])),
  ));
  writeFileSync(join(G, 'calendar.txt'), csv(
    ['service_id', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'start_date', 'end_date'],
    [['DEMO', '1', '1', '1', '1', '1', '1', '1', '20261101', '20271231']],
  ));
  writeFileSync(join(G, 'trips.txt'), csv(
    ['route_id', 'service_id', 'trip_id'],
    [...trips].sort(([a], [b]) => a.localeCompare(b)).map(([trip, t]) => [t.route, 'DEMO', trip]),
  ));
  writeFileSync(join(G, 'stop_times.txt'), csv(['trip_id', 'stop_id', 'arrival_time', 'departure_time', 'stop_sequence'], stopTimes));

  console.log(`TU ${picked.length} entities, VP ${vpPicked.length}, alerts ${Math.min(ALERTS, sorted.length)}`);
  console.log(`mini GTFS: ${trips.size} trips, ${stopTimes.length} stop_times, ${stopRows.length} stops, ${routeRows.length} routes`);
}

await main();
