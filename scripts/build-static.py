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

A bináris formátum (little-endian), KFG2 – hash-bucket indexszel:
  fejléc: magic(4) 'KFG2', verzió(u8)=2, trip_count(u32), stops_count(u32),
          index_off(u32), data_off(u32), bucket_off(u32)
  index:  trip_count × { id_len(u8), id(bytes), route_idx(u16), n_stops(u16), data_off(u32) }
          – (djb2(id) & 0xFFFF, id) szerint rendezve
  data:   n_stops × { dep_secs(u32), stop_seq(u16) }   (rendezve stop_seq szerint)
  bucket: 65537 × u32 – byte-offset az index-sávban (bucket[h] → első bejegyzés
          hash h-val; a 65536. a sáv vége). Keresés: O(bucket-méret).

A késésfeloldáshoz a trip start_date kell még (a feedből jön); a dep_secs
a szolgáltatási nap éjféljéhez relatív.

Használat:  python3 scripts/build-static.py [--out-dir out/] [--date YYYY-MM-DD] [--tomorrow]
                                            [--zip helyi.zip | --gtfs-dir könyvtár/]
  --zip       letöltés helyett egy helyi GTFS zip
  --gtfs-dir  kicsomagolt GTFS (pl. a tesztekhez: fixtures/gtfs-mini)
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


class DirSource:
    """Kicsomagolt GTFS-könyvtár a ZipFile.open() felületével."""

    def __init__(self, root: Path):
        self.root = root

    def open(self, name: str):
        path = self.root / name
        if not path.exists():
            raise KeyError(name)  # a zipfile is KeyError-t dob hiányzó fájlra
        return open(path, 'rb')


def read_csv(z, name: str):
    with z.open(name) as f:
        return list(csv.DictReader(io.TextIOWrapper(f, encoding='utf-8-sig')))


def hhmmss_to_secs(s: str) -> int:
    h, m, sec = (int(x) for x in s.strip().split(':'))
    return h * 3600 + m * 60 + sec


def djb2(bs: bytes) -> int:
    h = 5381
    for b in bs:
        h = ((h << 5) + h + b) & 0xFFFFFFFF
    return h


BUCKET_N = 65536


def active_service_ids(z, day: date) -> set[str]:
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

    if '--gtfs-dir' in args:
        z = DirSource(Path(args[args.index('--gtfs-dir') + 1]))
    elif '--zip' in args:
        z = zipfile.ZipFile(args[args.index('--zip') + 1])
    else:
        z = zipfile.ZipFile(download_zip(Path('/tmp/opencode/kfg-gtfs-cache/budapest_gtfs.zip')))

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

    # bináris összeállítás: (djb2(id)&0xFFFF, id) szerint rendezett index
    # + 65537 u32 byte-offset bucket (O(1) hash-ugrás, rövid bucket-scan)
    index_entries = []
    data = bytearray()
    for tid in sorted(by_trip):
        entries = sorted(by_trip[tid])
        off = len(data)
        for seq, secs in entries:
            data += struct.pack('<IH', secs, seq)
        index_entries.append((tid, trip_route[tid], len(entries), off))

    ordered = sorted(index_entries, key=lambda e: (djb2(e[0].encode()) & 0xFFFF, e[0]))

    index_blob = bytearray()
    bucket_offsets: list[int] = [0] * (BUCKET_N + 1)
    cur_hash = 0
    for tid, ridx, n, off in ordered:
        h = djb2(tid.encode()) & 0xFFFF
        while cur_hash <= h:
            bucket_offsets[cur_hash] = len(index_blob)
            cur_hash += 1
        tb = tid.encode()
        index_blob += struct.pack('<B', len(tb)) + tb
        index_blob += struct.pack('<HHI', ridx, n, off)
    while cur_hash <= BUCKET_N:
        bucket_offsets[cur_hash] = len(index_blob)
        cur_hash += 1

    header_size = 4 + 1 + 4 + 4 + 4 + 4 + 4
    index_off = header_size
    data_off = index_off + len(index_blob)
    bucket_off = data_off + len(data)

    blob = bytearray()
    blob += b'KFG2'
    blob += struct.pack('<B', 2)
    blob += struct.pack('<I', len(ordered))
    blob += struct.pack('<I', len(stops_json))
    blob += struct.pack('<I', index_off)
    blob += struct.pack('<I', data_off)
    blob += struct.pack('<I', bucket_off)
    assert len(blob) == index_off
    blob += index_blob
    blob += data
    for bo in bucket_offsets:
        blob += struct.pack('<I', bo)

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
