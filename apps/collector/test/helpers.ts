/**
 * Teszt-segédek: minimális protobuf-ENCODER a szintetikus GTFS-RT üzenetekhez
 * és a repóban lévő fixture-ök betöltése (fixtures/ a repó gyökerében).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FIXTURES = fileURLToPath(new URL('../../../fixtures/', import.meta.url));

export function fixtureBytes(path: string): Uint8Array {
  return new Uint8Array(readFileSync(FIXTURES + path));
}

export function fixtureText(path: string): string {
  return readFileSync(FIXTURES + path, 'utf8');
}

/** Önálló ArrayBuffer (a StaticLookup a teljes buffert nézi, nem egy szeletet). */
export function fixtureBuffer(path: string): ArrayBuffer {
  const b = readFileSync(FIXTURES + path);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

export function varint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

const enc = new TextEncoder();
type Part = Uint8Array | number[];

export function cat(...parts: Part[]): Uint8Array {
  const arrs = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
  const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

/** varint mező */
export const vf = (field: number, value: number): Uint8Array => cat(varint(field * 8), varint(value));
/** length-delimited mező (üzenet vagy string) */
export const bf = (field: number, value: Uint8Array | string): Uint8Array => {
  const v = typeof value === 'string' ? enc.encode(value) : value;
  return cat(varint(field * 8 + 2), varint(v.length), v);
};
/** fixed32 float mező */
export const ff = (field: number, value: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, value, true);
  return cat(varint(field * 8 + 5), b);
};

// --- GTFS-RT építőkockák ---------------------------------------------------

export const header = (ts: number): Uint8Array => bf(1, cat(bf(1, '2.0'), vf(3, ts)));
export const feed = (ts: number, ...entities: Uint8Array[]): Uint8Array =>
  cat(header(ts), ...entities.map((e) => bf(2, e)));
export const entity = (id: string, kind: 'tu' | 'vp' | 'alert', body: Uint8Array): Uint8Array =>
  cat(bf(1, id), bf(kind === 'tu' ? 3 : kind === 'vp' ? 4 : 5, body));

export const tripDesc = (tripId: string, routeId: string, startDate = '20261201'): Uint8Array =>
  bf(1, cat(bf(1, tripId), bf(3, startDate), bf(5, routeId)));

/** StopTimeUpdate; ha `sched` adott, realcity (1006) menetrendi horgonnyal. */
export function stu(seq: number, stopId: string, estDep: number, sched?: number): Uint8Array {
  const parts = [vf(1, seq), bf(3, vf(2, estDep)), bf(4, stopId)];
  if (sched !== undefined) parts.push(bf(1006, bf(2, vf(2, sched))));
  return cat(...parts);
}

export const tripUpdate = (tripId: string, routeId: string, stus: Uint8Array[], vehicleId = 'V1'): Uint8Array =>
  cat(tripDesc(tripId, routeId), ...stus.map((s) => bf(2, s)), bf(3, bf(1, vehicleId)));
