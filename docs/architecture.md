# FluxTube — Architecture

Deep-dive on the design. README.md has the elevator pitch; CLAUDE.md is the canonical agent-facing reference. This file is for humans who want to know _why_ something is shaped a particular way.

---

## Goals and non-goals

**Goal:** preserve a YouTube-native viewing experience (offline downloads, cross-device progress sync) while removing the manual step of copying RSS-discovered YouTube videos into a playlist. The user keeps reading in Miniflux and watching in YouTube; FluxTube glues the two together.

**Non-goals** (explicitly out of scope; will be rejected without a new requirements discussion):

- Downloading or re-hosting videos.
- Modifying / uploading videos.
- Multi-user support within a single instance (multi-instance IS supported — `var.instance_id` prefixes every Terraform-managed resource so a single Cloudflare account can host N independent FluxTube deployments).
- A general-purpose UI. The v1 dashboard PWA at `dashboard/` handles operator configuration + backups only; anything richer is out of scope.
- Custom alerting channels beyond Healthchecks.io and Grafana.
- Watch Later (`WL`) — not API-accessible since August 2016.
- Migration tooling between RSS readers.
- Handling non-YouTube video URLs.

---

## Composition

```
                    ┌───────────────────────────────────────┐
                    │  Sync Worker (workers/sync)           │
                    │  scheduled(*/30)  ──── runSync        │
                    │  fetch(POST /sync)                    │
                    │  fetch(GET  /audit)                   │
                    └──────────────┬────────────────────────┘
                                   │
                    ┌──────────────┴────────────────────────┐
                    │                                       │
                    ▼                                       ▼
   ┌─────────┐  ┌─────────────┐  ┌─────────────────────┐  ┌──────────┐  ┌──────────┐
   │ Miniflux│  │   YouTube   │  │ D1 (fluxtube-<inst>)│  │  HC.io   │  │  Grafana │
   │  REST   │  │  Data API   │  │  queue + v1 tables  │  │ (×3 chk) │  │  Loki +  │
   │         │  │   (OAuth)   │  │                     │  │          │  │  OTLP    │
   └─────────┘  └─────────────┘  └──────────┬──────────┘  └──────────┘  └──────────┘
                                            │
                    ┌───────────────────────┴──────────────┐
                    │  Dashboard Worker (workers/dashboard)│
                    │  fetch  → Hono routes /api/*         │
                    │  scheduled(15 4) → R2 backup         │
                    └──────────────┬───────────────────────┘
                                   │
                    ┌──────────────┴─────────┐
                    ▼                        ▼
       ┌─────────────────────────┐  ┌────────────────────┐
       │ Pages (dashboard PWA)   │  │  R2 backups bucket │
       │  Service Binding →      │  │ fluxtube-<inst>-   │
       │  Dashboard Worker.fetch │  │ backups            │
       └─────────────────────────┘  │ (120-day lifecycle)│
                                    └────────────────────┘
```

Every component except D1 + R2 is external; D1 + R2 are the only state FluxTube owns. Both Workers share the D1 database. Terraform-managed resource names are prefixed with `var.instance_id` — a single Cloudflare account can host N independent instances.

---

## Pass 1 / Pass 2 algorithm

Two sequential passes per run. The split is intentional — Pass 1 only adds, Pass 2 only removes — so the worst-case end state is recoverable even if one pass fails mid-way.

### Pass 1 — add new videos

For each `(category, playlist, skip_shorts?)` in the mapping:

1. Resolve category name → ID via Miniflux's `/v1/categories` (once per run). A category that is not found logs `miniflux_category_not_found` and skips the pair (`pairs_skipped`).
2. Fetch unread entries in that category, paginated 100 at a time, **oldest first** so playlist order is chronological. A failed listing logs `miniflux_list_unread_failed` and skips the pair.
3. Load the playlist's tracked entry ids from D1 into an in-memory set: one query per unique `playlist_id` per run, cached and kept current as this run inserts rows. A failed read logs `state_tracked_ids_failed` and skips the pair.
4. Fetch current YouTube playlist contents **only if some unread entry needs it**: an entry that is not tracked, is a YouTube URL, and is not a Short the pair drops. Otherwise nothing could be added or backfilled, so the listing is skipped (logged `playlist_list_skipped` at debug, counted in `playlist_lists_skipped`). A listing is cached per unique `playlist_id` per run and shared with Pass 2. A 5xx page is retried once after a short wait. If the listing still fails (5xx, 429, a 403 without a quota reason, or a transient 404), log `youtube_list_playlist_failed` with `phase: "pass1"`, count the pair in `pairs_skipped` and move on to the next pair; the next run retries it. Quota and auth failures still abort the run.
5. For each entry, parse the URL with `extractVideo(url)` → `{ videoId, isShort } | null`:
   - If parse fails → count it in the run summary's `skipped_not_youtube`, log `not_a_youtube_url` at **debug** and continue (channel pages, malformed links, etc.). The entry is not marked read (it may be a post you want to read in Miniflux), so it is counted again on every run; `GET /audit` reports the count per pair.
   - If `pair.skipShorts && isShort` → `miniflux.markRead([entry.id])`, log `skipped_short`, continue.
   - If the entry is already tracked for this playlist → log `skipped_tracked` (debug), continue. _(Checked in memory against the set from step 3, so lookups do not grow with the unwatched backlog.)_
   - If `videoId` is already in the playlist → backfill the D1 row using the real `playlistItemId` from the `playlistItems.list` response, log `tracked_existing_in_playlist`, continue. _(Handles the user adding videos manually and prior-run D1 rows that were lost.)_
   - Otherwise: `youtube.insertPlaylistItem(playlist_id, videoId)`, then `state.insert(...)`, log `added`. **Push the new item into the cached playlist list** so Pass 2 doesn't immediately think it's missing.

An insert failure is classified by `error.errors[0].reason`, never by the status alone: YouTube answers 403 for a private video, a full playlist and an exhausted quota alike. FluxTube marks an entry read only when the video can never be added. The mapping (from [Google's error reference](https://developers.google.com/youtube/v3/docs/playlistItems/insert#errors), kept as a table in `workers/sync/src/youtube.ts`):

| Reason                                                                                                                                             | Outcome                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `quotaExceeded`, `dailyLimitExceeded`, `rateLimitExceeded`, `userRateLimitExceeded`                                                                | `FatalError('quota_exhausted')`: the run aborts, the entry stays unread. The same reasons on `playlistItems.list` do the same.                                                                                                                   |
| `playlistContainsMaximumNumberOfVideos`                                                                                                            | The playlist is full. Log `playlist_full` at error, stop inserting into that playlist for the rest of the run (the pair's remaining entries and any later pair mapped to it), count `pairs_skipped` and `playlist_full`. Nothing is marked read. |
| `videoNotFound` (404), `forbidden` (403)                                                                                                           | `VideoUnavailableError`: the video is deleted, private or blocked. `miniflux.markRead([entry.id])`, log `skipped_unavailable`.                                                                                                                   |
| anything else: `playlistItemsNotAccessible`, `playlistNotFound`, `playlistOperationUnsupported`, a 400 request error, an unknown or missing reason | Entry error: log `entry_processing_failed`, count `entry_errors`, leave the entry unread. The next run retries it.                                                                                                                               |

`FatalError` (`quota_exhausted`, `invalid_grant`) escapes; the top-level handler pings the failure URL and rethrows. A fatal run still pushes `fluxtube.runs` (with the fatal outcome) and `fluxtube.quota.used` (the units spent before it failed). A cron run whose runtime config fails to load (`sync_config_load_failed`) pushes `fluxtube.runs{outcome="fatal_config"}` before it rethrows, so it counts as a failing run rather than a gap.

### Pass 2 — detect removals across all tracked playlists

On scheduled runs, only when `PASS2_EVERY_N_RUNS` says this run is due (see [YouTube API quota budget](#youtube-api-quota-budget)); otherwise the run logs `pass2_skipped`. A manual `POST /sync` always runs it. For each distinct `playlist_id` in D1:

1. Fetch the playlist's current videos (from this run's cache when Pass 1 already listed it). A 404 on a mapped playlist logs `pass2_playlist_missing`; any other non-fatal listing failure logs `youtube_list_playlist_failed` with `phase: "pass2"`. Either way the playlist is skipped (`pairs_skipped`) and its rows stay. A 404 on a playlist that is no longer mapped is a deleted playlist, handled in step 5.
2. Load all tracked rows for that playlist. A failed read logs `state_rows_for_playlist_failed` and skips the playlist.
3. If any tracked video is missing from the listing, list the playlist a second time. Only a video missing from both listings counts as removed, because YouTube can answer 200 with a short or empty list and a removal is final. If the second listing brings videos back, log `pass2_listing_incomplete`; if it fails, skip the playlist until the next Pass 2 (`phase: "pass2_confirm"`).
4. For the tracked rows whose `youtubeVideoId` is in neither listing (the user removed them), up to 100 at a time:
   - Determine for each row if it is the entry's last tracking row via `state.hasOtherRowsForEntry(entry_id, playlist_id)`.
   - The last tracking rows → one `miniflux.markRead([...entry_ids])` **first**, then `state.delete(entry_id, playlist_id)` for each. If the request fails, all of them stay for the next Pass 2.
   - The others → just `state.delete(...)`; the entry stays unread because another playlist still tracks it.
5. For each playlist that returned 404 and is in no mapping, treat every video in it as removed: mark read the entries no other playlist tracks, then delete its rows, and log `pass2_playlist_retired`. This happens only if another playlist was listed in the same run; otherwise the 404 may mean the YouTube account lost access, so it logs `pass2_playlist_missing` and the rows stay.

The mark-read-before-delete order is load-bearing. The earlier version of this code did `state.delete()` then `markRead()`; a transient Miniflux 5xx between the two left the entry unread forever with no D1 record to drive a retry. The current order means a failed mark-read leaves the D1 row in place and the next Pass 2 tries again. `MinifluxEntryNotFoundError` (404 — the entry was rotated out of the Miniflux feed) is treated as a clean miss: delete the row and continue.

---

## Why D1 (not KV, not in-memory)

The mark-read decision depends on a relational question: _"does any tracking row still exist for entry X across **any** playlist?"_ Compound primary key `(miniflux_entry_id, youtube_playlist_id)`, plus an index on each column individually, supports both halves:

- `hasOtherRowsForEntry(entry_id, exclude_playlist_id)` for the mark-read predicate.
- `entryIdsForPlaylist(playlist_id)` for Pass 1's tracked check (one query per playlist, then in memory).
- `rowsForPlaylist(playlist_id)` for Pass 2 iteration.
- `allPlaylistIds()` for Pass 2's outer loop.

KV would require maintaining hand-rolled reverse indexes per write. In-memory is impossible because Workers are stateless across invocations and we'd lose the link between runs.

D1 storage is negligible — 5 GB free tier, FluxTube uses kilobytes. Rows are never pruned in v1.

```sql
CREATE TABLE queue (
  miniflux_entry_id   INTEGER NOT NULL,
  youtube_video_id    TEXT    NOT NULL,
  youtube_playlist_id TEXT    NOT NULL,
  playlist_item_id    TEXT    NOT NULL,
  added_at            INTEGER NOT NULL,
  PRIMARY KEY (miniflux_entry_id, youtube_playlist_id)
);
CREATE INDEX idx_queue_video    ON queue(youtube_video_id);
CREATE INDEX idx_queue_playlist ON queue(youtube_playlist_id);
```

---

## Idempotency invariants

Every external write is safe to retry:

- Before `youtube.insertPlaylistItem` we check the playlist's tracked entry ids (loaded from D1 once per run) and the playlist contents. So a re-run with the same input doesn't add duplicates.
- Before `miniflux.markRead` we check that this is the entry's last D1 row. So a re-run can't mark an entry read prematurely.
- `D1` `INSERT` uses `ON CONFLICT(...) DO NOTHING` so a re-run is a no-op.

The only externally visible side-effect FluxTube can produce in error is a video the user already removed from the playlist getting re-added on the next tick. That happens only if Pass 1 sees an unread entry that has no D1 row and whose video is not in the playlist — and Pass 2 only deletes D1 rows on user-removal, so this path is narrow.

---

## v1 additions — dashboard, dual-mode config, encryption, backups

### Dual-mode runtime config

The sync Worker's `runtime_config.ts` picks between two config sources based on a single guard:

```ts
async function isD1Managed(env: Env): Promise<boolean> {
  const mode = await new ConfigRepo(env.DB).getPlain('config_mode');
  if (mode?.value === 'd1') return true;
  return (await new AdminPasskeyRepo(env.DB).count()) > 0;
}
```

`config.config_mode = 'd1'` is written at first claim (migration `0003` backfills it), so a recovery wipe of `admin_passkey` does not change how sync is configured. The passkey-row fallback covers instances claimed before the flag existed.

- **D1-managed** (the instance has been claimed): mappings + Miniflux instances + the YouTube refresh token all read from D1 (`mappings`, `miniflux_instances`, `config.youtube_refresh_token` decrypted). **One Miniflux instance** per FluxTube instance: the dashboard refuses a second (`409 multi_instance_not_supported`), as does restoring a backup that contains two, because the sync loader does not implement multi-instance sync yet (#179). Env bindings for legacy fields are **ignored**.
- **Env-managed** (never claimed): fall back to `CATEGORY_PLAYLIST_MAPPING` + `MINIFLUX_*` env bindings. Single-Miniflux only. Same shape as v0.x.

The env-managed path exists for cold-start / recovery — the first cron tick after `terraform apply` on a fresh instance is env-managed until the operator claims the passkey via the dashboard.

### Encryption at rest

Every sensitive D1 column carries a `_ct` / `_iv` / `_kv` triple:

- `_ct` — base64 AES-GCM ciphertext
- `_iv` — base64 12-byte IV, fresh per write
- `_kv` — integer key version

The `D1_KEYCHAIN` Worker secret is a JSON object shaped `{ "current": 2, "keys": { "1": "<b64 key>", "2": "<b64 key>" } }`. Encryption uses `current`; decryption accepts any listed version. Rotation, in short:

1. Add key `n+1` as `current`, keeping `n`. Push to both Workers, sync Worker first.
2. `POST /api/config/rotate-keys` (or Settings → Encryption). It decrypts every row before writing anything, so it's all-or-nothing, then re-encrypts under `n+1` in one D1 batch. A re-run returns `rotated: 0`.
3. Drop key `n` and push again.

The full runbook, including what to do if rotation reports failures, is in [encryption-keychain.md](encryption-keychain.md).

`workers/dashboard/src/crypto.ts` owns encrypt + decrypt. `workers/sync/src/crypto.ts` mirrors the decrypt half for read-side use.

### R2 backups

`workers/dashboard/src/backup.ts` runs on the dashboard Worker's `15 4 * * *` cron (offset from the sync Worker's `*/30 * * * *` to avoid CPU contention on tick boundaries) and on `POST /api/backup/now`.

- **Bucket** — `fluxtube-<instance_id>-backups`, 120-day lifecycle expiration (Terraform-managed).
- **Object key** — `fluxtube-state_YYYY-MM-DD_HH-MM-SS.json` (UTC).
- **Payload** — zod-validated on write AND read. Schema version 1 includes `miniflux_instances` (URLs only; **api tokens excluded**), `mappings`, `mapping_history`, and non-sensitive `config` rows.
- **Explicit exclusions** — `admin_passkey` (WebAuthn state corruption risk on restore), `config.youtube_refresh_token` (ephemeral; re-auth via the dashboard), `miniflux_instances.api_token_*` (re-prompt on restore, symmetric with YouTube).
- **Restore** — `POST /api/backup/restore/:filename` wipes the mappings and Miniflux instances and re-inserts them from the payload. It is not one transaction; if it stops partway, run it again from the same backup. The `queue` table is not in the backup: the next sync finds the videos already in each playlist and tracks them again, without adding them twice. The UI then walks the operator through re-supplying every Miniflux + YouTube token.
- **Metrics** — `fluxtube_backup_runs_total{outcome}`, `fluxtube_backup_last_success_seconds`, `fluxtube_backup_size_bytes` ship via the same OTLP path as the sync Worker's metrics.

### Dashboard Worker route surface

The dashboard Worker uses Hono. Full route map in `workers/dashboard/src/routes/`.

Auth model:

- **Passkey session** (signed cookie, 24h) is required on every data route. A session is only valid while its credential still exists in `admin_passkey`, so a recovery wipe ends every outstanding session.
- **Operator Bearer** (`MANUAL_TRIGGER_TOKEN`) is accepted only on `/api/sync/trigger`, `/api/backup/now`, `/api/backups`, `/api/config/rotate-keys` and `/api/me` — not on restores, credential edits or mappings.
- **Claiming** (`register/begin`) requires the operator Bearer on a fresh instance, or the 15-minute claim-ticket cookie a successful `/api/auth/recovery` sets in that browser. An empty `admin_passkey` table alone is not permission to claim.
- **User verification** is required on both passkey ceremonies (`userVerification: 'required'`, verified server-side), so a passkey is never accepted on possession alone.
- **Single-use challenges**: each ceremony's challenge travels in a signed five-minute cookie. When a `/finish` response verifies, its challenge is recorded in `webauthn_challenge_used` (migration `0004`), and a challenge already recorded is refused with `challenge_already_used`. Only verified responses write a row, and rows are pruned once their cookie has expired. The signature counter can't do this job alone, because synced passkeys always report 0.
- **Origin check**: POST/PUT/DELETE carrying an `Origin` other than `https://<RP_ID>` get 403.
- Changing a Miniflux instance's URL requires re-entering its token, and instance URLs must be `https://`. A stored token is only ever sent to the URL it was entered for.

- **Auth**: `/api/auth/passkey/{register,authenticate}/{begin,finish}`, `/api/auth/recovery` (single-use hashed recovery code wipes `admin_passkey`), `/api/auth/logout`, `/api/me`
- **YouTube OAuth**: `/api/auth/youtube` (302 to Google), `/api/auth/youtube/callback` (exchange + persist encrypted refresh_token, 302 to `/dashboard/oauth?state=connected|denied&reason=<code>`)
- **Config**: `/api/miniflux/instances` (CRUD), `/api/miniflux/categories?instance_id=N` (live via decrypted token), `/api/youtube/playlists` (live), `/api/mappings` (grouped view + full-replace save: the payload is every mapping, so an instance with no rows sent is cleared; duplicates and malformed playlist ids are a 400; the history snapshot and every write commit in one D1 batch), `/api/mappings/history` (last N snapshots + restore), `/api/config/rotate-keys` (re-encrypt under the current key; also accepts the operator Bearer)
- **Settings**: `GET /api/config` (plain settings and the backup timestamps), `PUT /api/config/:key` (writable plain keys only)
- **Ops**: `/api/sync/trigger` (invokes sync Worker via Service Binding), `POST /api/backup/now`, `GET /api/backups` (list), `GET /api/backup/:filename` (download), `POST /api/backup/restore/:filename`, `GET /api/health` (public: service and version)

### Cross-instance dedup (not implemented)

Sync supports one Miniflux instance per FluxTube instance; with two `miniflux_instances` rows the D1-managed loader refuses to run (#179). The planned design treats YouTube as the source of truth for "already added":

- Pass 1's `playlistItems.insert` catching a 409 → "already added"; mark the Miniflux entry read on **every** Miniflux instance that included it.
- Pass 2 walking a playlist's contents → for any tracked video not in the playlist, mark-read the entry on every instance that has it.

The mapping table's compound uniqueness (`miniflux_instance_id, miniflux_category, youtube_playlist_id`) makes "which instances included this?" a straight join.

---

## YouTube API quota budget

10,000 units per day default. Per operation:

| Operation              | Cost           | Frequency                                                                                                                                                                                     |
| ---------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `playlistItems.list`   | 1 per 50 items | Pass 1: once per unique playlist per run, only if an unread entry is untracked. Pass 2: once per tracked playlist, on runs that include Pass 2, and once more when a tracked video is missing |
| `playlistItems.insert` | 50             | Once per new video                                                                                                                                                                            |
| `playlists.list`       | 1 per 50 items | Dashboard Worker only: each time the mapping editor loads your playlists                                                                                                                      |

Pass 1 and Pass 2 share one listing per playlist per run, a 5xx page that is retried costs a second unit, and Pass 2 lists a playlist once more when you have removed something from it. A worked example on the default `*/30` schedule (48 runs a day, 12 of them with Pass 2) with 3 mapped playlists of 120 unwatched videos each (3 pages, so 3 units per listing) and 10 new videos a day:

| Spend                                                                                    | Units / day |
| ---------------------------------------------------------------------------------------- | ----------- |
| Inserts: 10 × 50                                                                         | 500         |
| Pass 2 listings: 12 runs × 3 playlists × 3 pages                                         | 108         |
| Pass 1 listings: only on runs with a new entry, at most 10 × 3 pages (fewer when shared) | ≤ 30        |
| **Total**                                                                                | **≤ 638**   |

Listing every mapped playlist on every run, as releases before the lazy listing and the Pass 2 cadence did, costs 48 × 3 × 3 = 432 units a day for listings alone, against at most 138 here. Inserts dominate on a busy day: 160 new videos alone is 8,000. The Worker aborts the current run with `FatalError('quota_exhausted')` if that run alone crosses 8,000 units. The counter is per run: it cannot see what earlier runs or the dashboard Worker spent, so the daily limit itself is detected from YouTube's answer. A `quotaExceeded` / `dailyLimitExceeded` / rate-limit reason on any call ends the run with the same `quota_exhausted` outcome, without marking anything read.

Listing is the cost that grows on its own: unwatched videos stay in the playlist, so each listing of a playlist costs one more unit for every 50 videos you have not watched, on every run. Two things keep that in check:

- **Pass 1 skips listings that cannot change anything.** A pair's playlist is listed only when at least one unread entry (a YouTube URL the pair would not drop as a Short) has no D1 row. When every unread entry is already tracked, nothing could be added or backfilled, so the list call is skipped and counted in `playlist_lists_skipped`.
- **Pass 2 runs on every Nth scheduled run.** `PASS2_EVERY_N_RUNS` (default `4`; `1` = every run) is decided from the cron's scheduled time, with no state: the schedule is cut into slots of the cron's interval counted from the Unix epoch, and Pass 2 runs in slots whose index is a multiple of N. With the default N = 4 on `*/30`, that is the runs at 00:00, 02:00, 04:00 … UTC, and a removal is noticed within 2 hours. An unset, empty or invalid binding also means 4. The interval is read from a `*/M * * * *` expression (M dividing 60); any other schedule logs `pass2_every_n_unsupported_cron` and runs Pass 2 every run. A manual `POST /sync` always runs Pass 2.

Two things we explicitly _don't_ do:

- Never call `search.list` (100 units, not needed).
- Never call `playlistItems.delete` — the user removes videos from the playlist; that's the signal we listen for.

---

## External request budget

Cloudflare limits the external requests one Worker invocation may make: 50 on Workers Free, 10,000 by default on Workers Paid ([limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests)). D1 calls have a separate, higher limit. Past the limit every `fetch` fails. The log, metric and success pushes go last, so a run that used everything up on inserts would leave no trace.

`EXTERNAL_REQUEST_LIMIT` (Terraform `external_request_limit`, default `50`) tells the Worker its limit. Both API clients count each request in one `RequestBudget` (`workers/sync/src/budget.ts`):

- **Five requests are kept back for reporting.** A failed run needs four: the log push, the metric push and two heartbeat pings. The fifth covers a redirect, which counts as a request of its own.
- **Pass 1 leaves room for Pass 2** when the run includes it: two listings of each tracked playlist and one mark-read request, up to half the limit. It also keeps one request for each later mapping.
- **What does not fit waits.** New videos and Shorts past that point stay unread, are counted in `deferred`, and are added by the next runs. With one small mapping, a run adds about 40 videos.
- **Pass 2 takes the smallest playlists first** and marks removals read up to 100 per request. A playlist whose listings do not fit is left alone and logs `request_budget_deferred`.

A playlist can be too large for the limit: listing costs one request per 50 videos, and confirming a removal lists it twice, so on Workers Free removals stop being noticed at roughly 1,000 videos. If a run defers a playlist without having added anything, waiting will not help, so it is also counted in `pairs_skipped`, which the **Runs skipping pairs** alert watches. Remove watched videos, or raise the limit if the Workers plan allows more.

---

## Failure modes and recovery

| Failure                                             | Symptom                                                                                                                                                                                          | Recovery                                                                                                                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| YouTube refresh token revoked                       | `invalid_grant` in logs → `HEARTBEAT_URL_AUTH/fail` fires within one tick                                                                                                                        | Sign into `/dashboard/settings` → **Reconnect YouTube** (walks OAuth, writes fresh token to D1 encrypted). Post-verification the token no longer expires on a fixed cycle.   |
| YouTube quota exhausted or rate-limited             | A 403/429 with a quota or rate-limit reason, or the run passing 8,000 units → `quota_exhausted` → `HEARTBEAT_URL_QUOTA/fail`; no entry is marked read                                            | Wait until midnight Pacific; quota resets daily                                                                                                                              |
| YouTube `playlistItems.list` fails for one playlist | `youtube_list_playlist_failed` log line (with `phase` and `status`); that pair is skipped (`pairs_skipped`), the rest of the run continues                                                       | Next cron tick retries. If it repeats for a mapped playlist, check the playlist still exists and the connected account can read it                                           |
| A mapped playlist returns 404 in Pass 2             | `pass2_playlist_missing` log line at warn; the playlist is skipped (`pairs_skipped`), its D1 rows stay                                                                                           | If you deleted the playlist, remove its mapping; the next Pass 2 marks its entries read and drops its rows                                                                   |
| Runtime config fails to load                        | `sync_config_load_failed` log line; `fluxtube_runs{outcome="fatal_config"}`; `HEARTBEAT_URL/fail`                                                                                                | Fix what the message names: no Miniflux instance in D1-managed mode, a second instance (#179), a missing or wrong `D1_KEYCHAIN`, or missing env bindings in env-managed mode |
| Miniflux transient 5xx mid-run                      | One or more `entry_processing_failed` / `removal_processing_failed` log lines; run continues                                                                                                     | Next cron tick picks up where this one left off                                                                                                                              |
| Video unavailable on YouTube (private / deleted)    | `skipped_unavailable` log line; entry marked read                                                                                                                                                | Nothing to do — terminal state                                                                                                                                               |
| More new videos than one run can add                | `entries_deferred` log line, `deferred` in the summary; the entries stay unread                                                                                                                  | Nothing to do: the next runs add them                                                                                                                                        |
| Playlist too large for the request limit            | `request_budget_deferred` log line at warn; the playlist is skipped (`pairs_skipped`), its D1 rows stay                                                                                          | Remove watched videos, or raise `EXTERNAL_REQUEST_LIMIT` on a Workers plan that allows more                                                                                  |
| Playlist full (YouTube's item limit)                | `playlist_full` log line at error; the pair is skipped (`pairs_skipped`, `playlist_full`), entries stay unread                                                                                   | Remove watched videos from the playlist; the next run adds the waiting entries                                                                                               |
| Miniflux entry deleted while still in D1            | `entry_gone_from_miniflux` log line; D1 row cleaned up                                                                                                                                           | Nothing to do — terminal state                                                                                                                                               |
| D1 transient error                                  | A failed tracked-ids or rows read skips that pair or playlist (`state_tracked_ids_failed`, `state_rows_for_playlist_failed`); a failed row write is an entry or removal error. The run continues | Idempotent, next tick reconciles                                                                                                                                             |
| Worker cron didn't fire, or the run was killed      | Healthchecks.io main check goes red after 35 min; the **Missed runs** Grafana rule fires when an instance reports fewer than 10 scheduled runs in 6 h                                            | Check Cloudflare dashboard → Cron Triggers, and Workers analytics for `exceededCpu`                                                                                          |

The **`/audit`** endpoint is the operator's tool for reconciling drift after these failures. It returns a per-pair JSON dump showing, separately:

- Miniflux entries unread but not in D1 and not in the playlist (Pass 1 hasn't added them yet).
- Miniflux entries unread but already in the playlist with no D1 row (backfill candidate).
- D1 rows whose video isn't in the playlist (pending Pass 2 cleanup).
- Entries with unparseable URLs.
- D1 playlist IDs that aren't in the current mapping (orphans from config rotation).

---

## Logging and observability

Every significant event emits one JSON line to stdout, structured:

```json
{
  "ts": "2026-06-02T07:30:00.000Z",
  "level": "info",
  "event": "added",
  "version": "1.2.4",
  "entry_id": 12345,
  "video_id": "abc...",
  "playlist_id": "PL..."
}
```

When `GRAFANA_LOKI_URL` / `_USER` / `_TOKEN` are set, every line is also fanned out to Grafana Cloud Loki via the `LokiSink` (see `workers/sync/src/logsink.ts`):

- Buffered in memory during the run.
- Flushed via `ctx.waitUntil(fetch(...))` at end-of-run (success **or** fatal). A background `POST /sync` returns 202 before its run has finished, so it flushes again when that run settles; the metric sink follows the same rule.
- One stream per invocation, labels `{app: "fluxtube", service: "sync", env: "production", instance_id, version, run_id: "<uuid>"}`.
- Fire-and-forget; a Loki outage logs `loki_push_failed` at warn and never affects the sync.

The dashboard Worker uses a copy of the same logger and sink (`workers/dashboard/src/logger.ts`, `logsink.ts`, wired per request in `request_log.ts`) with `service: "dashboard"` and no `run_id`. It logs an audit trail of admin actions: passkey and recovery outcomes, backup runs and restores, Miniflux instance, mapping and config edits, and the YouTube OAuth outcome. See `docs/observability.md` → _Dashboard Worker events_.

Both Workers push OTLP gauge metrics when `GRAFANA_OTLP_*` is set: the sync Worker one set per run, the dashboard Worker its backup outcome, and both a `fluxtube_build_info` gauge naming the release they run. Each Worker's series keep a stable identity across runs (`service.instance.id` is the Worker's name), and the sync Worker's carry `trigger` (`scheduled` or `manual`).

See `docs/observability.md` for query examples.

---

## Cron + manual trigger split

The `scheduled` handler is the production driver: every 30 minutes, Cloudflare Cron Triggers fires it. The `fetch` handler exists for operator actions (`POST /sync`, `GET /audit`), with Bearer auth; the dashboard Worker's `POST /api/sync/trigger` reaches it over the Service Binding. The dashboard's **Sync now** button calls it with `?wait=1`, so the run finishes inside the request and the page shows its summary. Without `wait`, the run continues after the 202 in `waitUntil`, which Cloudflare cuts off 30 seconds after the response.

The operator endpoints are on the Worker's `workers.dev` address. Setting `sync_subdomain` and `cloudflare_zone_id` also puts them on `<sync_subdomain>.<zone>`, a URL that stays the same if the Worker is recreated or renamed. The bearer check is in the Worker, so it applies on both. `workers.dev` stays on either way: its setting is written in both Terraform and `wrangler.toml`, and every `wrangler deploy` applies the file's value, so turning it off for one deployment would also need the deploy to rewrite that file.

Critical separation: the **`fetch` handler does not ping Healthchecks**. The dead-man's switch is exclusively the cron's signal. Pinging it from a manual call would mask a stuck schedule.

---

## Why Cloudflare (not AWS Lambda or self-hosted)

The decision was three things:

1. **Fewer primitives.** Workers + D1 + Cron + R2 (for TF state) is four resources, all in one console. The equivalent on AWS is Lambda + EventBridge + DynamoDB + S3 + IAM glue.
2. **The data model fits D1 better than DynamoDB.** "Does any row exist for entry X across all playlists?" is a one-line SQL query in D1 and requires a GSI in DynamoDB.
3. **No cold start on cron.** V8 isolates start in microseconds. Every cron tick is fast.

Everything here has to run on free tiers. Most of a run is spent waiting on `fetch()`, which does not count as CPU time, but parsing the responses does, and Workers Free allows 10 ms of CPU per invocation. A sync run can go over that. Cloudflare tolerates some overrun, but does not promise to, so CPU time is worth reducing: fetch less, parse less, and do less per run.

---

## What lives where

| Source of truth                                              | Owns                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This repo (public)                                           | Worker source, Terraform code, dashboards + alerts JSON, release-please config                                                                                                                                                                       |
| The deployment (outside this repo)                           | The values Terraform consumes (CF account ID, R2 bucket, etc.), the secrets the Worker reads, and whatever runs the deploy steps below                                                                                                               |
| Terraform HCL (here, applied at deploy time)                 | All Cloudflare resources: D1, R2, Pages, the Workers themselves (name, logging and workers.dev settings), the sync Worker's optional custom domain, **cron triggers (sole owner)**                                                                   |
| Wrangler (`wrangler deploy --keep-vars`, run at deploy time) | Everything uploaded with the code: the bundle, compatibility settings, D1/R2/service bindings and plain-text vars (`--var`). Secrets are set with `wrangler secret put`                                                                              |
| Dashboard `POST /api/auth/youtube` flow (v1)                 | Runs the YouTube OAuth handshake in-browser after the operator signs into the dashboard PWA. The dashboard Worker exchanges the code with Google, encrypts the refresh token under the D1 keychain, and writes it to `config.youtube_refresh_token`. |

Nothing sensitive is ever committed to this repository or persisted on disk after a script run completes.

## Deploying a release

Deployment happens outside this repository. On a release, `release-please.yml` sends a `repository_dispatch` of type `deploy-release` with `{ version, sha, actor, ref }` to the repository named in the `DEPLOY_TARGET_REPO` environment secret. `notify-deploy.yml` re-sends the same payload for an existing tag; in both, `sha` is the tag's own commit, never the HEAD of the branch the workflow ran on. Whatever receives it, or an operator deploying by hand, needs to do the following, in this order:

1. Validate the payload: the ref must be a release tag (`vX.Y.Z`) that exists on this repo, the version must match it, and the checked-out commit must equal the payload's `sha`. Rejecting anything else (a branch, a `refs/pull/*` ref) before checkout is what limits a leaked dispatch token to redeploying an existing release.
2. Check out this repo at the released tag for Terraform code, Worker source, the PWA and `docs/grafana/`.
3. Run `terraform init` + `terraform apply` against this repo's HCL.
4. Read resource names and IDs back from `terraform output` (`sync_worker_name`, `dashboard_worker_name`, `d1_database_name`/`_id`, `backup_bucket_name`, `pages_project_name`) and write them into both `wrangler.toml`s, including `sync_worker_name` as the `service` of the dashboard's `SYNC` binding ("Sync now" returns 503 without it). `wrangler deploy` re-uploads bindings from the file, so the placeholders must never reach it.
5. Apply D1 migrations (`wrangler d1 migrations apply --remote`) **before** any code that depends on them.
6. Deploy both Workers: `wrangler deploy --name <output> --keep-vars --var NAME:value … --define VERSION:'"X.Y.Z"'`. `--name` is mandatory — the committed names are placeholders. Pass every plain-text var the README lists that you use: nothing else sets them.
7. Build `dashboard/` and deploy it with `wrangler pages deploy` (which also bundles the `/api/*` Pages Function).
8. Smoke-test the dashboard: `GET /api/health` must report the version just deployed.
9. Optionally run `pnpm sync-grafana` against the checked-out dashboards + alerts, and push an OTLP `fluxtube.deploys` metric (see `docs/observability.md` → _Deployment correlation_ for its attributes).

Cron schedules are **not** set by `wrangler deploy` — neither `wrangler.toml` declares `[triggers]`, so Terraform's `cloudflare_workers_cron_trigger` resources (and their `cron_enabled` kill switches) are the only owner.

The compromise model: this repo's CI holds **one credential**, `DEPLOY_DISPATCH_TOKEN`, which should be scoped to firing dispatches at the target repository only. With step 1 in place, leaking it lets an attacker re-deploy an already-released tag; it does not grant the ability to deploy arbitrary code. `DEPLOY_TARGET_REPO` is also an environment secret. It grants nothing; it is a secret only so that no workflow or log spells the destination out.
