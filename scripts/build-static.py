#!/usr/bin/env python3
"""
KFG v3 – statikus GTFS artifact-építő (GitHub Actions futtatja, de lokálisan is).

Letölti a BKK statikus GTFS zipet és NAPRA SZŰRT, tömör artefaktet készít
(a teljes zip ~284 ezer járatot tartalmaz több szolgáltatási naphoz –
a napi szűrés ~10-15 MB-ra húzza a binárist):
  stop_times_{YYYYMMDD}.bin – a resolver lookupja:
                   trip_id → [(stop_sequence, dep_secs)] a SZOLGÁLTATÁSI NAPRA
  stops.json     – stop_id → {name, lat, lon}        (a frontendnek + resolvernek)
  routes.json    – route_id → {short, long, type, color}

A bináris formátum (little-endian):
  fejléc: magic(4) 'KFG1', verzió(u8), trip_count(u32), stops_count(u32),
          index_off(u32), data_off(u32)
  index:  trip_count × { id_len(u8), id(bytes), route_idx(u16), n_stops(u16), data_off(u32) }
  data:   n_stops × { dep_secs(u32), stop_seq(u16) }   (rendezve stop_seq szerint)

A késésfeloldáshoz a trip start_date kell még (a feedből jön); a dep_secs
a szolgáltatási nap éjféljéhez relatív.

Használat:  python3 scripts/build-static.py [--out-dir out/] [--date YYYYMMDD] [--tomorrow]
"""

import csv
import io
import json
import struct
import sys
import urllib.request
import zipfile
from datetime import date, timedelta
from pathlib import Path

GTFS_ZIP_URL = 'https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip'


def download_zip(cache: Path) -> Path:
    cache.parent.mkdir(parents=True, exist_ok=True)
    if cache.exists():
        print(f'↳ zip cache-ből: {cache}')
        return cache
    print(f'↳ zip letöltése: {GTFS_ZIP_URL}')
    with urllib.request.urlopen(GTFS_ZIP_URL, timeout=300) as r:
        cache.write_bytes(r.read())
    print(f'  {cache.stat().st_size / 1e6:.1f} MB')
    return cache


def read_csv(z: zipfile.ZipFile, name: str):
    with z.open(name) as f:
        return list(csv.DictReader(io.TextIOWrapper(f, encoding='utf-8-sig')))


def hhmmss_to_secs(s: str) -> int:
    h, m, sec = (int(x) for x in s.strip().split(':'))
    return h * 3600 + m * 60 + sec


def active_service_ids(z: zipfile.ZipFile, day: date) -> set[str]:
    """Mely service_id-k aktívak az adott napon (calendar + calendar_dates)."""
    ymd = day.strftime('%Y%m%d')
    dow = day.weekday()  # 0 = hétfő
    active: set[str] = set()

    try:
        for row in read_csv(z, 'calendar.txt'):
            start = row['start_date']
            end = row['end_date']
            if start <= ymd <= end and row.get(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'][dow]) == '1':
                active.add(row['service_id'])
    except KeyError:
        pass

    try:
        for row in read_csv(z, 'calendar_dates.txt'):
            if row['date'] == ymd:
                if row['exception_type'] == '1':
                    active.add(row['service_id'])
                elif row['exception_type'] == '2' and row['service_id'] in active:
                    active.discard(row['service_id'])
    except KeyError:
        pass

    return active


def main() -> None:
    out_dir = Path('out')
    args = sys.argv[1:]
    if '--out-dir' in args:
        out_dir = Path(args[args.index('--out-dir') + 1])
    out_dir.mkdir(parents=True, exist_ok=True)

    if '--date' in args:
        target = date(*(int(p) for p in args[args.index('--date') + 1].split('-')))
    elif '--tomorrow' in args:
        target = date.today() + timedelta(days=1)
    else:
        target = date.today()
    ymd = target.strftime('%Y%m%d')
    print(f'↳ szolgáltatási nap: {ymd} ({target.strftime("%A")})')

    zip_path = download_zip(Path('/tmp/opencode/kfg-gtfs-cache/budapest_gtfs.zip'))
    z = zipfile.ZipFile(zip_path)

    print('↳ routes.txt')
    routes = read_csv(z, 'routes.txt')
    routes_json = {
        r['route_id']: {
            'short': r.get('route_short_name', ''),
            'long': r.get('route_long_name', ''),
            'type': int(r.get('route_type', 0) or 0),
            'color': r.get('route_color', ''),
        }
        for r in routes
    }
    route_ids = sorted(routes_json)
    route_idx = {rid: i for i, rid in enumerate(route_ids)}

    print('↳ stops.txt')
    stops = read_csv(z, 'stops.txt')
    stops_json = {
        s['stop_id']: {
            'name': s.get('stop_name', ''),
            'lat': float(s.get('stop_lat', 0) or 0),
            'lon': float(s.get('stop_lon', 0) or 0),
        }
        for s in stops
    }

    print('↳ calendar szűrés')
    active = active_service_ids(z, target)
    print(f'  aktív service_id-k: {len(active)}')

    print('↳ trips.txt (napi szűrés)')
    trips = read_csv(z, 'trips.txt')
    trip_route: dict[str, int] = {}
    for t in trips:
        if t.get('service_id') not in active:
            continue
        rid = t['route_id']
        if rid in route_idx:
            trip_route[t['trip_id']] = route_idx[rid]
    print(f'  napi járatok: {len(trip_route)}')

    print('↳ stop_times.txt')
    by_trip: dict[str, list[tuple[int, int]]] = {}
    with z.open('stop_times.txt') as f:
        for row in csv.DictReader(io.TextIOWrapper(f, encoding='utf-8-sig')):
            tid = row['trip_id']
            if tid not in trip_route:
                continue
            try:
                seq = int(row['stop_sequence'])
                dep = row.get('departure_time') or row.get('arrival_time') or ''
                if not dep:
                    continue
                secs = hhmmss_to_secs(dep)
            except (ValueError, KeyError):
                continue
            by_trip.setdefault(tid, []).append((seq, secs))

    # bináris összeállítás
    index_entries = []
    data = bytearray()
    for tid in sorted(by_trip):
        entries = sorted(by_trip[tid])
        off = len(data)
        for seq, secs in entries:
            data += struct.pack('<IH', secs, seq)
        index_entries.append((tid, trip_route[tid], len(entries), off))

    header_size = 4 + 1 + 4 + 4 + 4 + 4
    index_off = header_size
    index_len = sum(1 + len(tid.encode()) + 2 + 2 + 4 for tid, _, _, _ in index_entries)
    data_off = index_off + index_len

    blob = bytearray()
    blob += b'KFG1'
    blob += struct.pack('<B', 1)
    blob += struct.pack('<I', len(index_entries))
    blob += struct.pack('<I', len(stops_json))
    blob += struct.pack('<I', index_off)
    blob += struct.pack('<I', data_off)
    assert len(blob) == index_off
    for tid, ridx, n, off in index_entries:
        tb = tid.encode()
        blob += struct.pack('<B', len(tb)) + tb
        blob += struct.pack('<HHI', ridx, n, off)
    blob += data

    bin_name = f'stop_times_{ymd}.bin'
    (out_dir / bin_name).write_bytes(bytes(blob))
    (out_dir / 'stops.json').write_text(json.dumps(stops_json, ensure_ascii=False, separators=(',', ':')))
    (out_dir / 'routes.json').write_text(
        json.dumps({'order': route_ids, 'routes': routes_json}, ensure_ascii=False, separators=(',', ':'))
    )
    meta = {
        'service_day': ymd,
        'trips': len(index_entries),
        'stops': len(stops_json),
        'routes': len(route_ids),
        'bin_bytes': len(blob),
    }
    (out_dir / 'meta.json').write_text(json.dumps(meta))

    print(f'✓ {bin_name}: {len(blob) / 1e6:.1f} MB, {len(index_entries)} járat')
    print(f'✓ stops.json: {len(stops)} megálló, routes.json: {len(route_ids)} vonal')
    print(json.dumps(meta))


if __name__ == '__main__':
    main()
