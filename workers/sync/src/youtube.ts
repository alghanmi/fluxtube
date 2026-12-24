import { RequestBudget } from './budget';
import { FatalError, PlaylistFullError, PlaylistListError, VideoUnavailableError } from './types';
import type { PlaylistItemRef } from './types';

const FETCH_TIMEOUT_MS = 10_000;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const PLAYLIST_ITEMS_URL = 'https://www.googleapis.com/youtube/v3/playlistItems';

const COST_LIST = 1;
const COST_INSERT = 50;

/** Wait before the single retry of a `playlistItems.list` page that got a 5xx. */
export const LIST_RETRY_BACKOFF_MS = 500;

/** Abort the run if a single invocation has spent more than this much. */
export const QUOTA_ABORT_THRESHOLD = 8000;

/**
 * `error.errors[0].reason` values YouTube uses when the request was refused
 * because of quota or rate limiting rather than anything about the playlist
 * or video. These arrive as 403 (and occasionally 429), the same status a
 * genuinely forbidden video gets, so the status alone cannot tell them apart.
 */
const QUOTA_REASONS: ReadonlySet<string> = new Set([
  'quotaExceeded',
  'dailyLimitExceeded',
  'rateLimitExceeded',
  'userRateLimitExceeded',
]);

/**
 * How a non-2xx `playlistItems.insert` is classified, by
 * `error.errors[0].reason`. Reference:
 * https://developers.google.com/youtube/v3/docs/playlistItems/insert#errors
 *
 * | Reason                                | Status  | Thrown                      | Entry read? |
 * | ------------------------------------- | ------- | --------------------------- | ----------- |
 * | quotaExceeded, dailyLimitExceeded,    | 403/429 | FatalError(quota_exhausted) | no, aborts  |
 * | rateLimitExceeded,                    |         |                             |             |
 * | userRateLimitExceeded                 |         |                             |             |
 * | playlistContainsMaximumNumberOfVideos | 403     | PlaylistFullError           | no, pair    |
 * |                                       |         |                             | skipped     |
 * | videoNotFound                         | 404     | VideoUnavailableError       | yes         |
 * | forbidden (private / blocked video)   | 403     | VideoUnavailableError       | yes         |
 * | playlistItemsNotAccessible,           | 403     | Error (entry error)         | no, retried |
 * | insufficientPermissions               |         |                             |             |
 * | playlistNotFound                      | 404     | Error (entry error)         | no, retried |
 * | playlistOperationUnsupported,         | 400     | Error (entry error)         | no, retried |
 * | videoAlreadyInAnotherSeriesPlaylist,  |         |                             |             |
 * | other invalidValue / required errors  |         |                             |             |
 * | any other, missing or unparseable     | any     | Error (entry error)         | no, retried |
 *
 * Only a reason that is about the video itself becomes
 * `VideoUnavailableError`, because that is the one outcome that marks the
 * Miniflux entry read. Anything about the playlist, the credentials or an
 * unknown cause leaves the entry unread so a later run retries it.
 */
const VIDEO_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set(['videoNotFound', 'forbidden']);

/** The playlist holds YouTube's maximum number of items; no insert can succeed. */
const PLAYLIST_FULL_REASON = 'playlistContainsMaximumNumberOfVideos';

export interface YouTubeCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export class YouTubeClient {
  private accessToken: string | null = null;
  private quotaSpent = 0;

  constructor(
    private readonly creds: YouTubeCredentials,
    private readonly budget: RequestBudget = new RequestBudget(),
  ) {
    if (!creds.clientId) throw new Error('YOUTUBE_CLIENT_ID is required');
    if (!creds.clientSecret) throw new Error('YOUTUBE_CLIENT_SECRET is required');
    if (!creds.refreshToken) throw new Error('YOUTUBE_REFRESH_TOKEN is required');
  }

  /** Total quota units consumed so far in this run. */
  get quotaUsed(): number {
    return this.quotaSpent;
  }

  /**
   * Mint a fresh access token from the refresh token. Workers are stateless
   * so this runs once per invocation; the access token mint itself does not
   * count against the 10k quota.
   *
   * `invalid_grant` is fatal — the refresh token has been revoked. Operator
   * must reconnect YouTube via the dashboard's /dashboard/settings page
   * (which walks the OAuth flow and writes a fresh token to D1). Caller
   * should ping Healthchecks fail.
   */
  private async ensureAccessToken(): Promise<string> {
    if (this.accessToken !== null) return this.accessToken;

    const body = new URLSearchParams({
      client_id: this.creds.clientId,
      client_secret: this.creds.clientSecret,
      refresh_token: this.creds.refreshToken,
      grant_type: 'refresh_token',
    });

    this.budget.spend();
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new FatalError(
        'oauth_token_unparseable',
        `OAuth token endpoint returned non-JSON: ${res.status} ${text.slice(0, 200)}`,
      );
    }

    if (!res.ok) {
      const errCode =
        parsed !== null && typeof parsed === 'object' && 'error' in parsed
          ? String((parsed as { error: unknown }).error)
          : 'unknown';
      if (errCode === 'invalid_grant') {
        throw new FatalError(
          'invalid_grant',
          'YouTube refresh token has been revoked or is expired. Reconnect YouTube at /dashboard/settings.',
        );
      }
      throw new FatalError(
        'oauth_refresh_failed',
        `OAuth refresh failed: ${res.status} ${errCode}`,
      );
    }

    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      typeof (parsed as { access_token?: unknown }).access_token !== 'string'
    ) {
      throw new FatalError('oauth_token_invalid', 'OAuth token response missing access_token');
    }

    this.accessToken = (parsed as { access_token: string }).access_token;
    return this.accessToken;
  }

  private chargeQuota(units: number): void {
    this.quotaSpent += units;
    if (this.quotaSpent > QUOTA_ABORT_THRESHOLD) {
      throw new FatalError(
        'quota_exhausted',
        `YouTube quota usage ${this.quotaSpent} exceeded threshold ${QUOTA_ABORT_THRESHOLD}`,
      );
    }
  }

  private async authedFetch(url: string, init: RequestInit): Promise<Response> {
    const token = await this.ensureAccessToken();
    this.budget.spend();
    return fetch(url, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  }

  /**
   * List every video ID currently in a playlist. Pages through the API
   * (50 per page) until exhausted. Costs 1 unit per page, plus 1 for each
   * page retried after a 5xx.
   */
  async listPlaylistItems(playlistId: string): Promise<PlaylistItemRef[]> {
    const out: PlaylistItemRef[] = [];
    let pageToken: string | undefined;

    for (;;) {
      const params = new URLSearchParams({
        part: 'contentDetails',
        playlistId,
        maxResults: '50',
      });
      if (pageToken !== undefined) params.set('pageToken', pageToken);

      const url = `${PLAYLIST_ITEMS_URL}?${params.toString()}`;
      this.chargeQuota(COST_LIST);
      let res = await this.authedFetch(url, { method: 'GET' });
      if (res.status >= 500) {
        // YouTube's 5xx (`backendError`) is usually gone on the next
        // request. One retry per page, after a short wait; the retry is a
        // real request and costs a unit like any other.
        await res.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, LIST_RETRY_BACKOFF_MS));
        this.chargeQuota(COST_LIST);
        res = await this.authedFetch(url, { method: 'GET' });
      }

      if (!res.ok) {
        const failure = await readApiError(res);
        if (failure.reason !== undefined && QUOTA_REASONS.has(failure.reason)) {
          throw new FatalError(
            'quota_exhausted',
            `playlistItems.list refused for ${playlistId}: ${res.status} ${failure.reason}`,
          );
        }
        // 404 on a playlist we own should not happen unless the playlist was
        // deleted. Callers decide whether that is fatal for the run.
        throw new PlaylistListError(
          playlistId,
          res.status,
          `playlistItems.list failed for ${playlistId}: ${res.status} ${failure.text}`,
        );
      }

      const body: unknown = await res.json();
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('playlistItems.list returned non-object');
      }
      const items = (body as { items?: unknown }).items;
      if (!Array.isArray(items)) {
        throw new Error('playlistItems.list response missing `items` array');
      }

      for (const [i, raw] of items.entries()) {
        if (raw === null || typeof raw !== 'object') {
          throw new Error(`playlistItems[${i}] is not an object`);
        }
        const obj = raw as Record<string, unknown>;
        const itemId = obj['id'];
        const cd = obj['contentDetails'];
        if (typeof itemId !== 'string' || cd === null || typeof cd !== 'object') {
          throw new Error(`playlistItems[${i}] missing id or contentDetails`);
        }
        const videoId = (cd as { videoId?: unknown }).videoId;
        if (typeof videoId !== 'string') {
          throw new Error(`playlistItems[${i}].contentDetails.videoId missing`);
        }
        out.push({ playlistItemId: itemId, videoId });
      }

      const next = (body as { nextPageToken?: unknown }).nextPageToken;
      if (typeof next !== 'string' || next === '') break;
      pageToken = next;
    }

    return out;
  }

  /**
   * Add a video to a playlist. Costs 50 quota units.
   *
   * Failures are classified by `error.errors[0].reason` (table above
   * `VIDEO_UNAVAILABLE_REASONS`): quota reasons throw
   * `FatalError('quota_exhausted')`, a full playlist throws
   * `PlaylistFullError`, a reason about the video itself (`videoNotFound`,
   * `forbidden`) throws `VideoUnavailableError` and the caller marks the
   * entry read. Everything else, including a missing or unparseable reason,
   * throws a plain `Error`: the entry stays unread and is retried next run.
   */
  async insertPlaylistItem(playlistId: string, videoId: string): Promise<PlaylistItemRef> {
    this.chargeQuota(COST_INSERT);

    const params = new URLSearchParams({ part: 'snippet' });
    const res = await this.authedFetch(`${PLAYLIST_ITEMS_URL}?${params.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        snippet: {
          playlistId,
          resourceId: { kind: 'youtube#video', videoId },
        },
      }),
    });

    if (!res.ok) {
      const failure = await readApiError(res);
      if (failure.reason !== undefined && QUOTA_REASONS.has(failure.reason)) {
        throw new FatalError(
          'quota_exhausted',
          `playlistItems.insert refused for video ${videoId}: ${res.status} ${failure.reason}`,
        );
      }
      if (failure.reason === PLAYLIST_FULL_REASON) {
        throw new PlaylistFullError(
          playlistId,
          `playlistItems.insert refused for video ${videoId}: playlist ${playlistId} is full (${res.status} ${failure.reason})`,
        );
      }
      if (
        (res.status === 404 || res.status === 403) &&
        failure.reason !== undefined &&
        VIDEO_UNAVAILABLE_REASONS.has(failure.reason)
      ) {
        throw new VideoUnavailableError(
          videoId,
          `playlistItems.insert returned ${res.status} ${failure.reason} for video ${videoId}`,
        );
      }
      throw new Error(
        `playlistItems.insert failed for video ${videoId}: ${res.status}${failure.reason !== undefined ? ` ${failure.reason}` : ''} ${failure.text}`,
      );
    }

    const body: unknown = await res.json();
    if (
      body === null ||
      typeof body !== 'object' ||
      typeof (body as { id?: unknown }).id !== 'string'
    ) {
      throw new Error('playlistItems.insert response missing id');
    }
    return { playlistItemId: (body as { id: string }).id, videoId };
  }
}

/**
 * Read a non-2xx YouTube Data API response once: the body text (truncated)
 * for error messages, plus `error.errors[0].reason` when the body is the
 * standard Google API error JSON. The whole body is parsed before
 * truncating, because a Google error body can run past the 500-character
 * message limit.
 */
async function readApiError(res: Response): Promise<{ text: string; reason?: string }> {
  let raw: string;
  try {
    raw = await res.text();
  } catch {
    return { text: '<no body>' };
  }
  const text = raw.slice(0, 500);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { text };
  }
  if (parsed === null || typeof parsed !== 'object') return { text };
  const error = (parsed as { error?: unknown }).error;
  if (error === null || typeof error !== 'object') return { text };
  const errors = (error as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return { text };
  const first: unknown = errors[0];
  if (first === null || typeof first !== 'object') return { text };
  const reason = (first as { reason?: unknown }).reason;
  return typeof reason === 'string' ? { text, reason } : { text };
}
