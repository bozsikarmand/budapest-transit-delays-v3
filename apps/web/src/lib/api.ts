// Közös kliens-oldali segédek: API-hívások + route_id → viszonylatjelzés.
// A routes.json (statikus GTFS) egyszer töltődik, modul-szinten cache-elve.

export interface RouteInfo {
  short: string;
  long: string;
  type: number;
  color: string;
}

let routesCache: Promise<Record<string, RouteInfo>> | null = null;

export function loadRoutes(): Promise<Record<string, RouteInfo>> {
  routesCache ??= fetch('/api/routes')
    .then((r) => (r.ok ? r.json() : {}))
    .catch(() => ({}));
  return routesCache;
}

/** route_id → „M3", „9", „276"… ismert jelzés. */
export async function routeName(routeId: string): Promise<string> {
  const routes = await loadRoutes();
  return routes[routeId]?.short || routeId;
}

export function routeColor(routeId: string, info?: RouteInfo): string {
  const c = info?.color;
  return c ? `#${c}` : '#58a6ff';
}

export interface MinuteLine {
  n: number;
  avg: number;
  med: number;
  p90: number;
  max: number;
  late: number;
  veh: number;
}

export interface Overview {
  perc: string | null;
  uptime: number | null;
  kpis: {
    halozati_med: number | null;
    legrosszabb: (MinuteLine & { route: string }) | null;
    legjobb: (MinuteLine & { route: string }) | null;
    jaratok_szama: number;
    kesesben: number;
    jarmuvek: number;
    riasztasok: number;
  };
  trend: Array<{ ora: string; med: number | null; late: number; n: number; veh: number }>;
  top_kesettek: Array<MinuteLine & { route: string }>;
  riasztasok: Array<{ r: string[]; h: string }>;
}

export async function loadOverview(): Promise<Overview> {
  const r = await fetch('/api/overview');
  if (!r.ok) throw new Error('overview hiba');
  return r.json();
}

export interface LineHour {
  day: string;
  hour: number;
  n: number;
  avg: number;
  med: number;
  p90: number;
  max: number;
  late: number;
  veh: number;
  res_n: number;
  stops: Array<{ stop: string; sum: number; n: number; name?: string }>;
}

export interface LineDay {
  day: string;
  n: number;
  avg: number;
  med: number;
  p90: number;
  max: number;
  late: number;
  veh: number;
  res_n: number;
}

export async function loadLine(route: string): Promise<{ hours: LineHour[]; days: LineDay[]; minutes: Array<{ t: string; med: number | null }> }> {
  const r = await fetch(`/api/line/${encodeURIComponent(route)}`);
  if (!r.ok) throw new Error('line hiba');
  return r.json();
}

export const mpPerc = (mp: number): string =>
  mp >= 600 ? `${Math.round(mp / 60)} perc` : `${mp} mp`;

export const medClass = (med: number): string =>
  med >= 300 ? 'rossz' : med >= 60 ? 'kozepes' : '';
