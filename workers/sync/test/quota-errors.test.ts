import { env as testEnv } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { createLogger } from '../src/logger';
import { QueueState } from '../src/state';
import { runSync } from '../src/sync';
import {
  FatalError,
  PlaylistFullError,
  PlaylistListError,
  VideoUnavailableError,
} from '../src/types';
import { YouTubeClient } from '../src/youtube';
import type { Logger } from '../src/logger';
import type { MinifluxClient } from '../src/miniflux';
import type { CategoryPlaylistMapping, Env, MinifluxEntry } from '../src/types';
import { resetV1Schema } from './testdb';

// YouTube answers 403 both for a video that can never be added and for an
// exhausted quota or tripped rate limit. Only the body's
// `error.errors[0].reason` tells them apart. These tests drive the real
// YouTubeClient against a stubbed `fetch`.

const db = (testEnv as unknown as { DB: D1Database }).DB;

const QUEUE_SCHEMA = `CREATE TABLE IF NOT EXISTS queue (
  miniflux_entry_id   INTEGER NOT NULL,
  youtube_video_id    TEXT    NOT NULL,
  youtube_playlist_id TEXT    NOT NULL,
  playlist_item_id    TEXT    NOT NULL,
  added_at            INTEGER NOT NULL,
  PRIMARY KEY (miniflux_entry_id, youtube_playlist_id)
)`;

beforeEach(async () => {
  await resetV1Schema(db);
  await db.prepare('DROP TABLE IF EXISTS queue').run();
  await db.prepare(QUEUE_SCHEMA).run();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function googleError(status: number, reason: string): Response {
  return Response.json(
    {
      error: {
        code: status,
        message: `simulated ${reason}`,
        errors: [{ message: `simulated ${reason}`, domain: 'youtube.quota', reason }],
      },
    },
    { status },
  );
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

interface YouTubeStub {
  list?: (playlistId: string) => Response;
  insert?: () => Response;
}

/** Stub only the Google endpoints; anything else is a test bug. */
function stubYouTube(
  stub: YouTubeStub,
  other?: (url: URL, init?: RequestInit) => Response | undefined,
): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === TOKEN_URL) {
        return Response.json({ access_token: 'at', expires_in: 3600, token_type: 'Bearer' });
      }
      if (url.origin === 'https://www.googleapis.com' && url.pathname.endsWith('/playlistItems')) {
        if (init?.method === 'POST') {
          return stub.insert ? stub.insert() : Response.json({ id: 'PI_new' });
        }
        const playlistId = url.searchParams.get('playlistId') ?? '';
        return stub.list ? stub.list(playlistId) : Response.json({ items: [] });
      }
      const res = other?.(url, init);
      if (res) return res;
      throw new Error(`unexpected fetch in test: ${url.href}`);
    }),
  );
}

function youtubeClient(): YouTubeClient {
  return new YouTubeClient({ clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt' });
}

function fakeMiniflux(unread: MinifluxEntry[]): { client: MinifluxClient; marked: number[] } {
  const marked: number[] = [];
  const client = {
    listCategories: vi.fn(async () => [{ id: 1, title: 'X' }]),
    listUnreadInCategory: vi.fn(async () => unread),
    markRead: vi.fn(async (ids: number[]) => {
      marked.push(...ids);
    }),
  } as unknown as MinifluxClient;
  return { client, marked };
}

const logger = createLogger('error');
const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
const entry: MinifluxEntry = {
  id: 100,
  url: 'https://youtu.be/aaaaaaaaaaa',
  title: 'A',
  status: 'unread',
};

describe('YouTubeClient — quota reasons', () => {
  for (const reason of [
    'quotaExceeded',
    'dailyLimitExceeded',
    'rateLimitExceeded',
    'userRateLimitExceeded',
  ]) {
    it(`insert 403 ${reason} → FatalError(quota_exhausted)`, async () => {
      stubYouTube({ insert: () => googleError(403, reason) });
      await expect(youtubeClient().insertPlaylistItem('PLa', 'aaaaaaaaaaa')).rejects.toMatchObject({
        name: 'FatalError',
        reason: 'quota_exhausted',
      });
    });
  }

  it('insert 429 rateLimitExceeded → FatalError(quota_exhausted)', async () => {
    stubYouTube({ insert: () => googleError(429, 'rateLimitExceeded') });
    await expect(youtubeClient().insertPlaylistItem('PLa', 'aaaaaaaaaaa')).rejects.toMatchObject({
      reason: 'quota_exhausted',
    });
  });

  it('insert 403 forbidden → VideoUnavailableError', async () => {
    stubYouTube({ insert: () => googleError(403, 'forbidden') });
    await expect(youtubeClient().insertPlaylistItem('PLa', 'aaaaaaaaaaa')).rejects.toBeInstanceOf(
      VideoUnavailableError,
    );
  });

  it('insert 404 videoNotFound → VideoUnavailableError', async () => {
    stubYouTube({ insert: () => googleError(404, 'videoNotFound') });
    await expect(youtubeClient().insertPlaylistItem('PLa', 'aaaaaaaaaaa')).rejects.toBeInstanceOf(
      VideoUnavailableError,
    );
  });

  it('insert 403 playlistContainsMaximumNumberOfVideos → PlaylistFullError', async () => {
    stubYouTube({ insert: () => googleError(403, 'playlistContainsMaximumNumberOfVideos') });
    await expect(youtubeClient().insertPlaylistItem('PLa', 'aaaaaaaaaaa')).rejects.toMatchObject({
      name: 'PlaylistFullError',
      playlistId: 'PLa',
    });
  });

  // Reasons about the playlist, the credentials or the request, not the
  // video: a plain Error (entry error, retried), never VideoUnavailableError.
  for (const [status, reason] of [
    [403, 'playlistItemsNotAccessible'],
    [403, 'insufficientPermissions'],
    [404, 'playlistNotFound'],
    [400, 'playlistOperationUnsupported'],
    [400, 'videoAlreadyInAnotherSeriesPlaylist'],
    [403, 'somethingYouTubeAddsLater'],
  ] as const) {
    it(`insert ${status} ${reason} → entry error, not unavailable`, async () => {
      stubYouTube({ insert: () => googleError(status, reason) });
      const err: unknown = await youtubeClient()
        .insertPlaylistItem('PLa', 'aaaaaaaaaaa')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(VideoUnavailableError);
      expect(err).not.toBeInstanceOf(PlaylistFullError);
      expect(err).not.toBeInstanceOf(FatalError);
    });
  }

  it('insert 403 with an unparseable body → entry error, not unavailable', async () => {
    stubYouTube({ insert: () => new Response('<html>Forbidden</html>', { status: 403 }) });
    const err: unknown = await youtubeClient()
      .insertPlaylistItem('PLa', 'aaaaaaaaaaa')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(VideoUnavailableError);
  });

  it('list 403 quotaExceeded → FatalError(quota_exhausted)', async () => {
    stubYouTube({ list: () => googleError(403, 'quotaExceeded') });
    await expect(youtubeClient().listPlaylistItems('PLa')).rejects.toMatchObject({
      reason: 'quota_exhausted',
    });
  });

  it('list 404 playlistNotFound stays playlist_list_failed', async () => {
    stubYouTube({ list: () => googleError(404, 'playlistNotFound') });
    await expect(youtubeClient().listPlaylistItems('PLa')).rejects.toMatchObject({
      reason: 'playlist_list_failed',
    });
  });

  it('a failed list carries its HTTP status', async () => {
    stubYouTube({ list: () => googleError(404, 'playlistNotFound') });
    const err = await youtubeClient()
      .listPlaylistItems('PLa')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlaylistListError);
    expect(err).toBeInstanceOf(FatalError);
    expect(err).toMatchObject({ status: 404, playlistId: 'PLa' });
  });

  it('reads the reason from an error body longer than the message truncation', async () => {
    stubYouTube({
      insert: () =>
        Response.json(
          {
            error: {
              code: 403,
              message: 'x'.repeat(800),
              errors: [
                { message: 'x'.repeat(800), domain: 'youtube.quota', reason: 'quotaExceeded' },
              ],
            },
          },
          { status: 403 },
        ),
    });
    await expect(youtubeClient().insertPlaylistItem('PLa', 'aaaaaaaaaaa')).rejects.toMatchObject({
      reason: 'quota_exhausted',
    });
  });
});

describe('runSync — quota errors are fatal, never mark read', () => {
  it('insert 403 quotaExceeded aborts the run as quota_exhausted without marking the entry read', async () => {
    stubYouTube({ insert: () => googleError(403, 'quotaExceeded') });
    const { client: miniflux, marked } = fakeMiniflux([entry]);
    const state = new QueueState(db);

    const run = runSync(mapping, { miniflux, youtube: youtubeClient(), state, logger });
    await expect(run).rejects.toMatchObject({ name: 'FatalError', reason: 'quota_exhausted' });
    expect(marked).toEqual([]);
    expect(await state.exists(100, 'PLa')).toBe(false);
  });

  it('insert 403 forbidden still marks the entry read and counts skipped_unavailable', async () => {
    stubYouTube({ insert: () => googleError(403, 'forbidden') });
    const { client: miniflux, marked } = fakeMiniflux([entry]);
    const state = new QueueState(db);

    const summary = await runSync(mapping, { miniflux, youtube: youtubeClient(), state, logger });
    expect(marked).toEqual([100]);
    expect(summary.skipped_unavailable).toBe(1);
  });

  it('insert 404 videoNotFound marks the entry read and counts skipped_unavailable', async () => {
    stubYouTube({ insert: () => googleError(404, 'videoNotFound') });
    const { client: miniflux, marked } = fakeMiniflux([entry]);
    const state = new QueueState(db);

    const summary = await runSync(mapping, { miniflux, youtube: youtubeClient(), state, logger });
    expect(marked).toEqual([100]);
    expect(summary.skipped_unavailable).toBe(1);
  });

  for (const [status, reason] of [
    [403, 'playlistItemsNotAccessible'],
    [403, 'insufficientPermissions'],
    [400, 'playlistOperationUnsupported'],
    [403, 'somethingYouTubeAddsLater'],
  ] as const) {
    it(`insert ${status} ${reason} leaves the entry unread and counts entry_errors`, async () => {
      stubYouTube({ insert: () => googleError(status, reason) });
      const { client: miniflux, marked } = fakeMiniflux([entry]);
      const state = new QueueState(db);

      const summary = await runSync(mapping, { miniflux, youtube: youtubeClient(), state, logger });
      expect(marked).toEqual([]);
      expect(summary.skipped_unavailable).toBe(0);
      expect(summary.entry_errors).toBe(1);
      expect(await state.exists(100, 'PLa')).toBe(false);
    });
  }

  it('insert 403 with an unparseable body leaves the entry unread', async () => {
    stubYouTube({ insert: () => new Response('Forbidden', { status: 403 }) });
    const { client: miniflux, marked } = fakeMiniflux([entry]);
    const state = new QueueState(db);

    const summary = await runSync(mapping, { miniflux, youtube: youtubeClient(), state, logger });
    expect(marked).toEqual([]);
    expect(summary.entry_errors).toBe(1);
  });

  it('a full playlist stops inserting into it, marks nothing read and counts the pair', async () => {
    let inserts = 0;
    stubYouTube({
      insert: () => {
        inserts++;
        return googleError(403, 'playlistContainsMaximumNumberOfVideos');
      },
    });
    const entries: MinifluxEntry[] = [
      entry,
      { id: 101, url: 'https://youtu.be/bbbbbbbbbbb', title: 'B', status: 'unread' },
      { id: 102, url: 'https://youtu.be/ccccccccccc', title: 'C', status: 'unread' },
    ];
    const { client: miniflux, marked } = fakeMiniflux(entries);
    const state = new QueueState(db);
    // A second category mapped to the same full playlist is skipped too.
    (miniflux.listCategories as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 1, title: 'X' },
      { id: 2, title: 'Y' },
    ]);
    const twoPairs: CategoryPlaylistMapping[] = [
      { category: 'X', playlistId: 'PLa' },
      { category: 'Y', playlistId: 'PLa' },
    ];

    const summary = await runSync(twoPairs, {
      miniflux,
      youtube: youtubeClient(),
      state,
      logger,
    });
    expect(inserts).toBe(1);
    expect(marked).toEqual([]);
    expect(summary.playlist_full).toBe(1);
    expect(summary.pairs_skipped).toBe(2);
    expect(summary.skipped_unavailable).toBe(0);
    expect(summary.entry_errors).toBe(0);
    expect(summary.added).toBe(0);
    expect(await state.exists(100, 'PLa')).toBe(false);
  });

  it('a full playlist does not stop inserts into another playlist', async () => {
    const insertedInto: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.href === TOKEN_URL) return Response.json({ access_token: 'at' });
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { snippet: { playlistId: string } };
          insertedInto.push(body.snippet.playlistId);
          return body.snippet.playlistId === 'PLa'
            ? googleError(403, 'playlistContainsMaximumNumberOfVideos')
            : Response.json({ id: `PI_${insertedInto.length}` });
        }
        return Response.json({ items: [] });
      }),
    );
    const { client: miniflux } = fakeMiniflux([entry]);
    (miniflux.listCategories as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 1, title: 'X' },
      { id: 2, title: 'Y' },
    ]);
    const state = new QueueState(db);

    const summary = await runSync(
      [
        { category: 'X', playlistId: 'PLa' },
        { category: 'Y', playlistId: 'PLb' },
      ],
      { miniflux, youtube: youtubeClient(), state, logger },
    );
    expect(insertedInto).toEqual(['PLa', 'PLb']);
    expect(summary.playlist_full).toBe(1);
    expect(summary.added).toBe(1);
    expect(await state.exists(100, 'PLb')).toBe(true);
  });

  it('list 403 quotaExceeded in Pass 1 aborts the run as quota_exhausted', async () => {
    stubYouTube({ list: () => googleError(403, 'quotaExceeded') });
    const { client: miniflux } = fakeMiniflux([entry]);
    const state = new QueueState(db);

    await expect(
      runSync(mapping, { miniflux, youtube: youtubeClient(), state, logger }),
    ).rejects.toMatchObject({ reason: 'quota_exhausted' });
  });

  it('list 403 quotaExceeded in Pass 2 aborts the run as quota_exhausted', async () => {
    // PLold is tracked in D1 but not mapped, so only Pass 2 lists it.
    stubYouTube({
      list: (playlistId) =>
        playlistId === 'PLold' ? googleError(403, 'quotaExceeded') : Response.json({ items: [] }),
    });
    const { client: miniflux } = fakeMiniflux([]);
    const state = new QueueState(db);
    await state.insert({
      minifluxEntryId: 300,
      youtubeVideoId: 'ccccccccccc',
      youtubePlaylistId: 'PLold',
      playlistItemId: 'PI_old',
      addedAt: 1,
    });

    const err: unknown = await runSync(mapping, {
      miniflux,
      youtube: youtubeClient(),
      state,
      logger,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FatalError);
    expect((err as FatalError).reason).toBe('quota_exhausted');
    // The row is untouched: nothing was decided about it.
    expect(await state.exists(300, 'PLold')).toBe(true);
  });
});

// ── Pass 2 names a listing failure by its real status ─────────────────────

describe('runSync — Pass 2 listing failures', () => {
  interface LoggedLine {
    level: string;
    event: string;
    fields: Record<string, unknown>;
  }

  function recordingLogger(): { logger: Logger; lines: LoggedLine[] } {
    const lines: LoggedLine[] = [];
    const at =
      (level: string) =>
      (event: string, fields?: Record<string, unknown>): void => {
        lines.push({ level, event, fields: fields ?? {} });
      };
    return {
      lines,
      logger: {
        debug: at('debug'),
        info: at('info'),
        warn: at('warn'),
        error: at('error'),
        flush: () => {},
      },
    };
  }

  async function runWithStaleRow(listResponse: () => Response): Promise<LoggedLine[]> {
    stubYouTube({ list: (id) => (id === 'PLold' ? listResponse() : Response.json({ items: [] })) });
    const { client: miniflux } = fakeMiniflux([]);
    const state = new QueueState(db);
    await state.insert({
      minifluxEntryId: 300,
      youtubeVideoId: 'ccccccccccc',
      youtubePlaylistId: 'PLold',
      playlistItemId: 'PI3',
      addedAt: 1,
    });
    const { logger: rec, lines } = recordingLogger();
    const summary = await runSync(mapping, {
      miniflux,
      youtube: youtubeClient(),
      state,
      logger: rec,
    });
    expect(summary.pairs_skipped).toBe(1);
    // Whatever the status, the rows stay and nothing is marked read.
    expect(await state.exists(300, 'PLold')).toBe(true);
    return lines;
  }

  it('404 logs pass2_playlist_missing with the clean-up hint', async () => {
    const lines = await runWithStaleRow(() => googleError(404, 'playlistNotFound'));
    const missing = lines.filter((l) => l.event === 'pass2_playlist_missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]?.fields).toMatchObject({ playlist_id: 'PLold', status: 404 });
    expect(String(missing[0]?.fields['hint'])).toContain('404');
  });

  for (const [status, reason] of [
    [503, 'backendError'],
    [403, 'forbidden'],
    [429, 'tooManyRequests'],
  ] as const) {
    it(`${status} ${reason} logs a listing failure without the 404 hint`, async () => {
      const lines = await runWithStaleRow(() => googleError(status, reason));
      expect(lines.map((l) => l.event)).not.toContain('pass2_playlist_missing');
      const failed = lines.filter(
        (l) => l.event === 'youtube_list_playlist_failed' && l.fields['phase'] === 'pass2',
      );
      expect(failed).toHaveLength(1);
      expect(failed[0]?.fields).toMatchObject({ playlist_id: 'PLold', status });
      expect(failed[0]?.fields['hint']).toBeUndefined();
    });
  }
});

// ── Fatal runs report the quota they spent ────────────────────────────────

const OTLP = 'https://otlp.example.test/otlp';
const MINIFLUX = 'https://miniflux.example.test';
const TRIGGER = 'trigger-token';

function envManaged(): Env {
  return {
    DB: db,
    MINIFLUX_URL: MINIFLUX,
    MINIFLUX_API_TOKEN: 'mf-token',
    CATEGORY_PLAYLIST_MAPPING: '[{"category":"X","playlist_id":"PLa"}]',
    YOUTUBE_CLIENT_ID: 'yt-cid',
    YOUTUBE_CLIENT_SECRET: 'yt-cs',
    YOUTUBE_REFRESH_TOKEN: 'yt-rt',
    MANUAL_TRIGGER_TOKEN: TRIGGER,
    SYNC_LOG_LEVEL: 'error',
    INSTANCE_ID: 'test',
    GRAFANA_OTLP_URL: OTLP,
    GRAFANA_OTLP_USER: 'otlp-user',
    GRAFANA_OTLP_TOKEN: 'otlp-token',
  };
}

interface PushedPoint {
  name: string;
  value: number;
  attributes: Record<string, string>;
}

interface OtlpBody {
  resourceMetrics: Array<{
    scopeMetrics: Array<{
      metrics: Array<{
        name: string;
        gauge: {
          dataPoints: Array<{
            asDouble: number;
            attributes: Array<{ key: string; value: { stringValue: string } }>;
          }>;
        };
      }>;
    }>;
  }>;
}

/** Stub YouTube (insert → quota 403), Miniflux (one entry) and the OTLP sink. */
function stubFatalQuotaRun(): PushedPoint[] {
  const pushed: PushedPoint[] = [];
  stubYouTube({ insert: () => googleError(403, 'quotaExceeded') }, (url, init) => {
    if (url.origin === new URL(OTLP).origin) {
      const body = JSON.parse(String(init?.body)) as OtlpBody;
      for (const rm of body.resourceMetrics) {
        for (const sm of rm.scopeMetrics) {
          for (const m of sm.metrics) {
            for (const dp of m.gauge.dataPoints) {
              pushed.push({
                name: m.name,
                value: dp.asDouble,
                attributes: Object.fromEntries(
                  dp.attributes.map((a) => [a.key, a.value.stringValue]),
                ),
              });
            }
          }
        }
      }
      return new Response('{}', { status: 200 });
    }
    if (url.origin === MINIFLUX && url.pathname === '/v1/categories') {
      return Response.json([{ id: 1, title: 'X' }]);
    }
    if (url.origin === MINIFLUX && url.pathname === '/v1/entries') {
      return Response.json({ total: 1, entries: [entry] });
    }
    return undefined;
  });
  return pushed;
}

function collectingCtx(): ExecutionContext & { drain: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => {},
    drain: async () => {
      let seen = 0;
      while (seen < pending.length) {
        const batch = pending.slice(seen);
        seen = pending.length;
        await Promise.allSettled(batch);
      }
    },
  } as unknown as ExecutionContext & { drain: () => Promise<void> };
}

describe('fatal quota run pushes fluxtube.quota.used', () => {
  it('scheduled: OTLP payload carries the quota the failed run spent', async () => {
    const pushed = stubFatalQuotaRun();
    const ctx = collectingCtx();
    const controller = {
      scheduledTime: Date.now(),
      cron: '*/30 * * * *',
      noRetry: () => {},
    } as unknown as ScheduledController;

    await expect(worker.scheduled(controller, envManaged(), ctx)).rejects.toMatchObject({
      reason: 'quota_exhausted',
    });
    await ctx.drain();

    const runs = pushed.filter((p) => p.name === 'fluxtube.runs');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.attributes['outcome']).toBe('fatal_quota_exhausted');
    const quota = pushed.filter((p) => p.name === 'fluxtube.quota.used');
    expect(quota).toHaveLength(1);
    // One list page (1 unit) + one refused insert (50 units).
    expect(quota[0]?.value).toBe(51);
    // Scheduled runs write their own series, apart from manual runs.
    expect(pushed.every((p) => p.attributes['trigger'] === 'scheduled')).toBe(true);
  });

  it('manual POST /sync?wait=1: OTLP payload carries the quota the failed run spent', async () => {
    const pushed = stubFatalQuotaRun();
    const ctx = collectingCtx();

    const res = await worker.fetch(
      new Request('https://sync.test/sync?wait=1', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TRIGGER}` },
      }),
      envManaged(),
      ctx,
    );
    expect(res.status).toBe(500);
    expect(((await res.json()) as { reason: string }).reason).toBe('quota_exhausted');
    await ctx.drain();

    const runs = pushed.filter((p) => p.name === 'fluxtube.runs');
    expect(runs[0]?.attributes['outcome']).toBe('fatal_quota_exhausted');
    const quota = pushed.filter((p) => p.name === 'fluxtube.quota.used');
    expect(quota).toHaveLength(1);
    expect(quota[0]?.value).toBe(51);
    expect(pushed.every((p) => p.attributes['trigger'] === 'manual')).toBe(true);
  });
});
