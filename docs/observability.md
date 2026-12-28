# FluxTube — Observability

Four surfaces, in order of how much fidelity they give you:

1. **Healthchecks.io** — primary dead-man's switch + typed per-reason failure alerts.
2. **Grafana Cloud Loki** — every log line, queryable for ~14 days.
3. **Grafana Cloud Mimir (via OTLP/HTTP)** — gauge metrics per run (run counters plus backlog sizes), queryable with PromQL; dashboards live here.
4. **`wrangler tail fluxtube-<instance_id>-sync`** (or `-dashboard`) — live stdout for the current invocation.

Plus the `GET /audit` endpoint, which is a snapshot of state rather than a stream of events.

---

## Healthchecks.io

Three checks, all optional but recommended:

| Check                      | URL var               | Fires on                                                                                                                                                                                                                                                          |
| -------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FluxTube` (main)          | `HEARTBEAT_URL`       | Each scheduled run: `/start` when it begins, then the bare URL on success or `/fail` on a fatal error, including a run that cannot load its config. Configure with a period of 30 minutes and a 5-minute grace. If 35 minutes pass with no ping → dead-man alert. |
| `FluxTube — YouTube Auth`  | `HEARTBEAT_URL_AUTH`  | `invalid_grant` `FatalError` only: the refresh token was revoked or is otherwise no longer accepted. Configure as "Simple" with no expected period (manual pings only).                                                                                           |
| `FluxTube — YouTube Quota` | `HEARTBEAT_URL_QUOTA` | `quota_exhausted` `FatalError` only. Same configuration as the Auth check.                                                                                                                                                                                        |

Set all three as **Worker secrets** on the sync Worker (`wrangler secret put HEARTBEAT_URL --name <sync worker>`, and so on). A ping URL is a capability: whoever holds it can ping the check, keeping a dead cron looking healthy or raising false alarms. Don't also pass one with `--var`: a secret and a var cannot share a name. Each check is a no-op when its URL is absent.

### Why three checks instead of one?

The main check is a 35-minute-delayed signal, which is fine for "the cron stopped firing" but slow for "the YouTube token was revoked." Splitting the auth and quota cases lets you route them through faster channels (mobile push, on-call rotation) while keeping the main check on email.

The main `HEARTBEAT_URL/fail` ping fires alongside the typed one, so dashboards that watch the primary check stay correlated.

---

## Grafana Cloud Loki

Optional, on both Workers. Enable by setting all three of, on each Worker that should ship:

| Var                  | Routing                   | Description                                |
| -------------------- | ------------------------- | ------------------------------------------ |
| `GRAFANA_LOKI_URL`   | Worker plain_text binding | E.g. `https://logs-prod-<n>.grafana.net`   |
| `GRAFANA_LOKI_USER`  | Worker plain_text binding | The 6-digit user ID from My Account → Loki |
| `GRAFANA_LOKI_TOKEN` | Worker secret             | API key with `logs:write` scope            |

Missing any of the three → the sink is not constructed and the Worker stays on stdout-only logging.

The sync Worker ships one stream per run. The dashboard Worker ships one stream per request (and one per nightly backup run), flushed with `ctx.waitUntil` after the response, so Loki never delays a page.

### Setup

1. Grafana Cloud → My Account → Loki → copy the URL and User ID.
2. Generate an API token: Account → Access Policies → Add token. Scope: `logs:write`. Save the value.
3. Pass the URL + USER with `wrangler deploy --var` (`GRAFANA_LOKI_URL`, `GRAFANA_LOKI_USER`), and the TOKEN as a Worker secret via `wrangler secret put GRAFANA_LOKI_TOKEN`. How you set them is up to your deployment.
4. Wait for the next cron tick. Open Grafana → Explore → datasource = your Loki → run `{app="fluxtube"}`.

### Labels

| Label         | Value                  | Used for                                                                                                                                    |
| ------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `app`         | `fluxtube`             | Filtering across all FluxTube logs                                                                                                          |
| `service`     | `sync` or `dashboard`  | Which Worker wrote the line                                                                                                                 |
| `env`         | `production`           | Future-proofing for a dev environment                                                                                                       |
| `instance_id` | `var.instance_id`      | Filtering by FluxTube instance                                                                                                              |
| `version`     | the Worker's `VERSION` | Which release wrote the line                                                                                                                |
| `run_id`      | a per-invocation UUID  | Sync only: grouping all lines from one run. The dashboard has no per-request label (one or two lines per request do not need a stream each) |

Before the `service` label existed only the sync Worker shipped logs, so `{app="fluxtube"}` without `service` still matches that older data.

### Dashboard Worker events

An audit trail of admin actions. Lines carry a fixed `reason` code on failure, never a credential, a WebAuthn challenge, a token, a recovery code, ciphertext, the Miniflux URL or an upstream library message (WebAuthn errors quote the challenge).

| Event                                               | Level        | Fields                                                                                                                         |
| --------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `auth.passkey.register.ok`                          | warn         | `credential_backed_up`                                                                                                         |
| `auth.passkey.register.fail`                        | warn         | `reason` (`claim_not_authorized`, `instance_already_claimed`, `registration_verification_failed`, `challenge_already_used`, …) |
| `auth.passkey.authenticate.ok`                      | info         | —                                                                                                                              |
| `auth.passkey.authenticate.fail`                    | warn         | `reason` (`unknown_credential`, `authentication_verification_failed`, `challenge_missing_or_expired`, …)                       |
| `auth.recovery.ok`                                  | warn         | `passkeys_wiped`                                                                                                               |
| `auth.recovery.fail`                                | warn         | `reason` (`invalid_recovery_code`, `missing_recovery_code`)                                                                    |
| `backup.run.ok` / `backup.run.fail`                 | info / error | `trigger` (`cron` or `manual`), `key` and `size_bytes`, or `message`                                                           |
| `backup.restore.ok` / `backup.restore.fail`         | warn / error | `key`, restored counts, or `message`                                                                                           |
| `miniflux_instance.create` / `.update` / `.delete`  | info / warn  | `miniflux_instance_id`; on update, which fields changed (not their values)                                                     |
| `mappings.save` / `mappings.restore`                | info         | `mappings` count, or `history_id` and `skipped_mappings`                                                                       |
| `config.set`                                        | info         | `key`, `value` (only plain, non-secret keys are writable)                                                                      |
| `config.rotate_keys.ok` / `config.rotate_keys.fail` | info / error | `current`, `rotated`, `already_current`, or the `failed` count                                                                 |
| `youtube.oauth.connected` / `youtube.oauth.denied`  | info / warn  | `reason` on denial                                                                                                             |

Recovery and new-passkey events are `warn` so they stand out: each one changes who can sign in.

Stream values are sorted by ns-precision timestamp (Loki requires non-decreasing).

### LogQL recipes

```logql
# All logs from FluxTube, last hour
{app="fluxtube"}

# Only the structured `event` field — extract from the JSON line
{app="fluxtube"} | json | event != ""

# Errors only
{app="fluxtube"} |= "\"level\":\"error\""

# Pinpoint a single sync run
{app="fluxtube", service="sync", run_id="<uuid-from-an-earlier-line>"}

# Dashboard audit trail: sign-ins, recovery, backups, edits
{app="fluxtube", service="dashboard"} | json | event=~"auth\\..*|backup\\..*"

# Was the recovery code used?
{app="fluxtube", service="dashboard"} |= "\"event\":\"auth.recovery.ok\""

# Count of "added" events per hour over the last 24h (derived metric)
sum(count_over_time({app="fluxtube"} |= "\"event\":\"added\"" [1h]))

# Quota burn last 24h — sync_complete carries the run's quota_used
{app="fluxtube"} |= "\"event\":\"sync_complete\"" | json
  | unwrap quota_used [24h]

# Marked-read events per day — useful sanity check that Pass 2 is draining
sum(count_over_time({app="fluxtube"} |= "\"event\":\"marked_read\"" [1d]))
```

### Cost

Free tier: 50 GB ingest per month, 14-day retention. FluxTube produces well under 1 MB / day at info level. Set `SYNC_LOG_LEVEL=debug` to see the `skipped_tracked`, `not_a_youtube_url` and `playlist_list_skipped` lines too — still negligible.

### Failure mode

A Loki outage logs `loki_push_failed` at warn level (one line, written via `console.warn` directly to avoid recursion) and is otherwise invisible. The sync run is never affected.

---

## `wrangler tail`

```bash
wrangler tail fluxtube-<instance_id>-sync
```

Live stdout for whatever invocation is running. Useful for one-off debugging when you don't want to round-trip through Grafana. Each line is the same JSON the Loki sink ships.

---

## `GET /audit` — state snapshot

Not a log stream — a _current-state_ dump. Use it when reconciling drift between Miniflux unread counts and YouTube playlist sizes. Reported per `(category, playlist)` pair plus a top-level orphan list:

| Field                               | Meaning                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| `miniflux_unread_count`             | Total unread in this category                                                |
| `youtube_playlist_size`             | Total videos in this playlist                                                |
| `d1_tracked_count`                  | Total D1 rows for this playlist                                              |
| `not_a_youtube_url`                 | Count of unread entries whose URL is not a YouTube video (left unread)       |
| `untracked_unread_in_playlist`      | Already in playlist but no D1 row — backfill candidate (Pass 1 handles this) |
| `untracked_unread_not_in_playlist`  | Pass 1 hasn't added yet (or has been failing)                                |
| `tracked_but_missing_from_playlist` | Pass 2 hasn't marked read yet (the user watched + removed)                   |

Top-level `d1_orphan_playlist_ids` is the list of playlist IDs in D1 that aren't in the current mapping — leftover state from config rotation.

```bash
curl -s -H "Authorization: Bearer $MANUAL_TRIGGER_TOKEN" https://<sync-worker-host>/audit | jq
curl -s -H "Authorization: Bearer $MANUAL_TRIGGER_TOKEN" https://<sync-worker-host>/audit \
  | jq '.pairs[].tracked_but_missing_from_playlist | length'
```

---

## Metrics — Grafana Cloud OTLP

Workers can't easily produce Prometheus `remote_write` (snappy compression isn't available in the V8 isolate runtime), so FluxTube ships metrics via **OTLP/HTTP JSON** instead. Grafana Cloud's Mimir backend accepts OTLP at the OpenTelemetry gateway and stores the result queryable as native PromQL.

Enable by setting all three of:

| Var                  | Type                      | Where                                                                                                                                                   |
| -------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GRAFANA_OTLP_URL`   | Worker plain_text binding | Base URL from My Account → OpenTelemetry tile, e.g. `https://otlp-gateway-prod-<region>.grafana.net/otlp`. The sink appends `/v1/metrics` if you don't. |
| `GRAFANA_OTLP_USER`  | Worker plain_text binding | Numeric user ID (often different from the Loki user — Grafana Cloud issues a per-service ID).                                                           |
| `GRAFANA_OTLP_TOKEN` | Worker secret             | API token with `metrics:write` scope only.                                                                                                              |

Missing any of the three → the `OtlpMetricsSink` is not constructed and behavior is unchanged (no metrics shipped).

### Setup

1. **Capture endpoint details.** Grafana Cloud → My Account → OpenTelemetry tile. Note the **OpenTelemetry Endpoint URL** and the **Instance ID** (numeric).
2. **Create the access policy + token.** Security → Access Policies → Add policy `fluxtube-metrics-write`, scope `metrics:write` only. Add a token under it. Save the token.
3. Pass the URL + USER with `wrangler deploy --var` (`GRAFANA_OTLP_URL`, `GRAFANA_OTLP_USER`) and the TOKEN as a Worker secret via `wrangler secret put GRAFANA_OTLP_TOKEN`. The exact flow depends on your operator setup.
4. Trigger a sync (via `POST /sync` with your `MANUAL_TRIGGER_TOKEN`). Within ~30 seconds, Grafana → Explore → Prometheus datasource → query `fluxtube_items_added` should return a point.

### Metrics reference

All gauges — Workers are stateless, so cumulative counters would need D1 round-trips. Aggregate per-run gauges via `sum_over_time(metric[range])` in PromQL.

| PromQL name                                   | Source field                           | Notes                                                                                                                                                                                                  |
| --------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fluxtube_items_added`                        | `summary.added`                        | New videos pushed into playlists this run                                                                                                                                                              |
| `fluxtube_items_marked_read`                  | `summary.marked_read`                  | Miniflux entries marked read this run                                                                                                                                                                  |
| `fluxtube_items_skipped_tracked`              | `summary.skipped_tracked`              | Entries already in D1                                                                                                                                                                                  |
| `fluxtube_items_skipped_existing_in_playlist` | `summary.skipped_existing_in_playlist` | Backfilled D1 rows for videos that were already in the playlist                                                                                                                                        |
| `fluxtube_items_skipped_unavailable`          | `summary.skipped_unavailable`          | Private / deleted / region-blocked videos; marked read                                                                                                                                                 |
| `fluxtube_items_skipped_shorts`               | `summary.skipped_shorts`               | `/shorts/` URLs on mappings with `skip_shorts: true`                                                                                                                                                   |
| `fluxtube_errors_entry`                       | `summary.entry_errors`                 | Per-entry failures in Pass 1                                                                                                                                                                           |
| `fluxtube_errors_removal`                     | `summary.removal_errors`               | Per-row failures in Pass 2                                                                                                                                                                             |
| `fluxtube_quota_used`                         | `summary.quota_used`                   | YouTube quota units spent this run                                                                                                                                                                     |
| `fluxtube_run_duration_seconds`               | `summary.duration_ms / 1000`           | Wall time                                                                                                                                                                                              |
| `fluxtube_runs`                               | `1` per run                            | Carries `outcome ∈ {success, fatal_config, fatal_invalid_grant, fatal_quota_exhausted, fatal_other}`. `fatal_config`: the cron run could not load its runtime config (no other gauge is pushed for it) |

Backlog gauges: how big the queues are, rather than what the run did. Emitted on successful runs only (a fatal run has no summary).

**These gauges are not emitted on every run.** Pass 2 runs on every Nth scheduled run (`PASS2_EVERY_N_RUNS`, default 4: every 2 hours on the default `*/30` schedule; manual runs always run it). `fluxtube_tracked_rows` and `fluxtube_pass2_pending_removals` measure what Pass 2 found, so only runs that ran Pass 2 report them; a run that skipped it reports neither, rather than a 0 that would read as "nothing pending". `fluxtube_playlist_items` is reported by every run that lists the playlist: each Pass 2 run, and a Pass 1 run with an untracked entry for it. In a quiet period a series therefore has one sample per Pass 2 run. The rules and panels over these gauges use a 3-hour window, which always holds a Pass 2 run at the default; if you raise N, widen them past N × the cron interval (and keep **Pass 2 removals pending**'s `for` longer than that interval).

| PromQL name                       | Labels        | Source field                     | Notes                                                                                                                                                                                                                                                         |
| --------------------------------- | ------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fluxtube_playlist_items`         | `playlist_id` | `summary.playlist_items`         | Items in each playlist the run listed, after this run's inserts. YouTube caps a playlist at 5,000 items; the **Playlist nearing limit** rule warns above 4,500.                                                                                               |
| `fluxtube_tracked_rows`           | `playlist_id` | `summary.tracked_rows`           | D1 rows left for each playlist Pass 2 read, after this run's deletions. Roughly "videos added and not yet watched and removed".                                                                                                                               |
| `fluxtube_unread_entries`         | `category`    | `summary.unread_entries`         | Unread entries listed in each mapped Miniflux category.                                                                                                                                                                                                       |
| `fluxtube_pass2_pending_removals` | —             | `summary.pass2_pending_removals` | Rows whose video has left the playlist but which are still in D1 after the run, because processing the removal failed. Zero when the user removed nothing, so it separates the two.                                                                           |
| `fluxtube_pairs_skipped`          | —             | `summary.pairs_skipped`          | Mapping pairs (Pass 1) or tracked playlists (Pass 2) the run skipped: category not found, unread list failed, playlist list failed, D1 read failed, playlist full, or a playlist too large for the external request limit. The run still counts as a success. |
| `fluxtube_items_deferred`         | —             | `summary.deferred`               | New videos and Shorts left for the next run by the external request limit. Falls to zero as a backlog drains.                                                                                                                                                 |
| `fluxtube_requests_used`          | —             | `summary.requests_used`          | External requests the run made before its final pushes. At most `EXTERNAL_REQUEST_LIMIT` minus 5.                                                                                                                                                             |

Cardinality: one `playlist_items` / `tracked_rows` series per playlist and one `unread_entries` series per mapped category, which stays small for any realistic configuration. A playlist that leaves the mapping keeps a `tracked_rows` series while D1 still holds rows for it.

Dashboard-Worker-emitted (v1, Phase 8):

| PromQL name                            | Notes                                                                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `fluxtube_backup_runs_total`           | One data point per backup attempt. Carries `outcome ∈ {success, failure}`. The `backup-missing` alert keys on the absence of `success` points. |
| `fluxtube_backup_last_success_seconds` | Unix seconds of the last successful backup.                                                                                                    |
| `fluxtube_backup_size_bytes`           | Size of the last successful backup payload.                                                                                                    |

Both Workers:

| PromQL name           | Labels                                                                                                                                      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fluxtube_build_info` | `service` (`sync` or `dashboard`), `version`, `instance_id`, `trigger` (`scheduled`, or `request` for the dashboard's first-request report) | Always `1`. The release the Worker is running. The sync Worker pushes it on every scheduled run, whatever the outcome; the dashboard Worker on its nightly backup run and on the first request each new isolate serves, so right after a deploy (the deploy's `GET /api/health` smoke test is usually that request) and at least once a day. `service.version` is only a resource attribute (it lands on `target_info`), so this gauge is what lets PromQL compare one Worker's release with the other's, as the **Version drift** rule does. Aggregate `trigger` away (`max by (instance_id, service, version)`). |

All metrics ship with resource attributes `service.name` (`fluxtube` for sync, `fluxtube-dashboard` for dashboard), `service.namespace=production`, `service.version=<VERSION>`, `service.instance.id` and `run_id`, plus `instance_id=<var.instance_id>` so a single Grafana stack can filter by FluxTube instance via the dashboards' `instance_id` template variable. The Loki stream carries the same `instance_id` label.

Every sync data point also carries `trigger`: `scheduled` for a Cron Trigger run, `manual` for `POST /sync`. Scheduled and manual runs therefore write separate series. A manual run that overlaps a scheduled one and finishes first would otherwise push its samples (stamped with the run's start time) ahead of the scheduled run's older ones in the same series, and Mimir rejects out-of-order samples unless the tenant allows them. It also lets a rule count scheduled runs only (`fluxtube_runs{trigger="scheduled"}`), as **Missed runs** does. Aggregate over `trigger` (`sum by (instance_id)`, `max by (instance_id)`) when both kinds of run should count.

`service.instance.id` is **stable**: the Worker's name, `fluxtube-<instance_id>-sync` or `fluxtube-<instance_id>-dashboard`. Mimir turns it into the Prometheus `instance` label, so each gauge is one series per instance (per label set) across runs, and `quantile_over_time` / `sum_over_time` / `count_over_time` aggregate across runs as written. The per-invocation UUID ships as the `run_id` resource attribute instead; like every non-`service.*` resource attribute it lands on `target_info`, not on the metric series. To find the metrics of one run, take the `run_id` from a Loki line and join on `target_info{run_id="<uuid>"}`, or narrow the time range to that run's timestamp.

Through v1.2.4, `service.instance.id` was the run id, so every run produced its own single-sample series. Data from before the change still has that shape. Write rules and panels with an outer aggregation (`sum by (instance_id)` over `sum_over_time` / `count_over_time`, `max by (…)` over `max_over_time`) anyway: those are correct for both shapes and for a deploy that changes the `instance` label. Quantiles are the exception: `quantile_over_time` needs many samples in one series, which only the stable shape has. Over per-run series it returns each run's own value, so a quantile over a window that still holds pre-change data reads as a maximum until the window has passed.

### PromQL recipes

```promql
# Success rate over the last 24h
sum(sum_over_time(fluxtube_runs{outcome="success"}[24h]))
/ sum(sum_over_time(fluxtube_runs[24h]))

# Items added per hour, last 7d
sum by (instance_id) (sum_over_time(fluxtube_items_added[1h]))

# Daily quota burn (units, projected over 24h)
sum by (instance_id) (sum_over_time(fluxtube_quota_used[24h]))

# p99 run duration across the runs of the last 6h
max by (instance_id) (quantile_over_time(0.99, fluxtube_run_duration_seconds[6h]))

# Removals the user made that Pass 2 has not finished processing
max by (instance_id) (last_over_time(fluxtube_pass2_pending_removals[3h]))
```

### Dashboard

A starter dashboard ships in this repo: `docs/grafana/dashboards/fluxtube-overview.json`. Every query filters on the `$instance_id` template variable (omitted below) and aggregates across series, so it reads the same whether the stored series are per run or per instance.

| Panel                              | Query                                                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run outcomes (stacked)             | `sum by (outcome) (sum_over_time(fluxtube_runs[$__interval]))`                                                                                       |
| Run duration (p95)                 | `max by (instance_id) (quantile_over_time(0.95, fluxtube_run_duration_seconds[$__range]))`                                                           |
| Items added                        | `sum(sum_over_time(fluxtube_items_added[$__interval]))`                                                                                              |
| Items marked read                  | `sum(sum_over_time(fluxtube_items_marked_read[$__interval]))`                                                                                        |
| Quota per day vs limit             | `sum by (instance_id) (sum_over_time(fluxtube_quota_used[1d]))`, lines at 8,000 and 10,000                                                           |
| Runs per day                       | `sum by (instance_id) (count_over_time(fluxtube_runs{trigger="scheduled"}[1d]))`, reference line at 48 (the default `*/30` schedule)                 |
| Playlist size                      | `max by (instance_id, playlist_id) (last_over_time(fluxtube_playlist_items[3h]))`, lines at 4,500 and 5,000                                          |
| Unread backlog                     | `max by (instance_id, category) (max_over_time(fluxtube_unread_entries[$__interval]))`, plus the `fluxtube_items_skipped_tracked` proxy              |
| Tracked rows                       | `max by (instance_id, playlist_id) (last_over_time(fluxtube_tracked_rows[3h]))`                                                                      |
| Pending removals and skipped pairs | `fluxtube_pass2_pending_removals` (latest in 3 h) and `fluxtube_pairs_skipped` (sum), per instance                                                   |
| Log volume per day (Loki)          | `sum(bytes_over_time({app="fluxtube", instance_id=~"$instance_id"}[1d]))`                                                                            |
| Reported versions (table)          | `1000 * max by (instance_id, service, version) (max_over_time(timestamp(fluxtube_build_info)[25h:5m]))`: when each Worker last reported each release |

The gauge-level panels set a 30-minute minimum interval, one cron period, so each step holds at least one run. The playlist-size, tracked-rows and pending-removals panels read the latest value in a 3-hour window instead, because only some runs report them (see the backlog gauges above).

The dashboard has two datasource template variables. `DS_PROMETHEUS` is written as `${DS_PROMETHEUS}` in the JSON and `sync-grafana` replaces it with the discovered Prometheus datasource UID at push time. `DS_LOKI` ("Logs datasource", type `loki`) is **not** substituted: the Log volume panel's datasource stays `${DS_LOKI}`, and Grafana resolves it when the dashboard loads, defaulting to the first Loki datasource in the stack. Pick another one from the variable's drop-down if you have several. Without a Loki datasource only that panel is empty.

Installation is by `scripts/sync-grafana.ts` — see the **Grafana sync** section below. You don't import dashboards via the UI; you edit JSON in this repo and merge.

### Failure mode

A failed OTLP push logs `otlp_push_failed` at warn level (via `console.warn` directly, same recursion guard as the Loki sink). The sync run is never affected.

### Cost

Free tier: 10k active metrics / month, 14-day retention. FluxTube emits 20 metric names (16 from sync runs, 3 from backups, `fluxtube_build_info` from both) with a tiny label cardinality (`outcome` × 5 values, `trigger` × 2, one `fluxtube_build_info` series per Worker, trigger and release, one series per playlist or category for the backlog gauges, one `instance` per Worker). The per-run `run_id` lives on `target_info` only. Well within budget.

### Deployment correlation

Nothing in this repo pushes a deploy signal: the deploy runs outside it. Have your deploy push one OTLP metric at the end of every deploy (step 9 in `docs/architecture.md` → _Deploying a release_), so you can ask "did that error spike start after the last deploy?" without leaving the dashboard:

**OTLP metric** — `fluxtube.deploys` (gauge value 1, with attributes `outcome ∈ {success, failure}`, `version`, `sha`, `actor` and `instance_id`), optionally with `fluxtube.deploy.duration_seconds`. Same OTLP endpoint as the Worker run metrics; queryable in PromQL as `fluxtube_deploys` / `fluxtube_deploy_duration_seconds`. Give it a `service.instance.id` of its own (one per deploy run is fine), distinct from the Workers' `fluxtube-<instance_id>-<worker>`, so queries can scope to either. The Deploys annotation filters on `instance_id` and prints `version`; without `instance_id` its markers show only while the dashboard's instance variable is _All_.

Push it whether the deploy succeeded or failed, and never let a failed push fail the deploy. It needs only the same `GRAFANA_OTLP_URL/USER/TOKEN` the Workers use; no extra credentials, no service accounts. No alert reads this metric.

#### Vertical line markers on the dashboard

`docs/grafana/dashboards/fluxtube-overview.json` ships with an `annotations.list[]` entry that points at the `fluxtube_deploys` metric directly. Grafana renders each non-zero point as a vertical line on every time-series panel — same visual effect the Grafana annotations API would give, but driven by the metric the deploy is already shipping. Annotations read `Deploy v<version> (<outcome>)` and carry `outcome`, `sha`, `actor` and `version` from the metric's attributes.

When you re-import the dashboard JSON (or import for the first time), the "Deploys" annotation source appears under the dashboard's gear icon → Annotations; you can toggle visibility per session.

Trade-off vs API-stored annotations: this approach is dashboard-scoped — the Deploys overlay only appears on dashboards that carry the `annotations.list[]` config. For our single-dashboard project that's a non-issue, and it avoids the Grafana Editor-role service account otherwise required.

#### Useful PromQL queries

```promql
# Number of deploys per day
sum_over_time(fluxtube_deploys[1d])

# Deploy success rate
sum(fluxtube_deploys{outcome="success"}) / sum(fluxtube_deploys)

# Deploy duration trend
fluxtube_deploy_duration_seconds
```

---

## Alerting

Two systems own different parts of the alert surface. Keep both — each is good at what the other is bad at.

| Alert source                                                           | Owns                                                                                                           | Why                                                                                                                                                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Healthchecks.io** (third-party, independent of Grafana / Cloudflare) | Cron silence (35-min dead-man), typed `FatalError` per-reason fast alerts (`invalid_grant`, `quota_exhausted`) | Purpose-built for cron jobs; works even if Grafana Cloud is down; mobile push and chat integrations are one click; free tier covers 20 checks indefinitely |
| **Grafana Cloud** (queries shipped metrics)                            | Trend, threshold, correlation alerts that Healthchecks can't express                                           | Has metric history; can do `quantile_over_time`, `sum_over_time`, derived alerts; lives in the same UI as the dashboards                                   |

When in doubt: "go/no-go right now" → Healthchecks. "Has X been weird over time?" → Grafana.

### Grafana rules — starter alerts

One file per rule under `docs/grafana/alerts/`. Rules carry the tags `app=fluxtube, severity=warning` and a `for:` debounce of 15 minutes unless the table says otherwise; **Backup missing** is `for: 30m`, `severity=critical`. Rules group `by (instance_id)` so they raise one alert instance per FluxTube instance; the exceptions (no data at all) are noted per rule. Notification policy → your default email/integration.

| Alert                        | PromQL                                                                                                                                                                                                                                          | When it triggers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pass 2 removals pending**  | `max by (instance_id) (last_over_time(fluxtube_pass2_pending_removals[3h])) > 0`, `for: 2h30m`                                                                                                                                                  | The latest Pass 2 run still left removals the user made unprocessed (mark read, then delete the D1 row), and so did the one before it: with the default Pass 2 every 2 h, `for: 2h30m` spans two Pass 2 runs. Zero mark-reads alone is not a failure: the user may simply have removed nothing. Check Loki for `removal_processing_failed`.                                                                                                                                                                                                                                                                                                                                                                                   |
| **Sustained Pass 1 errors**  | `sum by (instance_id) (sum_over_time(fluxtube_errors_entry[1h])) > 3`                                                                                                                                                                           | More than 3 per-entry failures in 1h. Usually transient (YouTube rate limiting, weird entry shapes) — sustained means investigate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Sustained Pass 2 errors**  | `sum by (instance_id) (sum_over_time(fluxtube_errors_removal[1h])) > 2`                                                                                                                                                                         | More than 2 per-row removal failures in 1h. The mark-read-then-delete order means retries should self-heal; sustained means they aren't.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Runs skipping pairs**      | `sum by (instance_id) (sum_over_time(fluxtube_pairs_skipped[3h])) > 0`, `for: 30m`                                                                                                                                                              | Runs are skipping a mapping pair (category not found, unread list, tracked-entries read or playlist list failed, playlist full) or a tracked playlist in Pass 2, while still reporting success. A renamed category, or a mapped playlist that is deleted or full, repeats every run until fixed.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **New videos keep waiting**  | `min by (instance_id) (min_over_time(fluxtube_items_deferred{trigger="scheduled"}[3h])) > 0`, with at least 4 runs in the window (see the rule file)                                                                                            | Every scheduled run in 3 h left new videos for the next one because of the external request limit. A large import does this and clears by itself (a run adds about 40 videos). If the value does not fall, a playlist is too large to list within the limit: look for `request_budget_deferred` in Loki.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Quota burn rate too high** | `sum by (instance_id) (sum_over_time(fluxtube_quota_used[24h])) > 8000`                                                                                                                                                                         | Cumulative daily quota approaching the 10k cap. Softer trend warning to the per-run `quota_exhausted` Healthchecks alert.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Playlist nearing limit**   | `max by (instance_id, playlist_id) (max_over_time(fluxtube_playlist_items[3h])) > 4500`, `for: 1h`                                                                                                                                              | A mapped playlist holds more than 4,500 items. YouTube refuses inserts past 5,000; the run then logs `playlist_full` and leaves that playlist's new entries unread until there is room. One alert instance per playlist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Run duration regression**  | `max by (instance_id) (quantile_over_time(0.95, fluxtube_run_duration_seconds[6h])) > 300`                                                                                                                                                      | p95 wall time across the window's runs above 5 minutes. A Cron Trigger may run for 15 minutes of wall time; CPU time is a separate limit (Free 10 ms, Paid 30 s default) that I/O wait does not count against. Pass 1 reads tracked entries with one D1 query per playlist, then walks every unread entry, so its wall time grows with the unread backlog and the number of inserts: check `fluxtube_unread_entries` and `fluxtube_items_added` first.                                                                                                                                                                                                                                                                        |
| **Missed runs**              | `sum by (instance_id) (count_over_time(fluxtube_runs{trigger="scheduled"}[6h])) < 10`, per established instance (see the rule file), `for: 30m`, `noDataState: OK`                                                                              | An instance that reported scheduled runs 6 to 24 h ago reported fewer than 10 in the last 6 h, including none (the default `*/30` schedule produces 12). A run killed mid-invocation (CPU limit), a Cron Trigger that did not fire and a failed metrics push all leave no point; a run that fails, `fatal_config` included, still reports one. Manual runs are not counted. A new instance is quiet for its first 6 h; a stopped one (`cron_enabled = false`) fires for up to a day, then drops out. Scale the threshold if your `cron_schedule` differs.                                                                                                                                                                     |
| **Version drift**            | Each Worker's newest `fluxtube_build_info` version per instance (sync: last 35 min; dashboard: last 25 h), returned where they differ and the dashboard's report is later than the sync Worker's first report of its current version, `for: 1h` | The two Workers of one instance run different releases: one of them was not updated by the last deploy (a skipped or failed `wrangler deploy`, or a rollback of one Worker). The dashboard Worker reports on its nightly backup run and on each new isolate's first request (the post-deploy `GET /api/health` smoke test included), so its value can be up to a day old; the rule only compares once the dashboard has reported after the sync Worker's last version change, which keeps a deploy quiet. If the dashboard reports the new release first, the sync Worker catches up on its next cron run, within the `for: 1h`. Silent when either Worker has stopped reporting (Missed runs and Backup missing cover that). |
| **Backup missing**           | `absent_over_time(fluxtube_backup_runs_total{outcome="success"}[7d])`, per instance against `fluxtube_runs` (see the rule file)                                                                                                                 | No successful backup in 7 days for an instance that is still syncing, or no successful backup and no sync runs anywhere. An absence rule: an empty result means healthy, so `noDataState` is `OK`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

#### CPU-limit kills

Cloudflare does not push Workers metrics into a Grafana stack, so an invocation killed for exceeding its CPU limit is only directly visible in Cloudflare's Workers analytics: the dashboard (Workers → the Worker → Metrics) or the GraphQL Analytics API (`workersInvocationsAdaptive`, `status = exceededCpu`). In Grafana it shows up indirectly: the killed run never reports its `fluxtube_runs` point, which is what the **Missed runs** rule counts.

### Importing the rules

You don't. `scripts/sync-grafana.ts` pushes them, run as part of each release deploy. See the **Grafana sync** section below for setup.

`${DS_PROMETHEUS}` placeholders in the JSON are substituted at push time with the auto-discovered Prometheus datasource UID from your Grafana instance. The `folderUID` is auto-resolved from a folder named `fluxtube` that you create once.

### Adding a new alert

1. Decide whether Healthchecks owns it (binary "did this thing fail right now?") or Grafana (trend / correlation / history).
2. For Grafana: write the PromQL in **Explore** first, iterate until it's a single boolean expression that returns 1 when alarming. Wrap with `$A > N` math expression in the rule definition.
3. Add `for: 15m` to avoid flapping on transient spikes.
   - A rule that fires when a series **disappears** cannot compare the series to zero: with nothing reported there is no series, Grafana sees NoData, and `noDataState: OK` keeps it silent. Write it as an absence query (`absent_over_time(…)`, or a reference series `unless` the expected one), which returns a row only when something is missing. An empty result is then the healthy state, so `noDataState` stays `OK`; setting it to `Alerting` would fire whenever things are fine. `backup-missing.json` is the example.
4. Add a new file `docs/grafana/alerts/<slug>.json` matching the shape of the existing rules. The `uid` field is what makes the push idempotent — pick `fluxtube-<slug>`.
5. Dry-run the push against your Grafana (see **Trying it locally** below), then open a PR. The next sync applies it.
6. Update the table above and the rule's `summary` / `description` annotations.

## Grafana sync

`scripts/sync-grafana.ts` pushes everything under this repo's `docs/grafana/` to Grafana. This repo is the source of truth for dashboard + alert JSON; UI edits are blocked by Grafana (no `X-Disable-Provenance` header is sent), so the dashboard pencil-with-slash icon means "edit the repo, not me."

It needs `GRAFANA_API_URL` and `GRAFANA_API_TOKEN` in the environment, so it runs wherever your deploy runs, not in this repo's CI. Run it on every release deploy, so a `feat(observability): …` PR that only edits `docs/grafana/**` lands on the next tag, and run it by hand at any ref to iterate on dashboards between releases.

### What it manages

| Source file                      | API endpoint                                                         | Idempotency                                             |
| -------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| `docs/grafana/dashboards/*.json` | `POST /api/dashboards/db` with `overwrite: true`                     | Dashboard `uid` field — same UID always overwrites      |
| `docs/grafana/alerts/*.json`     | `POST` (create) or `PUT` (update) `/api/v1/provisioning/alert-rules` | Rule `uid` field — script GETs first, then chooses verb |

### What it does NOT manage

- Contact points (Email, Slack, Pushover destinations) — these are org-wide, shared with every other Grafana-using project; manual in the UI.
- Notification policies (the routing tree that maps labels → contact points) — also org-wide.
- Folders — operator creates the `fluxtube` folder once (see **Setup**); script doesn't touch folder lifecycle.
- Datasources — already configured in Grafana Cloud; the script reads their UIDs but doesn't write them.
- **Deleting alert rules.** The script only creates and updates. When a rule file is removed from `docs/grafana/alerts/`, its rule stays in Grafana, still evaluating, until you delete it. See **Retired rules** below.

### Retired rules

Delete these from Grafana once the release that removed them is deployed (Alerting → Alert rules → the rule → Delete, or `DELETE /api/v1/provisioning/alert-rules/<uid>` with the same token `sync-grafana` uses):

| uid                           | Replaced by                       | Why                                                                                                            |
| ----------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `fluxtube-pass2-not-draining` | `fluxtube-pass2-pending-removals` | Fired whenever the user removed nothing for 3 h, which is not a failure.                                       |
| `fluxtube-worker-cpu-timeout` | `fluxtube-missed-runs`            | Queried a Workers CPU metric that Cloudflare does not push into a Grafana stack, so it was permanently silent. |

### Setup (one-time)

The `sync-grafana.ts` script in this repo takes care of pushing every JSON file under `docs/grafana/` to your Grafana instance. What you need to do once:

1. **Service account** in Grafana → Administration → Users and access → Service accounts → Add. Name: `fluxtube-sync`. Assign the **Editor** role on the org (or the fine-grained scopes: `dashboards:write`, `alert.rules:read`, `alert.rules:write`, `datasources:read`, `folders:read`).
2. **Generate a token** under that service account. Save it.
3. **Create the `fluxtube` folder** in Grafana → Dashboards → New → New folder → "fluxtube". The script looks up its UID by name; case-insensitive match with a diagnostic dump on failure.
4. **Grant the service account Editor access on the `fluxtube` folder.** Open the folder → Folder actions → **Permissions** → Add → Service accounts → pick `fluxtube-sync` → role **Editor**. Org-level Editor doesn't automatically inherit on user-created folders in Grafana Cloud's RBAC model; if you skip this step the script fails with `Folder "fluxtube" not found` because the folder is invisible to the service account.
5. Make `GRAFANA_API_URL` (e.g. `https://<stack>.grafana.net`) and `GRAFANA_API_TOKEN` available to whatever runs your deploy. The token is a credential: keep it in a secret store, never in a variable or a committed file.

### Trying it locally

```sh
export GRAFANA_API_URL=https://<stack>.grafana.net
export GRAFANA_API_TOKEN=<from step 2>

# Dry-run — prints what would be pushed without writing:
pnpm --filter @fluxtube/scripts sync-grafana -- --dry-run

# Real apply (idempotent — safe to re-run):
pnpm --filter @fluxtube/scripts sync-grafana
```

### Failure modes

| Symptom                                                                  | Cause                                                                                                                                                                                                                   | Fix                                                                                                                                                                                              |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "No Prometheus datasource found"                                         | Grafana stack doesn't have a Prometheus datasource configured                                                                                                                                                           | Connections → Add new → Prometheus → point at the same Mimir endpoint you query interactively                                                                                                    |
| "Multiple Prometheus datasources found and none/multiple marked default" | Stack has >1 Prometheus DS and the `isDefault` heuristic can't disambiguate. Grafana Cloud's default setup (one metrics DS + `grafanacloud-usage`) is handled automatically because only the metrics DS is `isDefault`. | Set `GRAFANA_PROMETHEUS_DATASOURCE_UID` to the metrics DS's UID via your secret-management flow                                                                                                  |
| `Folder "fluxtube" not found`                                            | Folder doesn't exist, OR the service account lacks permission to see it (the diagnostic prints the folders that ARE visible).                                                                                           | Create the folder OR grant the service account **Editor** on the existing folder via Folder actions → Permissions. Org-level Editor role doesn't auto-grant folder access in Grafana Cloud RBAC. |
| `401 Unauthorized`                                                       | Token invalid or expired                                                                                                                                                                                                | Regenerate in Grafana, push the new token through your secret-management flow                                                                                                                    |
| `403 Forbidden` on a specific endpoint                                   | Token scopes incomplete                                                                                                                                                                                                 | Re-check the scope list in step 1                                                                                                                                                                |

### Alerting failure mode

A Grafana outage means rules don't fire; **but** the Loki-shipping failure that would normally accompany such an outage logs `loki_push_failed` to stdout (where `wrangler tail` shows it), and the Healthchecks dead-man's switch continues independently. Cross-check both surfaces when something looks off.
