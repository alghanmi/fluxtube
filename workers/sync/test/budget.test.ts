import { env as testEnv } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import {
  DEFAULT_REQUEST_LIMIT,
  RESERVED_FOR_REPORTING,
  RequestBudget,
  RequestBudgetError,
  parseRequestLimit,
} from '../src/budget';
import { QueueState } from '../src/state';
import type { RunSummary } from '../src/sync';
import type { Env } from '../src/types';
import { resetV1Schema } from './testdb';

// Whole runs against a network that, like Cloudflare on the Free plan, fails
// every external request after the 50th.

const db = (testEnv as unknown as { DB: D1Database }).DB;
const MINIFLUX = 'https://miniflux.example.test';
const LOKI = 'https://loki.example.test';
const OTLP = 'https://otlp.example.test';
const PING = 'https://ping.example.test/check';
const TRIGGER = 'trigger-token';
const PASS2_DUE = Date.UTC(2026, 0, 1); // a multiple of 2 h since the epoch
const PASS2_NOT_DUE = PASS2_DUE + 30 * 60_000;

const QUEUE_SCHEMA = `CREATE TABLE IF NOT EXISTS queue (
  miniflux_entry_id   INTEGER NOT NULL,
  youtube_video_id    TEXT    NOT NULL,
  youtube_playlist_id TEXT    NOT NULL,
  playlist_item_id    TEXT    NOT NULL,
  added_at            INTEGER NOT NULL,
  PRIMARY KEY (miniflux_entry_id, youtube_playlist_id)
)`;

const video = (n: number): string => `v${String(n).padStart(10, '0')}`;
const range = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => from + i);

interface Net {
  requests: number;
  inserted: string[];
  /** Entry ids of each mark-read request. */
  marked: number[][];
  pings: string[];
  /** The `sync_complete` line shipped to the log sink. */
  summary: () => RunSummary | undefined;
  metric: (name: string) => number | undefined;
}

function stubNetwork(opts: {
  /** Unread entry ids per category id; entry n links to video n. */
  unread: Record<number, number[]>;
  shorts?: boolean;
  playlists: Record<string, number[]>;
  limit?: number;
}): Net {
  const read = new Set<number>();
  const playlists = structuredClone(opts.playlists);
  const logs: Record<string, unknown>[] = [];
  const metrics = new Map<string, number>();
  const net: Net = {
    requests: 0,
    inserted: [],
    marked: [],
    pings: [],
    summary: () => logs.find((l) => l['event'] === 'sync_complete') as RunSummary | undefined,
    metric: (name) => metrics.get(name),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      net.requests++;
      if (net.requests > (opts.limit ?? 50)) throw new Error('Too many subrequests.');
      const url = new URL(input instanceof Request ? input.url : String(input));
      const body = (): unknown => JSON.parse(String(init?.body));
      if (url.origin === MINIFLUX && url.pathname === '/v1/categories') {
        return Response.json(Object.keys(opts.unread).map((id) => ({ id: +id, title: `C${id}` })));
      }
      if (url.origin === MINIFLUX && init?.method === 'PUT') {
        const ids = (body() as { entry_ids: number[] }).entry_ids;
        net.marked.push(ids);
        ids.forEach((id) => read.add(id));
        return new Response(null, { status: 204 });
      }
      if (url.origin === MINIFLUX) {
        const offset = Number(url.searchParams.get('offset'));
        const ids = (opts.unread[Number(url.searchParams.get('category_id'))] ?? [])
          .filter((id) => !read.has(id))
          .slice(offset, offset + 100);
        const path = opts.shorts ? 'shorts/' : 'watch?v=';
        return Response.json({
          entries: ids.map((id) => ({
            id,
            title: `t${id}`,
            url: `https://www.youtube.com/${path}${video(id)}`,
            status: 'unread',
          })),
        });
      }
      if (url.href === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'at' });
      }
      if (url.pathname.endsWith('/playlistItems') && init?.method === 'POST') {
        const { snippet } = body() as {
          snippet: { playlistId: string; resourceId: { videoId: string } };
        };
        net.inserted.push(snippet.resourceId.videoId);
        return Response.json({ id: `PI-${snippet.resourceId.videoId}` });
      }
      if (url.pathname.endsWith('/playlistItems')) {
        const all = playlists[url.searchParams.get('playlistId') ?? ''] ?? [];
        const at = Number(url.searchParams.get('pageToken') ?? 0);
        return Response.json({
          items: all.slice(at, at + 50).map((n) => ({
            id: `PI-${video(n)}`,
            contentDetails: { videoId: video(n) },
          })),
          ...(at + 50 < all.length ? { nextPageToken: String(at + 50) } : {}),
        });
      }
      if (url.origin === LOKI) {
        const { streams } = body() as { streams: { values: [string, string][] }[] };
        for (const s of streams) {
          for (const [, line] of s.values) logs.push(JSON.parse(line) as Record<string, unknown>);
        }
        return new Response(null, { status: 204 });
      }
      if (url.origin === OTLP) {
        const payload = body() as {
          resourceMetrics: {
            scopeMetrics: {
              metrics: { name: string; gauge: { dataPoints: { asDouble: number }[] } }[];
            }[];
          }[];
        };
        for (const m of payload.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? []) {
          metrics.set(m.name, m.gauge.dataPoints[0]?.asDouble ?? NaN);
        }
        return Response.json({});
      }
      if (url.href.startsWith(PING)) {
        net.pings.push(url.href.slice(PING.length));
        return new Response('OK');
      }
      throw new Error(`unexpected fetch in test: ${url.href}`);
    }),
  );
  return net;
}

function envWith(playlists: string[], extra: Partial<Env> = {}, skipShorts = false): Env {
  return {
    DB: db,
    MINIFLUX_URL: MINIFLUX,
    MINIFLUX_API_TOKEN: 'mf-token',
    CATEGORY_PLAYLIST_MAPPING: JSON.stringify(
      playlists.map((playlist_id, i) => ({
        category: `C${i + 1}`,
        playlist_id,
        skip_shorts: skipShorts,
      })),
    ),
    YOUTUBE_CLIENT_ID: 'yt-cid',
    YOUTUBE_CLIENT_SECRET: 'yt-cs',
    YOUTUBE_REFRESH_TOKEN: 'yt-rt',
    MANUAL_TRIGGER_TOKEN: TRIGGER,
    HEARTBEAT_URL: PING,
    GRAFANA_LOKI_URL: LOKI,
    GRAFANA_LOKI_USER: 'u',
    GRAFANA_LOKI_TOKEN: 't',
    GRAFANA_OTLP_URL: OTLP,
    GRAFANA_OTLP_USER: 'u',
    GRAFANA_OTLP_TOKEN: 't',
    ...extra,
  };
}

async function runScheduled(env: Env, scheduledTime: number): Promise<void> {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const controller = { scheduledTime, cron: '*/30 * * * *', noRetry: () => {} };
  await worker.scheduled(controller as unknown as ScheduledController, env, ctx);
  await Promise.all(pending);
}

/** Track entries n..n+count-1 in a playlist, as if earlier runs had added them. */
async function track(playlistId: string, ids: number[]): Promise<void> {
  const state = new QueueState(db);
  for (const id of ids) {
    await state.insert({
      minifluxEntryId: id,
      youtubeVideoId: video(id),
      youtubePlaylistId: playlistId,
      playlistItemId: `PI-${video(id)}`,
      addedAt: 1,
    });
  }
}

beforeEach(async () => {
  await resetV1Schema(db);
  await db.prepare('DROP TABLE IF EXISTS queue').run();
  await db.prepare(QUEUE_SCHEMA).run();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('RequestBudget', () => {
  it('refuses a request that would use the reporting reserve', () => {
    const budget = new RequestBudget(20);
    for (let i = 0; i < 20 - RESERVED_FOR_REPORTING; i++) budget.spend();
    expect(budget.remaining).toBe(0);
    expect(() => budget.spend()).toThrow(RequestBudgetError);
    expect(budget.used).toBe(20 - RESERVED_FOR_REPORTING);
  });

  it('falls back to the Free plan limit for anything unusable', () => {
    for (const raw of [undefined, '', ' ', 'abc', '0', '-5', '19', '50.5']) {
      expect(parseRequestLimit(raw)).toBe(DEFAULT_REQUEST_LIMIT);
    }
    expect(parseRequestLimit(' 10000 ')).toBe(10_000);
  });
});

describe('a run near the external request limit', () => {
  it('with 100 new videos: stays within the limit, still reports, leaves the rest unread', async () => {
    const net = stubNetwork({ unread: { 1: range(1, 100) }, playlists: { PLa: [] } });
    await runScheduled(envWith(['PLa']), PASS2_NOT_DUE);

    expect(net.requests).toBeLessThanOrEqual(50);
    expect(net.pings).toEqual(['/start', '']);
    const summary = net.summary();
    expect(summary?.added).toBe(net.inserted.length);
    expect(summary?.added).toBeGreaterThanOrEqual(35);
    expect(summary?.deferred).toBe(100 - net.inserted.length);
    expect(summary).toMatchObject({ entry_errors: 0, pairs_skipped: 0 });
    expect(net.marked).toEqual([]);
    expect(net.metric('fluxtube.items.deferred')).toBe(summary?.deferred);
    expect(net.metric('fluxtube.requests.used')).toBe(summary?.requests_used);
  });

  it('EXTERNAL_REQUEST_LIMIT raises the limit', async () => {
    const net = stubNetwork({
      unread: { 1: range(1, 100) },
      playlists: { PLa: [] },
      limit: 10_000,
    });
    await runScheduled(envWith(['PLa'], { EXTERNAL_REQUEST_LIMIT: '10000' }), PASS2_NOT_DUE);
    expect(net.inserted).toHaveLength(100);
    expect(net.summary()?.deferred).toBe(0);
  });

  it('Pass 1 leaves enough for Pass 2 to confirm and process a removal', async () => {
    // PLb: 200 tracked videos, of which the user removed 1..60.
    await track('PLb', range(1, 200));
    const net = stubNetwork({
      unread: { 1: range(1001, 100), 2: range(1, 200) },
      playlists: { PLa: [], PLb: range(61, 140) },
    });
    await runScheduled(envWith(['PLa', 'PLb']), PASS2_DUE);

    expect(net.requests).toBeLessThanOrEqual(50);
    expect(net.inserted.length).toBeGreaterThan(0);
    expect(net.marked).toEqual([range(1, 60)]); // one request for all sixty
    expect(net.summary()).toMatchObject({
      marked_read: 60,
      pass2_pending_removals: 0,
      pairs_skipped: 0,
    });
  });

  it('a playlist too large to confirm keeps its rows and is reported, without starving others', async () => {
    // 1,500 videos = 30 pages: one listing fits in a run, two do not.
    await track('PLbig', range(1, 1500));
    await track('PLsmall', [5001]);
    const net = stubNetwork({
      unread: { 1: [], 2: [] },
      playlists: { PLbig: range(2, 1499), PLsmall: [] },
    });
    await runScheduled(envWith(['PLbig', 'PLsmall']), PASS2_DUE);

    expect(net.requests).toBeLessThanOrEqual(50);
    expect(net.pings).toEqual(['/start', '']);
    expect(net.marked).toEqual([[5001]]);
    expect(net.summary()).toMatchObject({ marked_read: 1, pairs_skipped: 1 });
    const rows = await new QueueState(db).rowCounts();
    expect(rows).toEqual(new Map([['PLbig', 1500]]));
  });

  it('a backlog in one mapping does not make a later one count as skipped', async () => {
    await track('PLb', range(1, 500));
    const net = stubNetwork({
      unread: { 1: range(1001, 100), 2: [2001] },
      playlists: { PLa: [], PLb: range(1, 500) },
    });
    await runScheduled(envWith(['PLa', 'PLb']), PASS2_NOT_DUE);

    expect(net.requests).toBeLessThanOrEqual(50);
    const summary = net.summary();
    expect(summary?.pairs_skipped).toBe(0);
    expect(summary?.deferred).toBe(101 - net.inserted.length);
  });

  it('many Shorts are deferred like videos, not left without a report', async () => {
    const net = stubNetwork({ unread: { 1: range(1, 99) }, shorts: true, playlists: {} });
    await runScheduled(envWith(['PLa'], {}, true), PASS2_NOT_DUE);

    expect(net.requests).toBeLessThanOrEqual(50);
    const summary = net.summary();
    expect(summary?.skipped_shorts).toBe(net.marked.length);
    expect(summary?.deferred).toBe(99 - net.marked.length);
  });

  it('a manual sync returns the deferred count and still ships its logs', async () => {
    const net = stubNetwork({ unread: { 1: range(1, 100) }, playlists: { PLa: [] } });
    const pending: Promise<unknown>[] = [];
    const res = await worker.fetch(
      new Request('https://sync.example.test/sync?wait=1', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TRIGGER}` },
      }),
      envWith(['PLa']),
      { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext,
    );
    await Promise.all(pending);
    const { summary } = (await res.json()) as { summary: RunSummary };
    expect(net.requests).toBeLessThanOrEqual(50);
    expect(summary.deferred).toBe(100 - net.inserted.length);
    expect(net.summary()?.added).toBe(summary.added);
  });
});
