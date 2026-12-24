import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/logger';
import type { LogEntry, LogSink } from '../src/logsink';
import { QueueState } from '../src/state';
import { runSync } from '../src/sync';
import {
  FatalError,
  MinifluxEntryNotFoundError,
  PlaylistListError,
  VideoUnavailableError,
} from '../src/types';
import type {
  CategoryPlaylistMapping,
  MinifluxCategory,
  MinifluxEntry,
  PlaylistItemRef,
} from '../src/types';
import type { MinifluxClient } from '../src/miniflux';
import type { YouTubeClient } from '../src/youtube';

// D1's `exec()` requires each statement on a single line; use prepare().run()
// for the multi-line CREATE TABLE.
const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS queue (
    miniflux_entry_id   INTEGER NOT NULL,
    youtube_video_id    TEXT    NOT NULL,
    youtube_playlist_id TEXT    NOT NULL,
    playlist_item_id    TEXT    NOT NULL,
    added_at            INTEGER NOT NULL,
    PRIMARY KEY (miniflux_entry_id, youtube_playlist_id)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_queue_video ON queue(youtube_video_id)',
  'CREATE INDEX IF NOT EXISTS idx_queue_playlist ON queue(youtube_playlist_id)',
];

const db = (env as unknown as { DB: D1Database }).DB;

beforeEach(async () => {
  await db.prepare('DROP TABLE IF EXISTS queue').run();
  for (const stmt of SCHEMA_STATEMENTS) {
    await db.prepare(stmt).run();
  }
});

interface FakeMinifluxOptions {
  categories: MinifluxCategory[];
  unreadByCategory: Record<number, MinifluxEntry[]>;
  markReadNotFound?: Set<number>;
  markReadFails?: Set<number>;
}

function fakeMiniflux(opts: FakeMinifluxOptions): {
  client: MinifluxClient;
  marked: number[];
} {
  const marked: number[] = [];
  const client = {
    listCategories: vi.fn(async () => opts.categories),
    listUnreadInCategory: vi.fn(async (id: number) => opts.unreadByCategory[id] ?? []),
    markRead: vi.fn(async (ids: number[]) => {
      if (ids.length === 1) {
        const id = ids[0] as number;
        if (opts.markReadNotFound?.has(id)) {
          throw new MinifluxEntryNotFoundError(id);
        }
      }
      const failing = ids.find((id) => opts.markReadFails?.has(id));
      if (failing !== undefined) throw new Error(`miniflux 500 for ${failing}`);
      marked.push(...ids);
    }),
  } as unknown as MinifluxClient;
  return { client, marked };
}

interface FakeYouTubeOptions {
  initialItems: Record<string, PlaylistItemRef[]>;
  unavailableVideoIds?: Set<string>;
  insertFails?: Set<string>;
  fatalOnList?: boolean;
  /** Per-playlist FatalError from listPlaylistItems (e.g. simulate a 404 stale playlist). */
  listFatalByPlaylist?: Map<string, FatalError>;
}

function fakeYouTube(opts: FakeYouTubeOptions): {
  client: YouTubeClient;
  inserted: { playlistId: string; videoId: string }[];
  state: Record<string, PlaylistItemRef[]>;
} {
  const state = structuredClone(opts.initialItems);
  const inserted: { playlistId: string; videoId: string }[] = [];
  let counter = 0;

  const client = {
    quotaUsed: 0,
    listPlaylistItems: vi.fn(async (playlistId: string) => {
      if (opts.fatalOnList) throw new FatalError('quota_exhausted', 'simulated');
      const perPlaylistFatal = opts.listFatalByPlaylist?.get(playlistId);
      if (perPlaylistFatal) throw perPlaylistFatal;
      // A copy, like the real client: the run must not see later inserts
      // through the list it was handed.
      return [...(state[playlistId] ?? [])];
    }),
    insertPlaylistItem: vi.fn(async (playlistId: string, videoId: string) => {
      if (opts.unavailableVideoIds?.has(videoId)) {
        throw new VideoUnavailableError(videoId, 'simulated unavailable');
      }
      if (opts.insertFails?.has(videoId)) {
        throw new Error('simulated insert failure');
      }
      const ref: PlaylistItemRef = { playlistItemId: `PI_${++counter}`, videoId };
      const list = state[playlistId] ?? (state[playlistId] = []);
      list.push(ref);
      inserted.push({ playlistId, videoId });
      return ref;
    }),
  } as unknown as YouTubeClient;
  return { client, inserted, state };
}

const logger = createLogger('error');

describe('runSync — Pass 1: add new videos', () => {
  it('adds an unread entry whose video is not in the playlist or D1', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'YouTube', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'YouTube' }],
      unreadByCategory: {
        1: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger, now: () => 42 });

    expect(inserted).toEqual([{ playlistId: 'PLa', videoId: 'aaaaaaaaaaa' }]);
    expect(await state.exists(100, 'PLa')).toBe(true);
  });

  it('skips videos already tracked in D1', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await state.insert({
      minifluxEntryId: 100,
      youtubeVideoId: 'aaaaaaaaaaa',
      youtubePlaylistId: 'PLa',
      playlistItemId: 'PI_existing',
      addedAt: 1,
    });
    await runSync(mapping, { miniflux, youtube, state, logger });

    expect(inserted).toHaveLength(0);
  });

  it('tracks an entry whose video is already in the playlist (no insert, but writes D1 row)', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({
      initialItems: {
        PLa: [{ playlistItemId: 'manual-add', videoId: 'aaaaaaaaaaa' }],
      },
    });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger });

    expect(inserted).toHaveLength(0);
    expect(await state.exists(100, 'PLa')).toBe(true);

    // Subsequent Pass 2 detection of removal should now work: removing the
    // video from the playlist on the next run causes the D1 row to be
    // deleted and the Miniflux entry to be marked read.
    const trackedRows = await state.rowsForPlaylist('PLa');
    expect(trackedRows).toHaveLength(1);
    expect(trackedRows[0]?.playlistItemId).toBe('manual-add');
  });

  it('recovers a previously lost D1 row when video is still in the playlist', async () => {
    // Repro of the "32 stuck entries" scenario: user re-marks an entry
    // unread in Miniflux after FluxTube prematurely marked it read. The
    // video is still in the YouTube playlist (FluxTube never deletes from
    // playlists). On the next tick we should re-track it so the natural
    // remove-from-playlist cleanup flow works again.
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({
      initialItems: {
        PLa: [{ playlistItemId: 'PI_was_in_d1_before', videoId: 'aaaaaaaaaaa' }],
      },
    });

    const state = new QueueState(db);
    // D1 starts empty (the stuck-entry case: prior buggy run marked read
    // and cleaned up D1).
    expect(await state.noRowsForEntry(100)).toBe(true);

    await runSync(mapping, { miniflux, youtube, state, logger });

    expect(inserted).toHaveLength(0); // no YouTube write — already there
    expect(marked).toEqual([]); // not prematurely marked read again
    expect(await state.exists(100, 'PLa')).toBe(true);
  });

  it('marks read and continues when YouTube reports the video as unavailable', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [
          { id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' },
          { id: 101, url: 'https://youtu.be/bbbbbbbbbbb', title: 'B', status: 'unread' },
        ],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({
      initialItems: { PLa: [] },
      unavailableVideoIds: new Set(['aaaaaaaaaaa']),
    });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger });

    expect(marked).toContain(100);
    expect(inserted).toEqual([{ playlistId: 'PLa', videoId: 'bbbbbbbbbbb' }]);
    expect(await state.exists(101, 'PLa')).toBe(true);
    expect(await state.exists(100, 'PLa')).toBe(false);
  });

  it('with skipShorts=true, marks /shorts/ entries read and never inserts', async () => {
    const mapping: CategoryPlaylistMapping[] = [
      { category: 'X', playlistId: 'PLa', skipShorts: true },
    ];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [
          // Short — should be marked read, not inserted
          {
            id: 100,
            url: 'https://www.youtube.com/shorts/aaaaaaaaaaa',
            title: 'S',
            status: 'unread',
          },
          // Regular video — should still be inserted
          { id: 101, url: 'https://youtu.be/bbbbbbbbbbb', title: 'V', status: 'unread' },
          // /watch?v= URL that happens to be a Short (we can't detect it by URL) — inserted
          {
            id: 102,
            url: 'https://www.youtube.com/watch?v=ccccccccccc',
            title: 'W',
            status: 'unread',
          },
        ],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger });

    expect(marked).toEqual([100]);
    expect(inserted.map((i) => i.videoId).sort()).toEqual(['bbbbbbbbbbb', 'ccccccccccc']);
    expect(await state.exists(100, 'PLa')).toBe(false);
    expect(await state.exists(101, 'PLa')).toBe(true);
    expect(await state.exists(102, 'PLa')).toBe(true);
  });

  it('with skipShorts unset, inserts /shorts/ entries normally', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [
          {
            id: 100,
            url: 'https://www.youtube.com/shorts/aaaaaaaaaaa',
            title: 'S',
            status: 'unread',
          },
        ],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger });
    expect(inserted).toEqual([{ playlistId: 'PLa', videoId: 'aaaaaaaaaaa' }]);
    expect(marked).toEqual([]);
  });

  it('skips entries whose URL is not a recognized YouTube video', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [
          { id: 100, url: 'https://vimeo.com/12345', title: 'V', status: 'unread' },
          { id: 101, url: 'https://youtu.be/aaaaaaaaaaa', title: 'YT', status: 'unread' },
        ],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger });
    expect(inserted).toEqual([{ playlistId: 'PLa', videoId: 'aaaaaaaaaaa' }]);
  });

  it('not_a_youtube_url: two runs over the same entry emit no warn line and count it each run', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [{ id: 100, url: 'https://example.com/article', title: 'Post', status: 'unread' }],
      },
    });
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] } });
    const entries: LogEntry[] = [];
    const sink: LogSink = { push: (e) => entries.push(e), flush: () => {} };
    const debugLogger = createLogger('debug', sink);

    const state = new QueueState(db);
    const first = await runSync(mapping, { miniflux, youtube, state, logger: debugLogger });
    const second = await runSync(mapping, { miniflux, youtube, state, logger: debugLogger });

    expect(first.skipped_not_youtube).toBe(1);
    expect(second.skipped_not_youtube).toBe(1);
    const lines = entries.filter((e) => e.event === 'not_a_youtube_url');
    expect(lines).toHaveLength(2);
    expect(lines.filter((e) => e.level === 'warn' || e.level === 'error')).toHaveLength(0);
    // Never marked read: it may be a post the user wants to read.
    expect(marked).toEqual([]);
  });

  it('warns and continues when a configured Miniflux category does not exist', async () => {
    const mapping: CategoryPlaylistMapping[] = [
      { category: 'Missing', playlistId: 'PLa' },
      { category: 'Real', playlistId: 'PLb' },
    ];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 2, title: 'Real' }],
      unreadByCategory: {
        2: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({
      initialItems: { PLa: [], PLb: [] },
    });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger });
    expect(inserted).toEqual([{ playlistId: 'PLb', videoId: 'aaaaaaaaaaa' }]);
  });

  it('caches playlist contents — one fetch per unique playlist per run', async () => {
    const mapping: CategoryPlaylistMapping[] = [
      { category: 'A', playlistId: 'PLshared' },
      { category: 'B', playlistId: 'PLshared' },
    ];
    const { client: miniflux } = fakeMiniflux({
      categories: [
        { id: 1, title: 'A' },
        { id: 2, title: 'B' },
      ],
      // Untracked entries in both categories, so both pairs need the listing.
      unreadByCategory: {
        1: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
        2: [{ id: 200, url: 'https://youtu.be/bbbbbbbbbbb', title: 'B', status: 'unread' }],
      },
    });
    const { client: youtube } = fakeYouTube({ initialItems: { PLshared: [] } });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger });
    expect(youtube.listPlaylistItems).toHaveBeenCalledTimes(1);
  });

  it('does NOT mark Pass-1-added entries read in the same run (regression)', async () => {
    // Bug: Pass 2 reused Pass 1's cached playlist snapshot, which was taken
    // BEFORE any inserts. Pass 2 then thought every just-inserted video was
    // "no longer in the playlist" and deleted the D1 row + marked the
    // Miniflux entry read. Fixed by mutating the cached playlist list when
    // we insert.
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [
          { id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' },
          { id: 101, url: 'https://youtu.be/bbbbbbbbbbb', title: 'B', status: 'unread' },
        ],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await runSync(mapping, { miniflux, youtube, state, logger });

    expect(inserted.map((i) => i.videoId)).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb']);
    expect(marked).toEqual([]); // no premature mark-read
    expect(await state.exists(100, 'PLa')).toBe(true);
    expect(await state.exists(101, 'PLa')).toBe(true);
  });
});

/** Wrap the test D1 binding so every prepared statement's SQL is recorded. */
function countingDb(): { db: D1Database; queries: string[] } {
  const queries: string[] = [];
  const wrapped = {
    prepare: (sql: string) => {
      queries.push(sql);
      return db.prepare(sql);
    },
  } as unknown as D1Database;
  return { db: wrapped, queries };
}

describe('runSync — Pass 1 tracked-entry lookups', () => {
  async function runWithTracked(n: number): Promise<string[]> {
    await db.prepare('DELETE FROM queue').run();
    const mapping: CategoryPlaylistMapping[] = [
      { category: 'A', playlistId: 'PLa' },
      { category: 'B', playlistId: 'PLb' },
    ];
    const entriesA: MinifluxEntry[] = [];
    const itemsA: PlaylistItemRef[] = [];
    const seed = new QueueState(db);
    for (let i = 0; i < n; i++) {
      const videoId = `v${String(i).padStart(10, '0')}`;
      entriesA.push({
        id: 1000 + i,
        url: `https://youtu.be/${videoId}`,
        title: 'T',
        status: 'unread',
      });
      itemsA.push({ playlistItemId: `PI_${i}`, videoId });
      await seed.insert({
        minifluxEntryId: 1000 + i,
        youtubeVideoId: videoId,
        youtubePlaylistId: 'PLa',
        playlistItemId: `PI_${i}`,
        addedAt: 1,
      });
    }
    const { client: miniflux } = fakeMiniflux({
      categories: [
        { id: 1, title: 'A' },
        { id: 2, title: 'B' },
      ],
      unreadByCategory: { 1: entriesA, 2: [] },
    });
    const { client: youtube, inserted } = fakeYouTube({ initialItems: { PLa: itemsA, PLb: [] } });
    const { db: counted, queries } = countingDb();
    const summary = await runSync(mapping, {
      miniflux,
      youtube,
      state: new QueueState(counted),
      logger,
    });
    expect(inserted).toEqual([]);
    expect(summary.skipped_tracked).toBe(n);
    return queries;
  }

  it('makes one tracked-entry query per pair, however many unread entries are tracked', async () => {
    const few = await runWithTracked(3);
    const many = await runWithTracked(30);

    const lookups = many.filter((q) => q.includes('SELECT miniflux_entry_id FROM queue'));
    expect(lookups).toHaveLength(2);
    // No per-entry exists() lookups.
    expect(many.some((q) => q.includes('miniflux_entry_id = ? AND youtube_playlist_id = ?'))).toBe(
      false,
    );
    // Total D1 statements do not grow with the backlog.
    expect(many).toHaveLength(few.length);
  });
});

describe('runSync — pass1 playlist list failures', () => {
  it('pass1: a failed playlist listing skips that pair and the run still succeeds', async () => {
    const mapping: CategoryPlaylistMapping[] = [
      { category: 'A', playlistId: 'PLbroken' },
      { category: 'B', playlistId: 'PLb' },
    ];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [
        { id: 1, title: 'A' },
        { id: 2, title: 'B' },
      ],
      unreadByCategory: {
        1: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
        2: [{ id: 200, url: 'https://youtu.be/bbbbbbbbbbb', title: 'B', status: 'unread' }],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({
      initialItems: { PLb: [] },
      listFatalByPlaylist: new Map([
        ['PLbroken', new FatalError('playlist_list_failed', 'simulated 500 backendError')],
      ]),
    });

    const state = new QueueState(db);
    const summary = await runSync(mapping, { miniflux, youtube, state, logger });

    expect(inserted).toEqual([{ playlistId: 'PLb', videoId: 'bbbbbbbbbbb' }]);
    expect(summary.pairs_skipped).toBe(1);
    expect(summary.added).toBe(1);
    // Nothing about the skipped pair's entry was decided.
    expect(marked).toEqual([]);
    expect(await state.exists(100, 'PLbroken')).toBe(false);
  });

  it('pass1: quota and auth failures on a listing still abort the run', async () => {
    for (const reason of ['quota_exhausted', 'invalid_grant']) {
      const mapping: CategoryPlaylistMapping[] = [
        { category: 'A', playlistId: 'PLa' },
        { category: 'B', playlistId: 'PLb' },
      ];
      const { client: miniflux } = fakeMiniflux({
        categories: [
          { id: 1, title: 'A' },
          { id: 2, title: 'B' },
        ],
        unreadByCategory: {
          1: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
          2: [],
        },
      });
      const { client: youtube } = fakeYouTube({
        initialItems: { PLb: [] },
        listFatalByPlaylist: new Map([['PLa', new FatalError(reason, 'simulated')]]),
      });
      const state = new QueueState(db);
      await expect(runSync(mapping, { miniflux, youtube, state, logger })).rejects.toMatchObject({
        reason,
      });
    }
  });
});

describe('runSync — quota: skip listings that cannot change anything', () => {
  const tracked = {
    id: 100,
    url: 'https://youtu.be/aaaaaaaaaaa',
    title: 'A',
    status: 'unread' as const,
  };

  async function seedTracked(state: QueueState): Promise<void> {
    await state.insert({
      minifluxEntryId: 100,
      youtubeVideoId: 'aaaaaaaaaaa',
      youtubePlaylistId: 'PLa',
      playlistItemId: 'PI1',
      addedAt: 1,
    });
  }

  it('quota: Pass 1 does not list a playlist when every unread entry is tracked', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [tracked, { id: 101, url: 'https://example.com/post', title: 'P', status: 'unread' }],
      },
    });
    const { client: youtube } = fakeYouTube({
      initialItems: { PLa: [{ playlistItemId: 'PI1', videoId: 'aaaaaaaaaaa' }] },
    });
    const state = new QueueState(db);
    await seedTracked(state);

    const summary = await runSync(
      mapping,
      { miniflux, youtube, state, logger },
      { runPass2: false },
    );
    expect(youtube.listPlaylistItems).not.toHaveBeenCalled();
    expect(summary.playlist_lists_skipped).toBe(1);
    expect(summary.skipped_tracked).toBe(1);
  });

  it('quota: Pass 1 lists the playlist when one unread entry is untracked', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [
          tracked,
          { id: 101, url: 'https://youtu.be/bbbbbbbbbbb', title: 'B', status: 'unread' },
        ],
      },
    });
    const { client: youtube, inserted } = fakeYouTube({
      initialItems: { PLa: [{ playlistItemId: 'PI1', videoId: 'aaaaaaaaaaa' }] },
    });
    const state = new QueueState(db);
    await seedTracked(state);

    const summary = await runSync(
      mapping,
      { miniflux, youtube, state, logger },
      { runPass2: false },
    );
    expect(youtube.listPlaylistItems).toHaveBeenCalledTimes(1);
    expect(summary.playlist_lists_skipped).toBe(0);
    expect(inserted).toEqual([{ playlistId: 'PLa', videoId: 'bbbbbbbbbbb' }]);
  });

  it('quota: a listing skipped in Pass 1 is not mistaken for an empty playlist in Pass 2', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: { 1: [tracked] },
    });
    const { client: youtube } = fakeYouTube({
      initialItems: { PLa: [{ playlistItemId: 'PI1', videoId: 'aaaaaaaaaaa' }] },
    });
    const state = new QueueState(db);
    await seedTracked(state);

    const summary = await runSync(mapping, { miniflux, youtube, state, logger });
    expect(summary.pass2_ran).toBe(true);
    // Pass 2 listed the playlist itself and found the video still there.
    expect(youtube.listPlaylistItems).toHaveBeenCalledTimes(1);
    expect(marked).toEqual([]);
    expect(await state.exists(100, 'PLa')).toBe(true);
  });

  it('quota: runPass2 false leaves removals for a later run', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: { 1: [] },
    });
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] } });
    const state = new QueueState(db);
    await seedTracked(state);

    const skipped = await runSync(
      mapping,
      { miniflux, youtube, state, logger },
      { runPass2: false },
    );
    expect(skipped.pass2_ran).toBe(false);
    expect(marked).toEqual([]);
    expect(youtube.listPlaylistItems).not.toHaveBeenCalled();
    expect(await state.exists(100, 'PLa')).toBe(true);

    const due = await runSync(mapping, { miniflux, youtube, state, logger });
    expect(due.pass2_ran).toBe(true);
    expect(marked).toEqual([100]);
    expect(await state.exists(100, 'PLa')).toBe(false);
  });
});

describe('runSync — Pass 2: detect removals', () => {
  it('marks entry read and deletes D1 row when video is no longer in playlist', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: { 1: [] },
    });
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await state.insert({
      minifluxEntryId: 100,
      youtubeVideoId: 'aaaaaaaaaaa',
      youtubePlaylistId: 'PLa',
      playlistItemId: 'PI1',
      addedAt: 1,
    });

    await runSync(mapping, { miniflux, youtube, state, logger });
    expect(marked).toEqual([100]);
    expect(await state.exists(100, 'PLa')).toBe(false);
  });

  it('does not mark entry read until removed from all tracked playlists', async () => {
    const mapping: CategoryPlaylistMapping[] = [
      { category: 'A', playlistId: 'PLa' },
      { category: 'B', playlistId: 'PLb' },
    ];
    const { client: miniflux, marked } = fakeMiniflux({
      categories: [
        { id: 1, title: 'A' },
        { id: 2, title: 'B' },
      ],
      unreadByCategory: { 1: [], 2: [] },
    });
    const { client: youtube } = fakeYouTube({
      initialItems: {
        PLa: [],
        PLb: [{ playlistItemId: 'PI2', videoId: 'aaaaaaaaaaa' }],
      },
    });

    const state = new QueueState(db);
    await state.insert({
      minifluxEntryId: 100,
      youtubeVideoId: 'aaaaaaaaaaa',
      youtubePlaylistId: 'PLa',
      playlistItemId: 'PI1',
      addedAt: 1,
    });
    await state.insert({
      minifluxEntryId: 100,
      youtubeVideoId: 'aaaaaaaaaaa',
      youtubePlaylistId: 'PLb',
      playlistItemId: 'PI2',
      addedAt: 2,
    });

    await runSync(mapping, { miniflux, youtube, state, logger });
    expect(marked).toEqual([]);
    expect(await state.exists(100, 'PLa')).toBe(false);
    expect(await state.exists(100, 'PLb')).toBe(true);
  });

  it('preserves D1 row when markRead throws non-404 so the next run can retry (regression)', async () => {
    // Pre-fix bug: Pass 2 deleted the D1 row, THEN called markRead. If
    // markRead failed with anything other than 404 (transient 5xx, network
    // blip), the catch logged and continued — but the D1 row was already
    // gone, leaving the Miniflux entry unread forever with no record to
    // drive a retry. The fix reverses the order: markRead first, only
    // delete on success or 404.
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: { 1: [] },
      markReadFails: new Set([100]),
    });
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await state.insert({
      minifluxEntryId: 100,
      youtubeVideoId: 'aaaaaaaaaaa',
      youtubePlaylistId: 'PLa',
      playlistItemId: 'PI1',
      addedAt: 1,
    });

    // Should not throw — failures are logged at error and the run continues.
    await runSync(mapping, { miniflux, youtube, state, logger });

    // D1 row preserved so the next run will retry markRead.
    expect(await state.exists(100, 'PLa')).toBe(true);
  });

  it('treats Miniflux 404 on mark_read as clean terminal state', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: { 1: [] },
      markReadNotFound: new Set([100]),
    });
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    await state.insert({
      minifluxEntryId: 100,
      youtubeVideoId: 'aaaaaaaaaaa',
      youtubePlaylistId: 'PLa',
      playlistItemId: 'PI1',
      addedAt: 1,
    });

    // Should not throw
    await runSync(mapping, { miniflux, youtube, state, logger });
    expect(await state.exists(100, 'PLa')).toBe(false);
  });

  it('logs+skips a stale playlist (Pass 2 404) without aborting the whole run (regression)', async () => {
    // Setup: two playlists have queue rows — PLa is a current mapping, PLstale
    // is a leftover row from a prior config. YouTube returns
    // FatalError('playlist_list_failed') for PLstale (simulating a 404).
    // Pass 2 should log_warn + continue, then process PLa's removals cleanly
    // — NOT abort with FatalError.
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: { 1: [] }, // entry 100 is now read on Miniflux; Pass 2 will mark_read entry 200 via removal detection
    });
    const { client: youtube } = fakeYouTube({
      initialItems: { PLa: [] }, // PLa is empty (video was removed)
      listFatalByPlaylist: new Map([
        ['PLstale', new FatalError('playlist_list_failed', 'simulated 404')],
      ]),
    });

    const state = new QueueState(db);
    // Row in the current playlist that Pass 2 should process
    await state.insert({
      minifluxEntryId: 200,
      youtubeVideoId: 'bbbbbbbbbbb',
      youtubePlaylistId: 'PLa',
      playlistItemId: 'PI1',
      addedAt: 1,
    });
    // Orphan row in the stale playlist that will 404
    await state.insert({
      minifluxEntryId: 300,
      youtubeVideoId: 'cccccccccccc',
      youtubePlaylistId: 'PLstale',
      playlistItemId: 'PI2',
      addedAt: 1,
    });

    // Should not throw. Regression: pre-fix, this threw FatalError.
    await runSync(mapping, { miniflux, youtube, state, logger });

    // PLa's removal was processed — row deleted, entry 200 marked read.
    expect(await state.exists(200, 'PLa')).toBe(false);
    expect(miniflux.markRead).toHaveBeenCalledWith([200]);
    // PLstale row is untouched (Pass 2 skipped it entirely).
    expect(await state.exists(300, 'PLstale')).toBe(true);
  });
});

describe('runSync — Pass 2: listings that cannot be trusted', () => {
  const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
  const noUnread = { categories: [{ id: 1, title: 'X' }], unreadByCategory: { 1: [] } };
  const item = (n: number): PlaylistItemRef => ({
    playlistItemId: `PI${n}`,
    videoId: `video${String(n).padStart(6, '0')}`,
  });
  const track = async (state: QueueState, n: number, playlistId: string): Promise<void> =>
    state.insert({
      minifluxEntryId: n,
      youtubeVideoId: item(n).videoId,
      youtubePlaylistId: playlistId,
      playlistItemId: `PI${n}`,
      addedAt: 1,
    });

  it('an empty listing followed by a full one removes nothing', async () => {
    const { client: miniflux, marked } = fakeMiniflux(noUnread);
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [item(1), item(2)] } });
    vi.mocked(youtube.listPlaylistItems).mockResolvedValueOnce([]);
    const state = new QueueState(db);
    await track(state, 1, 'PLa');
    await track(state, 2, 'PLa');

    const summary = await runSync(mapping, { miniflux, youtube, state, logger });

    expect(marked).toEqual([]);
    expect(await state.rowsForPlaylist('PLa')).toHaveLength(2);
    expect(summary.playlist_items).toEqual({ PLa: 2 });
  });

  it('a short listing removes only what both listings lack', async () => {
    const { client: miniflux, marked } = fakeMiniflux(noUnread);
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [item(1), item(2)] } });
    vi.mocked(youtube.listPlaylistItems).mockResolvedValueOnce([item(1)]);
    const state = new QueueState(db);
    for (const n of [1, 2, 3]) await track(state, n, 'PLa');

    await runSync(mapping, { miniflux, youtube, state, logger });

    expect(marked).toEqual([3]);
    expect(await state.entryIdsForPlaylist('PLa')).toEqual(new Set([1, 2]));
  });

  it('two empty listings mark everything read', async () => {
    const { client: miniflux, marked } = fakeMiniflux(noUnread);
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] } });
    const state = new QueueState(db);
    await track(state, 1, 'PLa');
    await track(state, 2, 'PLa');

    await runSync(mapping, { miniflux, youtube, state, logger });

    expect(marked.sort()).toEqual([1, 2]);
    expect(await state.rowsForPlaylist('PLa')).toEqual([]);
    expect(youtube.listPlaylistItems).toHaveBeenCalledTimes(2);
  });

  it('a failed confirmation leaves the playlist for the next run', async () => {
    const { client: miniflux, marked } = fakeMiniflux(noUnread);
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] } });
    vi.mocked(youtube.listPlaylistItems)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new PlaylistListError('PLa', 503, 'simulated 503'));
    const state = new QueueState(db);
    await track(state, 1, 'PLa');

    const summary = await runSync(mapping, { miniflux, youtube, state, logger });

    expect(marked).toEqual([]);
    expect(await state.exists(1, 'PLa')).toBe(true);
    expect(summary.pairs_skipped).toBe(1);
  });

  const gone = (id: string, status = 404): Map<string, FatalError> =>
    new Map([[id, new PlaylistListError(id, status, `simulated ${status}`)]]);

  it('a deleted, unmapped playlist has its entries marked read and its rows dropped', async () => {
    const { client: miniflux, marked } = fakeMiniflux(noUnread);
    const { client: youtube } = fakeYouTube({
      initialItems: { PLa: [item(500)] },
      listFatalByPlaylist: gone('PLgone'),
    });
    const state = new QueueState(db);
    await track(state, 500, 'PLa');
    await track(state, 500, 'PLgone'); // still in PLa, so it must stay unread
    for (let n = 1; n <= 101; n++) await track(state, n, 'PLgone');

    const summary = await runSync(mapping, { miniflux, youtube, state, logger });

    expect(marked).toHaveLength(101);
    expect(marked).not.toContain(500);
    expect(miniflux.markRead).toHaveBeenCalledTimes(2);
    expect(await state.allPlaylistIds()).toEqual(['PLa']);
    expect(summary.pairs_skipped).toBe(0);
    expect(summary.marked_read).toBe(101);
  });

  it('keeps the rows of a 404 playlist that is still mapped', async () => {
    const { client: miniflux, marked } = fakeMiniflux(noUnread);
    const { client: youtube } = fakeYouTube({
      initialItems: { PLb: [item(2)] },
      listFatalByPlaylist: gone('PLa'),
    });
    const state = new QueueState(db);
    await track(state, 1, 'PLa');
    await track(state, 2, 'PLb');

    const summary = await runSync(mapping, { miniflux, youtube, state, logger });

    expect(marked).toEqual([]);
    expect(await state.exists(1, 'PLa')).toBe(true);
    expect(summary.pairs_skipped).toBe(1);
  });

  it('keeps the rows when no other playlist listed, or the error is not a 404', async () => {
    const cases: [number, Record<string, PlaylistItemRef[]>][] = [
      [404, {}],
      [503, { PLa: [item(2)] }],
    ];
    for (const [status, items] of cases) {
      const { client: miniflux, marked } = fakeMiniflux(noUnread);
      const { client: youtube } = fakeYouTube({
        initialItems: items,
        listFatalByPlaylist: gone('PLgone', status),
      });
      const state = new QueueState(db);
      await track(state, 1, 'PLgone');
      if (status === 503) await track(state, 2, 'PLa');

      await runSync(mapping, { miniflux, youtube, state, logger });

      expect(marked).toEqual([]);
      expect(await state.exists(1, 'PLgone')).toBe(true);
    }
  });

  it('keeps the rows of a deleted playlist when Miniflux fails', async () => {
    const { client: miniflux } = fakeMiniflux({ ...noUnread, markReadFails: new Set([1]) });
    const { client: youtube } = fakeYouTube({
      initialItems: { PLa: [item(2)] },
      listFatalByPlaylist: gone('PLgone'),
    });
    const state = new QueueState(db);
    await track(state, 1, 'PLgone');
    await track(state, 2, 'PLa');

    const summary = await runSync(mapping, { miniflux, youtube, state, logger });

    expect(await state.exists(1, 'PLgone')).toBe(true);
    expect(summary.removal_errors).toBe(1);
  });
});

describe('runSync — fatal errors', () => {
  it('propagates FatalError from YouTube list (e.g. quota exhausted)', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [{ id: 100, url: 'https://youtu.be/aaaaaaaaaaa', title: 'A', status: 'unread' }],
      },
    });
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] }, fatalOnList: true });

    const state = new QueueState(db);
    await expect(runSync(mapping, { miniflux, youtube, state, logger })).rejects.toBeInstanceOf(
      FatalError,
    );
  });

  it('returns immediately when mapping is empty', async () => {
    const { client: miniflux } = fakeMiniflux({
      categories: [],
      unreadByCategory: {},
    });
    const { client: youtube } = fakeYouTube({ initialItems: {} });
    const state = new QueueState(db);
    await runSync([], { miniflux, youtube, state, logger });
    expect(miniflux.listCategories).not.toHaveBeenCalled();
  });
});

describe('runSync — backlog summary fields', () => {
  it('reports playlist size, tracked rows, unread entries and skipped pairs', async () => {
    const mapping: CategoryPlaylistMapping[] = [
      { category: 'X', playlistId: 'PLa' },
      { category: 'Missing', playlistId: 'PLb' },
    ];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: {
        1: [
          {
            id: 1,
            url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
            title: 'a',
            status: 'unread',
          },
          {
            id: 2,
            url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
            title: 'b',
            status: 'unread',
          },
        ],
      },
    });
    const { client: youtube } = fakeYouTube({
      initialItems: { PLa: [{ playlistItemId: 'PI_x', videoId: 'xxxxxxxxxxx' }] },
    });

    const state = new QueueState(db);
    const summary = await runSync(mapping, { miniflux, youtube, state, logger });

    expect(summary.unread_entries).toEqual({ X: 2 });
    // One pre-existing video plus the two this run added.
    expect(summary.playlist_items).toEqual({ PLa: 3 });
    expect(summary.tracked_rows).toEqual({ PLa: 2 });
    // The 'Missing' category does not exist in Miniflux.
    expect(summary.pairs_skipped).toBe(1);
    expect(summary.pass2_pending_removals).toBe(0);
  });

  it('counts removals that could not be processed as pending, and their rows as still tracked', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: { 1: [] },
      markReadFails: new Set([100]),
    });
    const { client: youtube } = fakeYouTube({ initialItems: { PLa: [] } });

    const state = new QueueState(db);
    for (const [entry, video] of [
      [100, 'aaaaaaaaaaa'],
      [101, 'bbbbbbbbbbb'],
    ] as const) {
      await state.insert({
        minifluxEntryId: entry,
        youtubeVideoId: video,
        youtubePlaylistId: 'PLa',
        playlistItemId: `PI${entry}`,
        addedAt: 1,
      });
    }

    const summary = await runSync(mapping, { miniflux, youtube, state, logger });

    // Removals are marked read in one request, so they fail and retry together.
    expect(summary.pass2_pending_removals).toBe(2);
    expect(summary.tracked_rows).toEqual({ PLa: 2 });
    expect(summary.playlist_items).toEqual({ PLa: 0 });
  });

  it('counts a Pass 2 playlist that could not be listed as a skipped pair', async () => {
    const mapping: CategoryPlaylistMapping[] = [{ category: 'X', playlistId: 'PLa' }];
    const { client: miniflux } = fakeMiniflux({
      categories: [{ id: 1, title: 'X' }],
      unreadByCategory: { 1: [] },
    });
    const { client: youtube } = fakeYouTube({
      initialItems: { PLa: [] },
      listFatalByPlaylist: new Map([
        ['PLstale', new FatalError('playlist_list_failed', 'simulated 404')],
      ]),
    });
    const state = new QueueState(db);
    await state.insert({
      minifluxEntryId: 300,
      youtubeVideoId: 'ccccccccccc',
      youtubePlaylistId: 'PLstale',
      playlistItemId: 'PI2',
      addedAt: 1,
    });

    const summary = await runSync(mapping, { miniflux, youtube, state, logger });
    expect(summary.pairs_skipped).toBe(1);
    expect(summary.tracked_rows).toEqual({});
  });
});
