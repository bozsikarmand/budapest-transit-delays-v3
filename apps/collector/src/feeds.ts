/**
 * BKK FUTÁR GTFS-RT feedek.
 * URL-ek a v2-es KfgSeederből portolva.
 */

export const FEED_URLS = {
  TRIP_UPDATES: 'https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/TripUpdates.pb',
  VEHICLE_POSITIONS: 'https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/VehiclePositions.pb',
  ALERTS: 'https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/Alerts.pb',
  GTFS_ZIP: 'https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip',
} as const;

export type RtFeedType = 'TRIP_UPDATES' | 'VEHICLE_POSITIONS' | 'ALERTS';

/** Percenként lekérdezett valós idejű feedek (fix sorrend a kiszámítható naplóhoz). */
export const RT_FEEDS: readonly RtFeedType[] = ['TRIP_UPDATES', 'VEHICLE_POSITIONS', 'ALERTS'];
