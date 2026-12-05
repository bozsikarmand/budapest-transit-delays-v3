import { describe, expect, it } from 'vitest';
import { extractFeedTimestamp, readVarint } from '../src/protobuf';
import { bf, cat, feed, fixtureBytes, varint, vf } from './helpers';

describe('readVarint', () => {
  it('reads single- and multi-byte values', () => {
    expect(readVarint(new Uint8Array([0x01]), 0)).toEqual([1, 1]);
    expect(readVarint(new Uint8Array([0xac, 0x02]), 0)).toEqual([300, 2]);
  });

  it('keeps precision above 2^32 (GTFS-RT epoch timestamps, uint64 fields)', () => {
    const big = 2 ** 40 + 12345;
    expect(readVarint(new Uint8Array(varint(big)), 0)).toEqual([big, varint(big).length]);
  });

  it('starts at the given offset', () => {
    expect(readVarint(new Uint8Array([0xff, 0x96, 0x01]), 1)).toEqual([150, 3]);
  });
});

describe('extractFeedTimestamp', () => {
  it('reads FeedHeader.timestamp from the committed BKK samples', () => {
    expect(extractFeedTimestamp(fixtureBytes('rt/trip_updates.pb'))).toBe(1796116877);
    expect(extractFeedTimestamp(fixtureBytes('rt/vehicle_positions.pb'))).toBe(1796116880);
    expect(extractFeedTimestamp(fixtureBytes('rt/alerts.pb'))).toBe(1796116864);
  });

  it('skips unrelated fields before and inside the header', () => {
    const header = bf(1, cat(bf(1, '2.0'), vf(2, 0), vf(3, 1_700_000_000)));
    const payload = cat(vf(9, 42), bf(7, 'x'), header);
    expect(extractFeedTimestamp(payload)).toBe(1_700_000_000);
  });

  it('returns null without a timestamp, for empty input and for garbage', () => {
    expect(extractFeedTimestamp(bf(1, bf(1, '2.0')))).toBeNull();
    expect(extractFeedTimestamp(new Uint8Array())).toBeNull();
    expect(extractFeedTimestamp(new Uint8Array([0x0f, 0xff, 0xff]))).toBeNull(); // wire-type 7
  });

  it('does not need the entities (header-only scan)', () => {
    const payload = feed(1234, bf(1, 'e1'));
    expect(extractFeedTimestamp(payload)).toBe(1234);
  });
});
