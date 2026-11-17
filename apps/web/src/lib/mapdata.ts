// A térkép adatforrása: /api/map + route színek/rövid nevek.
import { loadRoutes, type RouteInfo } from './api';

export interface Vehicle {
  route: string;
  lat: number;
  lon: number;
  vid: string;
}

export async function loadMap(): Promise<{ perc: string | null; vehicles: Vehicle[]; routes: Record<string, RouteInfo> }> {
  const [mapRes, routes] = await Promise.all([fetch('/api/map'), loadRoutes()]);
  const d = mapRes.ok ? await mapRes.json() : { perc: null, vehicles: [] };
  return { perc: d.perc ?? null, vehicles: d.vehicles ?? [], routes };
}
