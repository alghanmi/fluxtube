import type { QueueRow } from './types';

/**
 * D1 access for the `queue` tracking table. All times are unix seconds UTC.
 *
 * Column ↔ field mapping is camelCase on the TS side, snake_case in SQL.
 */
export class QueueState {
  constructor(private readonly db: D1Database) {}

  async exists(minifluxEntryId: number, youtubePlaylistId: string): Promise<boolean> {
    const row = await this.db
      .prepare(
        'SELECT 1 AS x FROM queue WHERE miniflux_entry_id = ? AND youtube_playlist_id = ? LIMIT 1',
      )
      .bind(minifluxEntryId, youtubePlaylistId)
      .first<{ x: number }>();
    return row !== null;
  }

  /**
   * Every Miniflux entry id tracked for one playlist, in one query. Pass 1
   * loads this once per playlist and checks entries against it in memory,
   * instead of one `exists()` round trip per unread entry.
   */
  async entryIdsForPlaylist(youtubePlaylistId: string): Promise<Set<number>> {
    const result = await this.db
      .prepare('SELECT miniflux_entry_id FROM queue WHERE youtube_playlist_id = ?')
      .bind(youtubePlaylistId)
      .all<{ miniflux_entry_id: number }>();
    return new Set((result.results ?? []).map((r) => r.miniflux_entry_id));
  }

  async insert(row: QueueRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO queue
           (miniflux_entry_id, youtube_video_id, youtube_playlist_id, playlist_item_id, added_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(miniflux_entry_id, youtube_playlist_id) DO NOTHING`,
      )
      .bind(
        row.minifluxEntryId,
        row.youtubeVideoId,
        row.youtubePlaylistId,
        row.playlistItemId,
        row.addedAt,
      )
      .run();
  }

  async delete(minifluxEntryId: number, youtubePlaylistId: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM queue WHERE miniflux_entry_id = ? AND youtube_playlist_id = ?')
      .bind(minifluxEntryId, youtubePlaylistId)
      .run();
  }

  async rowsForPlaylist(youtubePlaylistId: string): Promise<QueueRow[]> {
    const result = await this.db
      .prepare(
        `SELECT miniflux_entry_id, youtube_video_id, youtube_playlist_id, playlist_item_id, added_at
         FROM queue WHERE youtube_playlist_id = ?`,
      )
      .bind(youtubePlaylistId)
      .all<{
        miniflux_entry_id: number;
        youtube_video_id: string;
        youtube_playlist_id: string;
        playlist_item_id: string;
        added_at: number;
      }>();

    return (result.results ?? []).map((r) => ({
      minifluxEntryId: r.miniflux_entry_id,
      youtubeVideoId: r.youtube_video_id,
      youtubePlaylistId: r.youtube_playlist_id,
      playlistItemId: r.playlist_item_id,
      addedAt: r.added_at,
    }));
  }

  async noRowsForEntry(minifluxEntryId: number): Promise<boolean> {
    const row = await this.db
      .prepare('SELECT 1 AS x FROM queue WHERE miniflux_entry_id = ? LIMIT 1')
      .bind(minifluxEntryId)
      .first<{ x: number }>();
    return row === null;
  }

  /**
   * True iff the entry is tracked in at least one playlist OTHER than the
   * given one. Used by Pass 2 to decide — before deleting the row for
   * `excludePlaylistId` — whether removing it will leave the entry orphaned
   * across all playlists.
   */
  async hasOtherRowsForEntry(minifluxEntryId: number, excludePlaylistId: string): Promise<boolean> {
    const row = await this.db
      .prepare(
        'SELECT 1 AS x FROM queue WHERE miniflux_entry_id = ? AND youtube_playlist_id != ? LIMIT 1',
      )
      .bind(minifluxEntryId, excludePlaylistId)
      .first<{ x: number }>();
    return row !== null;
  }

  /** Entry ids tracked in this playlist and in no other. */
  async entryIdsOnlyInPlaylist(youtubePlaylistId: string): Promise<number[]> {
    const result = await this.db
      .prepare(
        `SELECT q.miniflux_entry_id FROM queue q
         WHERE q.youtube_playlist_id = ?1 AND NOT EXISTS (
           SELECT 1 FROM queue o
           WHERE o.miniflux_entry_id = q.miniflux_entry_id AND o.youtube_playlist_id != ?1)`,
      )
      .bind(youtubePlaylistId)
      .all<{ miniflux_entry_id: number }>();
    return (result.results ?? []).map((r) => r.miniflux_entry_id);
  }

  async deletePlaylist(youtubePlaylistId: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM queue WHERE youtube_playlist_id = ?')
      .bind(youtubePlaylistId)
      .run();
  }

  /** Tracked rows per playlist. */
  async rowCounts(): Promise<Map<string, number>> {
    const result = await this.db
      .prepare('SELECT youtube_playlist_id, COUNT(*) AS n FROM queue GROUP BY youtube_playlist_id')
      .all<{ youtube_playlist_id: string; n: number }>();
    return new Map((result.results ?? []).map((r) => [r.youtube_playlist_id, r.n]));
  }

  async allPlaylistIds(): Promise<string[]> {
    const result = await this.db
      .prepare('SELECT DISTINCT youtube_playlist_id FROM queue')
      .all<{ youtube_playlist_id: string }>();
    return (result.results ?? []).map((r) => r.youtube_playlist_id);
  }
}
