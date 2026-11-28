import { env as testEnv } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { QueueState } from '../src/state';
import type { Env } from '../src/types';
import { resetV1Schema } from './testdb';

// PASS2_EVERY_N_RUNS gates Pass 2 on scheduled runs only, from the scheduled
// time. Setup: one tracked row whose video the user has removed from the
// playlist, so a run that includes Pass 2 marks the entry read.

const db = (testEnv as unknown as { DB: D1Database }).DB;
const MINIFLUX = 'https://miniflux.example.test';
const TRIGGER = 'trigger-token';
const HALF_HOUR = 30 * 60_000;
const MIDNIGHT = Date.UTC(2026, 0, 1); // a multiple of 2 h since the epoch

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
  await new QueueState(db).insert({
    minifluxEntryId: 100,
    youtubeVideoId: 'aaaaaaaaaaa',
    youtubePlaylistId: 'PLa',
    playlistItemId: 'PI1',
    addedAt: 1,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function envWith(everyN: string | undefined): Env {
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
    ...(everyN !== undefined ? { PASS2_EVERY_N_RUNS: everyN } : {}),
  };
}

/** Records the entry ids Miniflux was asked to mark read. */
function stubNetwork(): number[] {
  const marked: number[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === MINIFLUX && url.pathname === '/v1/categories') {
        return Response.json([{ id: 1, title: 'X' }]);
      }
      if (url.origin === MINIFLUX && url.pathname === '/v1/entries' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { entry_ids: number[] };
        marked.push(...body.entry_ids);
        return new Response(null, { status: 204 });
      }
      if (url.origin === MINIFLUX && url.pathname === '/v1/entries') {
        return Response.json({ total: 0, entries: [] });
      }
      if (url.href === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'at', expires_in: 3600, token_type: 'Bearer' });
      }
      if (url.origin === 'https://www.googleapis.com' && url.pathname.endsWith('/playlistItems')) {
        return Response.json({ items: [] }); // the user removed the video
      }
      throw new Error(`unexpected fetch in test: ${url.href}`);
    }),
  );
  return marked;
}

function ctx(): ExecutionContext {
  return {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
}

function controllerAt(scheduledTime: number): ScheduledController {
  return {
    scheduledTime,
    cron: '*/30 * * * *',
    noRetry: () => {},
  } as unknown as ScheduledController;
}

describe('PASS2_EVERY_N_RUNS', () => {
  it('unset: a scheduled run off the 2-hour slot skips Pass 2 (default N = 4)', async () => {
    const marked = stubNetwork();
    await worker.scheduled(controllerAt(MIDNIGHT + HALF_HOUR), envWith(undefined), ctx());
    expect(marked).toEqual([]);
    expect(await new QueueState(db).exists(100, 'PLa')).toBe(true);
  });

  it('unset: a scheduled run on the 2-hour slot runs Pass 2', async () => {
    const marked = stubNetwork();
    await worker.scheduled(controllerAt(MIDNIGHT + 4 * HALF_HOUR), envWith(undefined), ctx());
    expect(marked).toEqual([100]);
  });

  it('N = 1: every scheduled run includes Pass 2', async () => {
    const marked = stubNetwork();
    await worker.scheduled(controllerAt(MIDNIGHT + HALF_HOUR), envWith('1'), ctx());
    expect(marked).toEqual([100]);
  });

  it('unset: manual POST /sync?wait=1 always runs Pass 2', async () => {
    const marked = stubNetwork();
    const res = await worker.fetch(
      new Request('https://sync.test/sync?wait=1', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TRIGGER}` },
      }),
      envWith(undefined),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(marked).toEqual([100]);
  });

  it('N = 4: a scheduled run off the 2-hour slot skips Pass 2', async () => {
    const marked = stubNetwork();
    await worker.scheduled(controllerAt(MIDNIGHT + HALF_HOUR), envWith('4'), ctx());
    expect(marked).toEqual([]);
    expect(await new QueueState(db).exists(100, 'PLa')).toBe(true);
  });

  it('N = 4: a scheduled run on the 2-hour slot runs Pass 2', async () => {
    const marked = stubNetwork();
    await worker.scheduled(controllerAt(MIDNIGHT + 4 * HALF_HOUR), envWith('4'), ctx());
    expect(marked).toEqual([100]);
  });

  it('N = 4: manual POST /sync?wait=1 always runs Pass 2', async () => {
    const marked = stubNetwork();
    const res = await worker.fetch(
      new Request('https://sync.test/sync?wait=1', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TRIGGER}` },
      }),
      envWith('4'),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(marked).toEqual([100]);
  });
});
