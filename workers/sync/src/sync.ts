import { extractVideo } from './config';
import {
  FatalError,
  MinifluxEntryNotFoundError,
  PlaylistFullError,
  PlaylistListError,
  VideoUnavailableError,
} from './types';
import type { CategoryPlaylistMapping, PlaylistItemRef } from './types';
import type { MinifluxClient } from './miniflux';
import type { YouTubeClient } from './youtube';
import type { QueueState } from './state';
import type { Logger } from './logger';

/** Entries marked read per request when a whole playlist is retired. */
const MARK_READ_BATCH = 100;

export interface SyncDeps {
  miniflux: MinifluxClient;
  youtube: YouTubeClient;
  state: QueueState;
  logger: Logger;
  now?: () => number;
}

/**
 * High-level outcome of a single sync run. Returned to callers that want to
 * surface counts (e.g. the synchronous `/sync?wait=1` operator endpoint and
 * the structured `sync_complete` log line). Side-effect-equivalent fakes used
 * in tests can ignore the return value.
 */
export interface RunSummary {
  added: number;
  marked_read: number;
  skipped_tracked: number;
  skipped_existing_in_playlist: number;
  skipped_unavailable: number;
  skipped_shorts: number;
  entry_errors: number;
  removal_errors: number;
  /**
   * Mapped pairs Pass 1 skipped entirely this run (category missing in
   * Miniflux, unread listing failed, or the playlist listing failed), plus
   * tracked playlists Pass 2 skipped (listing or D1 read failed), plus pairs
   * whose playlist YouTube reported full.
   */
  pairs_skipped: number;
  /**
   * Distinct playlists YouTube refused an insert into because they hold the
   * maximum number of items. Their pairs stop inserting for the rest of the
   * run and their entries stay unread.
   */
  playlist_full: number;
  /**
   * Unread entries whose URL is not a YouTube video. Left unread (the user
   * may want to read them in Miniflux), so the same entries are counted
   * again on every run; this is a level, not a rate.
   */
  skipped_not_youtube: number;
  /**
   * Pairs whose playlist Pass 1 did not list because every unread entry was
   * already tracked (or needs no playlist lookup), so the listing could not
   * change anything.
   */
  playlist_lists_skipped: number;
  /** False when this run left out Pass 2 (`PASS2_EVERY_N_RUNS`). */
  pass2_ran: boolean;
  quota_used: number;
  duration_ms: number;
  /** Items in each playlist listed this run (after this run's inserts), keyed by playlist id. */
  playlist_items: Record<string, number>;
  /** D1 rows left for each playlist Pass 2 read, after this run's deletions, keyed by playlist id. */
  tracked_rows: Record<string, number>;
  /** Unread entries listed in each mapped Miniflux category, keyed by category name. */
  unread_entries: Record<string, number>;
  /** Rows whose video left the playlist but which are still in D1 after this run. */
  pass2_pending_removals: number;
}

function emptySummary(): Omit<RunSummary, 'quota_used' | 'duration_ms'> {
  return {
    playlist_items: {},
    tracked_rows: {},
    unread_entries: {},
    pass2_pending_removals: 0,
    added: 0,
    marked_read: 0,
    skipped_tracked: 0,
    skipped_existing_in_playlist: 0,
    skipped_unavailable: 0,
    skipped_shorts: 0,
    entry_errors: 0,
    removal_errors: 0,
    pairs_skipped: 0,
    playlist_full: 0,
    skipped_not_youtube: 0,
    playlist_lists_skipped: 0,
    pass2_ran: false,
  };
}

export interface RunOptions {
  /**
   * Whether this run includes Pass 2 (removal detection). Default true.
   * Scheduled runs set it from `PASS2_EVERY_N_RUNS`; manual runs leave the
   * default, so they always run Pass 2.
   */
  runPass2?: boolean;
}

/**
 * Run one sync cycle. Implements the canonical algorithm in AGENTS.md:
 *
 *   Pass 1: for each (category, playlist) pair, fetch unread Miniflux entries
 *           and insert any whose video isn't already in D1 or in the playlist.
 *   Pass 2: for each tracked playlist, detect videos the user has removed and
 *           clean up D1; mark Miniflux entries read once their last D1 row
 *           is gone.
 *
 * Errors strategy: per-entry failures inside Pass 1 are logged and skipped so a
 * single bad entry never aborts the run. Only `FatalError` (quota, invalid
 * grant) escapes; the caller pings Healthchecks failure and rethrows.
 */
export async function runSync(
  mapping: CategoryPlaylistMapping[],
  deps: SyncDeps,
  options: RunOptions = {},
): Promise<RunSummary> {
  const { miniflux, youtube, state, logger } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const startedAt = Date.now();
  const counts = emptySummary();

  if (mapping.length === 0) {
    logger.info('sync_noop', { reason: 'empty_mapping' });
    return { ...counts, quota_used: youtube.quotaUsed, duration_ms: Date.now() - startedAt };
  }

  // ── Resolve category names → category IDs once per run ────────────────────
  const categories = await miniflux.listCategories();
  const categoryIdByName = new Map<string, number>();
  for (const c of categories) categoryIdByName.set(c.title, c.id);

  // ── Cache YouTube playlist contents (one fetch per unique playlist) ───────
  const playlistCache = new Map<string, PlaylistItemRef[]>();

  async function getPlaylistItems(playlistId: string): Promise<PlaylistItemRef[]> {
    const cached = playlistCache.get(playlistId);
    if (cached !== undefined) return cached;
    const items = await youtube.listPlaylistItems(playlistId);
    playlistCache.set(playlistId, items);
    return items;
  }

  // ── Tracked entry ids per playlist (one D1 query per unique playlist) ────
  // Pass 1 checks each unread entry against this set in memory rather than
  // one D1 round trip per entry. Kept current as Pass 1 inserts rows.
  const trackedCache = new Map<string, Set<number>>();

  async function getTrackedEntryIds(playlistId: string): Promise<Set<number>> {
    const cached = trackedCache.get(playlistId);
    if (cached !== undefined) return cached;
    const ids = await state.entryIdsForPlaylist(playlistId);
    trackedCache.set(playlistId, ids);
    return ids;
  }

  // Playlists YouTube reported full this run. No insert into them can
  // succeed, so later pairs mapped to the same playlist are skipped too.
  const fullPlaylists = new Set<string>();

  // ── Pass 1: add new videos ────────────────────────────────────────────────
  for (const pair of mapping) {
    if (fullPlaylists.has(pair.playlistId)) {
      logger.debug('pair_skipped_playlist_full', {
        category: pair.category,
        playlist_id: pair.playlistId,
      });
      counts.pairs_skipped++;
      continue;
    }
    const categoryId = categoryIdByName.get(pair.category);
    if (categoryId === undefined) {
      logger.warn('miniflux_category_not_found', {
        category: pair.category,
        playlist_id: pair.playlistId,
      });
      counts.pairs_skipped++;
      continue;
    }

    let unread: Awaited<ReturnType<MinifluxClient['listUnreadInCategory']>>;
    try {
      unread = await miniflux.listUnreadInCategory(categoryId);
    } catch (err) {
      logger.error('miniflux_list_unread_failed', {
        category: pair.category,
        category_id: categoryId,
        error: errMsg(err),
      });
      counts.pairs_skipped++;
      continue;
    }
    counts.unread_entries[pair.category] = unread.length;

    let tracked: Set<number>;
    try {
      tracked = await getTrackedEntryIds(pair.playlistId);
    } catch (err) {
      logger.error('state_tracked_ids_failed', {
        playlist_id: pair.playlistId,
        error: errMsg(err),
      });
      counts.pairs_skipped++;
      continue;
    }

    // The listing is only needed to find an untracked entry's video in the
    // playlist (backfill) or to avoid inserting a duplicate. When every
    // unread entry is already tracked, not a YouTube URL, or a Short this
    // pair drops, the listing cannot change what Pass 1 does: skip it and
    // save the quota. Pass 2 lists the playlist itself when it runs.
    const needsListing = unread.some((entry) => {
      if (tracked.has(entry.id)) return false;
      const extracted = extractVideo(entry.url);
      if (extracted === null) return false;
      return !(pair.skipShorts === true && extracted.isShort);
    });

    let playlistItems: PlaylistItemRef[];
    try {
      if (needsListing) {
        playlistItems = await getPlaylistItems(pair.playlistId);
      } else {
        // Not cached: Pass 2 must see the real listing, not this stand-in.
        playlistItems = [];
        counts.playlist_lists_skipped++;
        logger.debug('playlist_list_skipped', {
          playlist_id: pair.playlistId,
          unread: unread.length,
        });
      }
    } catch (err) {
      // A failed listing (YouTube 5xx, a transient 404) is about this one
      // playlist: skip the pair and let the next run retry it. Quota and
      // auth failures are FatalErrors with other reasons and still abort the
      // run — youtube.ts classifies quota 403s before this point.
      if (err instanceof FatalError && err.reason !== 'playlist_list_failed') throw err;
      logger.error('youtube_list_playlist_failed', {
        playlist_id: pair.playlistId,
        phase: 'pass1',
        ...(err instanceof PlaylistListError ? { status: err.status } : {}),
        error: errMsg(err),
      });
      counts.pairs_skipped++;
      continue;
    }
    // videoId → PlaylistItemRef lookup so we can grab the real playlistItemId
    // when a video is already in the playlist (e.g. user added it manually,
    // or FluxTube added it on a prior run and the D1 row was lost). We still
    // need to write a D1 row so Pass 2 can detect the user's removal later.
    const playlistItemByVideoId = new Map(playlistItems.map((it) => [it.videoId, it]));

    for (const entry of unread) {
      const extracted = extractVideo(entry.url);
      if (extracted === null) {
        // Not marked read and not recorded, so the entry comes back on every
        // run. Counted in the summary and logged at debug, so one feed of
        // non-YouTube links cannot produce unbounded warn volume.
        counts.skipped_not_youtube++;
        logger.debug('not_a_youtube_url', {
          entry_id: entry.id,
          url: entry.url,
        });
        continue;
      }
      const { videoId, isShort } = extracted;

      try {
        // skip_shorts: drop /shorts/ URLs cleanly — never inserted into the
        // playlist; the Miniflux entry is marked read directly so the queue
        // doesn't grow. URL-based detection only; Shorts that arrive as
        // /watch?v= URLs slip through (would need a videos.list quota call).
        if (pair.skipShorts && isShort) {
          try {
            await miniflux.markRead([entry.id]);
          } catch (markErr) {
            if (markErr instanceof MinifluxEntryNotFoundError) {
              logger.info('entry_gone_from_miniflux', { entry_id: entry.id });
            } else {
              logger.error('miniflux_mark_read_failed', {
                entry_id: entry.id,
                error: errMsg(markErr),
              });
            }
          }
          counts.skipped_shorts++;
          logger.info('skipped_short', {
            entry_id: entry.id,
            video_id: videoId,
            playlist_id: pair.playlistId,
          });
          continue;
        }

        if (tracked.has(entry.id)) {
          counts.skipped_tracked++;
          logger.debug('skipped_tracked', {
            entry_id: entry.id,
            video_id: videoId,
            playlist_id: pair.playlistId,
          });
          continue;
        }

        const existingRef = playlistItemByVideoId.get(videoId);
        if (existingRef !== undefined) {
          // Video is already in the playlist but no D1 row exists for it:
          // either the user added it manually, or FluxTube added it on a
          // prior run whose D1 row was lost. Track it now so Pass 2 can
          // detect the user removing it later and mark the Miniflux entry
          // read at that point.
          await state.insert({
            minifluxEntryId: entry.id,
            youtubeVideoId: videoId,
            youtubePlaylistId: pair.playlistId,
            playlistItemId: existingRef.playlistItemId,
            addedAt: now(),
          });
          tracked.add(entry.id);
          counts.skipped_existing_in_playlist++;
          logger.info('tracked_existing_in_playlist', {
            entry_id: entry.id,
            video_id: videoId,
            playlist_id: pair.playlistId,
            playlist_item_id: existingRef.playlistItemId,
          });
          continue;
        }

        const item = await youtube.insertPlaylistItem(pair.playlistId, videoId);
        await state.insert({
          minifluxEntryId: entry.id,
          youtubeVideoId: videoId,
          youtubePlaylistId: pair.playlistId,
          playlistItemId: item.playlistItemId,
          addedAt: now(),
        });
        tracked.add(entry.id);
        playlistItemByVideoId.set(videoId, item);
        // Keep the per-run playlist cache consistent with what we just
        // inserted on YouTube — otherwise Pass 2, which reads from the same
        // cache, treats the just-added video as "no longer in playlist" and
        // wrongly deletes the D1 row + marks the Miniflux entry read.
        playlistItems.push(item);
        counts.added++;
        logger.info('added', {
          entry_id: entry.id,
          video_id: videoId,
          playlist_id: pair.playlistId,
          playlist_item_id: item.playlistItemId,
        });
      } catch (err) {
        if (err instanceof PlaylistFullError) {
          // About the playlist, not the video: leave this and every remaining
          // entry of the pair unread, and retry on a later run once the user
          // has made room.
          fullPlaylists.add(pair.playlistId);
          counts.playlist_full++;
          counts.pairs_skipped++;
          logger.error('playlist_full', {
            playlist_id: pair.playlistId,
            category: pair.category,
            entry_id: entry.id,
            video_id: videoId,
            hint: "The playlist holds YouTube's maximum number of items. Remove watched videos to make room; entries stay unread until then.",
          });
          break;
        }
        if (err instanceof VideoUnavailableError) {
          try {
            await miniflux.markRead([entry.id]);
          } catch (markErr) {
            if (markErr instanceof MinifluxEntryNotFoundError) {
              logger.info('entry_gone_from_miniflux', { entry_id: entry.id });
            } else {
              logger.error('miniflux_mark_read_failed', {
                entry_id: entry.id,
                error: errMsg(markErr),
              });
            }
          }
          counts.skipped_unavailable++;
          logger.info('skipped_unavailable', {
            entry_id: entry.id,
            video_id: videoId,
          });
          continue;
        }
        if (err instanceof FatalError) throw err;
        counts.entry_errors++;
        logger.error('entry_processing_failed', {
          entry_id: entry.id,
          video_id: videoId,
          playlist_id: pair.playlistId,
          error: errMsg(err),
        });
      }
    }
  }

  // ── Pass 2: detect removals across all tracked playlists ──────────────────
  // Skipped on runs PASS2_EVERY_N_RUNS leaves out: a removal is then noticed
  // on the next run that includes Pass 2.
  const runPass2 = options.runPass2 ?? true;
  if (!runPass2) logger.info('pass2_skipped', { reason: 'not_due' });
  counts.pass2_ran = runPass2;
  const trackedPlaylistIds = runPass2 ? await state.allPlaylistIds() : [];

  const mappedPlaylistIds = new Set(mapping.map((p) => p.playlistId));
  // Unmapped tracked playlists that returned 404; handled after the loop.
  const missingUnmapped: string[] = [];

  for (const playlistId of trackedPlaylistIds) {
    let playlistItems: PlaylistItemRef[];
    try {
      playlistItems = await getPlaylistItems(playlistId);
    } catch (err) {
      // Pass 2 iterates whatever's in D1. Unlike Pass 1 — where playlists
      // come from operator-configured mappings and a 404 means a real
      // config error — Pass 2's playlist set can include stale rows from a
      // previous config (e.g. a v0-era playlist that got removed from
      // the mapping without deleting its queue rows). A failed listing
      // skips this playlist, not the whole run.
      //
      // Only a 404 says the playlist is gone. A 5xx, 429 or non-quota 403
      // is transient or about access: the rows must stay, so it is logged
      // as a plain listing failure without the clean-up hint.
      //
      // Other quota / auth Fatal reasons still propagate — those aren't
      // per-playlist.
      if (err instanceof PlaylistListError && err.status === 404) {
        if (!mappedPlaylistIds.has(playlistId)) {
          missingUnmapped.push(playlistId);
          continue;
        }
        logger.warn('pass2_playlist_missing', {
          playlist_id: playlistId,
          status: err.status,
          hint: 'A mapped playlist returned 404. If you deleted it, remove its mapping: the next Pass 2 then marks its entries read and drops its rows.',
        });
        counts.pairs_skipped++;
        continue;
      }
      if (err instanceof FatalError && err.reason !== 'playlist_list_failed') throw err;
      logger.error('youtube_list_playlist_failed', {
        playlist_id: playlistId,
        phase: 'pass2',
        ...(err instanceof PlaylistListError ? { status: err.status } : {}),
        error: errMsg(err),
      });
      counts.pairs_skipped++;
      continue;
    }
    let currentVideoIds = new Set(playlistItems.map((it) => it.videoId));

    let tracked: Awaited<ReturnType<QueueState['rowsForPlaylist']>>;
    try {
      tracked = await state.rowsForPlaylist(playlistId);
    } catch (err) {
      logger.error('state_rows_for_playlist_failed', {
        playlist_id: playlistId,
        error: errMsg(err),
      });
      counts.pairs_skipped++;
      continue;
    }
    counts.tracked_rows[playlistId] = tracked.length;

    // A removal is final: the entry is marked read and its row deleted. So
    // never act on one listing alone, which YouTube can return short or empty
    // with a 200. List again and treat as removed only what both lack.
    const missing = tracked.filter((row) => !currentVideoIds.has(row.youtubeVideoId));
    if (missing.length > 0) {
      let second: PlaylistItemRef[];
      try {
        second = await youtube.listPlaylistItems(playlistId);
      } catch (err) {
        if (err instanceof FatalError && err.reason !== 'playlist_list_failed') throw err;
        logger.error('youtube_list_playlist_failed', {
          playlist_id: playlistId,
          phase: 'pass2_confirm',
          ...(err instanceof PlaylistListError ? { status: err.status } : {}),
          error: errMsg(err),
        });
        counts.pairs_skipped++;
        continue;
      }
      const secondIds = new Set(second.map((it) => it.videoId));
      const reappeared = missing.filter((row) => secondIds.has(row.youtubeVideoId)).length;
      if (reappeared > 0) {
        logger.warn('pass2_listing_incomplete', {
          playlist_id: playlistId,
          first_items: playlistItems.length,
          second_items: second.length,
          reappeared,
        });
      }
      if (second.length > playlistItems.length) playlistCache.set(playlistId, second);
      currentVideoIds = new Set([...currentVideoIds, ...secondIds]);
    }

    for (const row of tracked) {
      if (currentVideoIds.has(row.youtubeVideoId)) continue;

      try {
        // Mark Miniflux read BEFORE deleting the D1 row. If we deleted first
        // and the markRead call later failed with a non-404, we'd lose the
        // link between the entry and any D1 record — the entry would stay
        // unread in Miniflux forever with no retry. With this order, a
        // transient markRead failure leaves the D1 row in place and the next
        // Pass 2 retries naturally. 404 is a clean miss — proceed to delete.
        const isLastTrackingRow = !(await state.hasOtherRowsForEntry(
          row.minifluxEntryId,
          playlistId,
        ));

        if (isLastTrackingRow) {
          try {
            await miniflux.markRead([row.minifluxEntryId]);
            counts.marked_read++;
            logger.info('marked_read', {
              entry_id: row.minifluxEntryId,
              video_id: row.youtubeVideoId,
              playlist_id: playlistId,
            });
          } catch (err) {
            if (err instanceof MinifluxEntryNotFoundError) {
              counts.marked_read++;
              logger.info('entry_gone_from_miniflux', {
                entry_id: row.minifluxEntryId,
                video_id: row.youtubeVideoId,
                playlist_id: playlistId,
              });
            } else {
              throw err;
            }
          }
        }

        await state.delete(row.minifluxEntryId, playlistId);
        counts.tracked_rows[playlistId] = (counts.tracked_rows[playlistId] ?? 1) - 1;
      } catch (err) {
        if (err instanceof FatalError) throw err;
        counts.removal_errors++;
        counts.pass2_pending_removals++;
        logger.error('removal_processing_failed', {
          entry_id: row.minifluxEntryId,
          video_id: row.youtubeVideoId,
          playlist_id: playlistId,
          error: errMsg(err),
        });
      }
    }
  }

  // ── Deleted playlists ─────────────────────────────────────────────────────
  // A tracked playlist existed when its rows were written, so a 404 on one that
  // is no longer mapped means the user deleted it: every video in it is removed.
  // Act only if another playlist listed fine this run, so a YouTube account
  // that lost access to everything is not mistaken for deleted playlists.
  for (const playlistId of missingUnmapped) {
    if (playlistCache.size === 0) {
      logger.warn('pass2_playlist_missing', {
        playlist_id: playlistId,
        status: 404,
        hint: 'No other playlist could be listed this run, so this 404 is not treated as a deletion.',
      });
      counts.pairs_skipped++;
      continue;
    }
    try {
      // Same order as above: mark read first, so a failure leaves the rows and
      // the next Pass 2 retries. Miniflux ignores ids it no longer has.
      const entryIds = await state.entryIdsOnlyInPlaylist(playlistId);
      for (let i = 0; i < entryIds.length; i += MARK_READ_BATCH) {
        await miniflux.markRead(entryIds.slice(i, i + MARK_READ_BATCH));
      }
      await state.deletePlaylist(playlistId);
      counts.marked_read += entryIds.length;
      logger.info('pass2_playlist_retired', {
        playlist_id: playlistId,
        marked_read: entryIds.length,
      });
    } catch (err) {
      counts.removal_errors++;
      logger.error('playlist_retire_failed', { playlist_id: playlistId, error: errMsg(err) });
    }
  }

  for (const [playlistId, items] of playlistCache) {
    counts.playlist_items[playlistId] = items.length;
  }

  const summary: RunSummary = {
    ...counts,
    quota_used: youtube.quotaUsed,
    duration_ms: Date.now() - startedAt,
  };
  logger.info('sync_complete', { ...summary });
  return summary;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
