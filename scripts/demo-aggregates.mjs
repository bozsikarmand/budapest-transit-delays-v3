#!/usr/bin/env node
/**
 * SZINTETIKUS demó-aggregátumok a helyi D1-be (scripts/seed-local.sh hívja).
 *
 * A perces adat (minute_compact, alert_log, térkép) a replay-módú gyűjtésből
 * jön; az órai/napi táblákat élesben a kesesfigyelo-tasks Worker vezeti le,
 * ami lokálisan nem fut. Hogy a vonal-, elemzés- és naptár-oldalak azonnal
 * mutassanak valamit, ez a szkript kitalált, de hihető számokat ír a
 * fixtures/gtfs-mini 4 vonalára az elmúlt 48 órára / 14 napra.
 * NEM mért adat – csak a felület kipróbálásához.
 *
 * Kimenet: SQL a stdout-ra (INSERT OR REPLACE, újrafuttatható).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MINI = fileURLToPath(new URL('../fixtures/gtfs-mini/', import.meta.url));
const rows = (f) => readFileSync(MINI + f, 'utf8').trim().split('\n').slice(1).map((l) => l.split(','));

// vonal → a mini GTFS-ben előforduló megállói
const routeOfTrip = new Map(rows('trips.txt').map(([route, , trip]) => [trip, route]));
const stopsByRoute = new Map();
for (const [trip, stop] of rows('stop_times.txt')) {
  const route = routeOfTrip.get(trip);
  if (!stopsByRoute.has(route)) stopsByRoute.set(route, new Set());
  stopsByRoute.get(route).add(stop);
}

// determinisztikus álvéletlen (mulberry32), hogy két futás ugyanazt adja
let seed = 20261201;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const q = (s) => (s === null ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`);

/** Budapesti napszak-profil: csúcsidőben nagyobb késés és több jármű. */
function hourStats(route, hourUtc, base) {
  const local = (hourUtc + 1) % 24;
  const night = local < 5;
  const peak = (local >= 7 && local <= 9) || (local >= 15 && local <= 18);
  const factor = night ? 0.4 : peak ? 1.8 : 1;
  const veh = Math.round((night ? 3 : peak ? 22 : 14) * (0.8 + rnd() * 0.4));
  const n = veh * 55;
  const med = Math.round(base * factor * (0.7 + rnd() * 0.6));
  const avg = Math.round(med * 1.25);
  const p90 = Math.round(med * 3 + 60);
  const max = Math.round(p90 * (1.5 + rnd()));
  const late = Math.round(n * Math.min(0.5, (med / 600) * factor * 0.3));
  return { n, avg, med, p90, max, late, veh, res_n: Math.round(n * 0.6) };
}

const BASE = { '3010': 45, '3470': 70, '1005': 110, '4780': 60 }; // medián késés mp, nappal
const routes = [...stopsByRoute.keys()].sort();
const now = new Date();
const out = ['-- szintetikus demó-adat (scripts/demo-aggregates.mjs)'];

// line_hour + network_hour + resolve_hour: az elmúlt 48 óra (a mostani órával)
for (let h = 47; h >= 0; h--) {
  const t = new Date(now.getTime() - h * 3600_000);
  const day = dayOf(t);
  const hour = t.getUTCHours();
  const all = [];
  for (const route of routes) {
    const s = hourStats(route, hour, BASE[route] ?? 60);
    all.push(s);
    const stops = [...stopsByRoute.get(route)]
      .map((stop) => ({ stop, n: 1 + Math.floor(rnd() * 20) }))
      .map((x) => ({ ...x, sum: Math.round(x.n * s.med * (0.5 + rnd() * 2)) }))
      .sort((a, b) => b.sum - a.sum)
      .slice(0, 30);
    out.push(
      `INSERT OR REPLACE INTO line_hour (day, hour, route_id, n, avg, med, p90, max, late, veh, stops_json, res_n) VALUES ` +
        `(${q(day)}, ${hour}, ${q(route)}, ${s.n}, ${s.avg}, ${s.med}, ${s.p90}, ${s.max}, ${s.late}, ${s.veh}, ${q(JSON.stringify(stops))}, ${s.res_n});`,
    );
  }
  const meds = all.map((s) => s.med).sort((a, b) => a - b);
  const sum = (k) => all.reduce((acc, s) => acc + s[k], 0);
  out.push(
    `INSERT OR REPLACE INTO network_hour (day, hour, med, late, n, veh) VALUES ` +
      `(${q(day)}, ${hour}, ${meds[Math.floor(meds.length / 2)]}, ${sum('late')}, ${sum('n')}, ${sum('veh')});`,
  );
  const total = sum('n');
  out.push(
    `INSERT OR REPLACE INTO resolve_hour (day, hour, total, resolved) VALUES ` +
      `(${q(day)}, ${hour}, ${total}, ${Math.round(total * (0.97 + rnd() * 0.03))});`,
  );
}

// line_day: az elmúlt 14 nap (a mai nélkül)
for (let d = 14; d >= 1; d--) {
  const day = dayOf(new Date(now.getTime() - d * 86_400_000));
  for (const route of routes) {
    const hours = Array.from({ length: 24 }, (_, hh) => hourStats(route, hh, BASE[route] ?? 60));
    const n = hours.reduce((a, s) => a + s.n, 0);
    const meds = hours.map((s) => s.med).sort((a, b) => a - b);
    const avg = Math.round(hours.reduce((a, s) => a + s.avg * s.n, 0) / n);
    out.push(
      `INSERT OR REPLACE INTO line_day (day, route_id, n, avg, med, p90, max, late, veh, res_n) VALUES ` +
        `(${q(day)}, ${q(route)}, ${n}, ${avg}, ${meds[12]}, ${Math.max(...hours.map((s) => s.p90))}, ` +
        `${Math.max(...hours.map((s) => s.max))}, ${hours.reduce((a, s) => a + s.late, 0)}, ` +
        `${Math.max(...hours.map((s) => s.veh))}, ${hours.reduce((a, s) => a + s.res_n, 0)});`,
    );
  }
}

process.stdout.write(out.join('\n') + '\n');
