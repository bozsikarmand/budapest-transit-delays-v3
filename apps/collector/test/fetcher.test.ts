import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { fetchRtFeed, fixtureKey } from '../src/fetcher';
import { fixtureBytes } from './helpers';

/** Minimális Env: META KV egy Map-ből, DB csak a feed_seen INSERT OR IGNORE-t ismeri. */
function fakeEnv(kv: Record<string, Uint8Array>, extra: Partial<Env> = {}): Env {
  const seen = new Set<string>();
  return {
    META: { get: async (k: string) => (kv[k] ? kv[k].slice().buffer : null) },
    DB: {
      prepare: () => ({
        bind: (feed: string, ts: number) => ({
          run: async () => {
            const key = `${feed}|${ts}`;
            const changes = seen.has(key) ? 0 : 1;
            seen.add(key);
            return { meta: { changes } };
          },
        }),
      }),
    },
    BKK_API_KEY: '',
    ...extra,
  } as unknown as Env;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('fetchRtFeed in replay mode (FEED_SOURCE=fixtures)', () => {
  const kv = { [fixtureKey('TRIP_UPDATES')]: fixtureBytes('rt/trip_updates.pb') };

  it('reads the fixture from META without touching the network', async () => {
    const net = vi.spyOn(globalThis, 'fetch');
    const env = fakeEnv(kv, { FEED_SOURCE: 'fixtures' });
    const { entry, payload } = await fetchRtFeed(env, 'TRIP_UPDATES');
    expect(net).not.toHaveBeenCalled();
    expect(entry).toMatchObject({ result: 'NEW', status_code: 200, feed_timestamp: 1796116877, payload_bytes: 7065 });
    expect(payload?.length).toBe(7065);
  });

  it('dedups per replay minute, so every new minute yields fresh data', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-06T10:00:10Z'));
    const env = fakeEnv(kv, { FEED_SOURCE: 'fixtures' });
    expect((await fetchRtFeed(env, 'TRIP_UPDATES')).entry.result).toBe('NEW');
    expect((await fetchRtFeed(env, 'TRIP_UPDATES')).entry.result).toBe('DUPLICATE');
    vi.setSystemTime(new Date('2026-12-06T10:01:05Z'));
    expect((await fetchRtFeed(env, 'TRIP_UPDATES')).entry.result).toBe('NEW');
  });

  it('reports a missing fixture as an ERROR entry', async () => {
    const env = fakeEnv({}, { FEED_SOURCE: 'fixtures' });
    const { entry } = await fetchRtFeed(env, 'ALERTS');
    expect(entry.result).toBe('ERROR');
    expect(entry.error).toMatch(/seed:local/);
  });
});

describe('fetchRtFeed against BKK (network mocked)', () => {
  it('dedups on the feed timestamp and never leaks the key into errors', async () => {
    const body = fixtureBytes('rt/alerts.pb');
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body.slice()));
    const env = fakeEnv({}, { BKK_API_KEY: 'secret-key' });
    expect((await fetchRtFeed(env, 'ALERTS')).entry).toMatchObject({ result: 'NEW', feed_timestamp: 1796116864 });
    expect((await fetchRtFeed(env, 'ALERTS')).entry.result).toBe('DUPLICATE');
    expect(String(net.mock.calls[0][0])).toContain('key=secret-key');

    net.mockImplementation(async () => new Response('nope', { status: 403 }));
    const { entry } = await fetchRtFeed(env, 'ALERTS');
    expect(entry).toMatchObject({ result: 'ERROR', status_code: 403, error: 'HTTP 403' });

    net.mockImplementation(async () => {
      throw new TypeError('fetch failed for https://go.bkk.hu/?key=secret-key');
    });
    const failed = await fetchRtFeed(env, 'ALERTS');
    expect(failed.entry.error).toBe('Hálózati hiba: TypeError (2. kísérlet után)');
    expect(failed.entry.error).not.toContain('secret-key');
  });
});

describe('fetchRtFeed retry on transient errors', () => {
  const body = fixtureBytes('rt/trip_updates.pb');
  const abort = (): never => {
    throw new DOMException('The operation was aborted', 'AbortError');
  };

  it('retries once after a timeout and keeps the second answer', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const net = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => abort())
      .mockImplementationOnce(async () => new Response(body.slice()));
    const { entry, payload } = await fetchRtFeed(fakeEnv({}), 'TRIP_UPDATES');
    expect(net).toHaveBeenCalledTimes(2);
    expect(entry).toMatchObject({ result: 'NEW', status_code: 200, error: null });
    expect(payload?.length).toBe(body.length);
  });

  it('retries a 5xx answer but not a 4xx one', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const net = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response('busy', { status: 503 }))
      .mockImplementationOnce(async () => new Response(body.slice()));
    expect((await fetchRtFeed(fakeEnv({}), 'TRIP_UPDATES')).entry.result).toBe('NEW');
    expect(net).toHaveBeenCalledTimes(2);

    net.mockReset();
    net.mockImplementation(async () => new Response('nope', { status: 403 }));
    const { entry } = await fetchRtFeed(fakeEnv({}), 'TRIP_UPDATES');
    expect(entry).toMatchObject({ result: 'ERROR', error: 'HTTP 403' });
    expect(net).toHaveBeenCalledTimes(1);
  });

  it('does not retry when the first attempt used up the minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'));
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      vi.setSystemTime(new Date('2026-12-17T10:00:31Z'));
      return abort();
    });
    const { entry } = await fetchRtFeed(fakeEnv({}), 'TRIP_UPDATES');
    expect(net).toHaveBeenCalledTimes(1);
    expect(entry).toMatchObject({ result: 'ERROR', error: 'Hálózati hiba: AbortError' });
  });
});
