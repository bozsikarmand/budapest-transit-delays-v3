/**
 * Statikus GTFS segédadatok (META KV-ből, 24 órás cache-csel).
 * A stops.json/routes.json a GitLab CI által épített artifactek.
 */

import type { Env } from './env';

export async function loadStops(env: Env): Promise<Record<string, { name: string; lat: number; lon: number }> | null> {
  const cached = await env.META.get('static:stops');
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch {
      // sérült cache – újratöltjük
    }
  }
  const raw = await env.META.get('stops.json');
  if (!raw) return null;
  await env.META.put('static:stops', raw, { expirationTtl: 24 * 3600 });
  return JSON.parse(raw);
}

export async function loadRoutes(env: Env): Promise<Record<string, { short: string; long: string; type: number; color: string }> | null> {
  const cached = await env.META.get('static:routes');
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      return parsed.routes ?? parsed; // a fájl {"order":[...],"routes":{...}} csomagolású lehet
    } catch {
      // sérült cache – újratöltjük
    }
  }
  const raw = await env.META.get('routes.json');
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  const flat = parsed.routes ?? parsed;
  await env.META.put('static:routes', JSON.stringify(flat), { expirationTtl: 24 * 3600 });
  return flat;
}
