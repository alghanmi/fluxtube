# FluxTube

[![Latest release](https://img.shields.io/github/v/release/alghanmi/fluxtube)](https://github.com/alghanmi/fluxtube/releases/latest)

FluxTube is a pair of Cloudflare Workers. They copy unread YouTube entries from [Miniflux](https://miniflux.app) into YouTube playlists, then mark the Miniflux entries as read once you have watched a video and removed it from the playlist. Since v1.0.0 there is also a passkey-protected dashboard (a PWA) for configuring it at runtime, and nightly backups to R2.

The goal is to keep YouTube as the place you watch (offline downloads, progress synced across devices) without copying RSS-discovered links into a playlist by hand.

This README is the manual: local development, every root script, and how to deploy your own instance. Update it in the same PR as any change to a script, a binding, a secret or a deploy step. `pnpm docs:check` fails CI when a root script is missing from it.

- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Local development](#local-development)
- [Deploying your own instance](#deploying-your-own-instance)
- [Releases](#releases)
- [Observability](#observability)
- [CI](#ci)
- [Repo layout](#repo-layout)

## How it works

On each cron tick (every 30 minutes by default):

1. **Pass 1, add.** For each configured `(category, playlist)` pair, fetch the unread Miniflux entries. For every YouTube video that is not already in the playlist, call `playlistItems.insert` and record a row in D1.
2. **Pass 2, remove.** For each tracked row, check whether the video is still in its playlist. If you have removed it, mark the Miniflux entry read and delete the D1 row. A removal counts only when two listings in a row agree. To retire a whole playlist, remove its mapping, then delete it on YouTube: the next Pass 2 marks its remaining entries read.

Pass 1 lists a playlist only when some unread entry is not tracked yet; if nothing could be added, the listing is skipped to save quota. If YouTube reports a playlist full (5,000 items), its entries stay unread until you make room, and no entry is ever marked read because of a quota or rate-limit refusal. Pass 2 runs on every 4th scheduled run by default: on the default `*/30` schedule, a video you removed is noticed within 2 hours, for about a quarter of the list quota running it every run would cost. The `pass2_every_n_runs` Terraform input (the `PASS2_EVERY_N_RUNS` binding) sets N; `1` runs Pass 2 on every run. A manual `POST /sync` always runs Pass 2.

Cloudflare also limits how many external requests one run may make: 50 on the Workers Free plan. A run that gets close stops adding videos, about 40 in, so it can still finish and report, and the next run adds the rest. On Workers Paid, raise the `external_request_limit` Terraform input (the `EXTERNAL_REQUEST_LIMIT` binding) to 10000.

Each mapping can skip YouTube Shorts: Pass 1 marks a Short read in Miniflux instead of adding it. Shorts are detected from `/shorts/` links only; a Short linked as a normal watch URL is still added. In the dashboard, the **Skip Shorts** toggle sits on each mapping row (and in the row's edit card); like any mapping edit, it takes effect when you press **Save changes**.

The dashboard's Mappings page has a **Sync now** button. It runs both passes at once and shows how many videos were added and entries marked read.

Which videos reach a playlist is otherwise decided in Miniflux, by categories and feed filter rules. [`docs/miniflux-filtering.md`](./docs/miniflux-filtering.md) is the guide: dropping a series, splitting one channel across two playlists, and moving feeds without flooding a playlist.

Pass 1 only adds and Pass 2 only removes. FluxTube never deletes from a playlist: you removing a video is the signal. [`docs/architecture.md`](./docs/architecture.md) covers the algorithm, the quota budget, dual-mode config, encryption at rest and backups.

## Architecture

```mermaid
flowchart LR
  cron(["cron trigger<br/>*/30 * * * *"]) --> sync["sync Worker"]
  sync --> mf[("Miniflux API")]
  sync --> yt[("YouTube Data API v3")]
  sync --> d1[("D1<br/>queue, config, mappings")]

  user(["operator, with a passkey"]) --> pwa["dashboard PWA<br/>Cloudflare Pages"]
  pwa -- "service binding<br/>/api/*" --> dash["dashboard Worker<br/>Hono + WebAuthn"]
  dash --> d1
  dash --> r2[("R2<br/>nightly backups")]
  bcron(["cron trigger<br/>15 4 * * *"]) --> dash

  sync -. "optional" .-> obs[("Healthchecks.io,<br/>Grafana Loki / OTLP")]
  dash -. "optional" .-> obs
```

| Resource                                                                                 | Created by                              | Notes                                                                                         |
| ---------------------------------------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------- |
| D1 database, both Worker entities, cron triggers, R2 bucket and lifecycle, Pages project | Terraform (`infrastructure/terraform/`) | Every name is prefixed `fluxtube-<instance_id>`, so one account can host several instances    |
| Custom domain for the sync Worker (optional)                                             | Terraform                               | Set `sync_subdomain` and `cloudflare_zone_id`. Cloudflare adds the DNS record and certificate |
| Worker code                                                                              | `wrangler deploy`                       | `--name` from `terraform output`; the committed names and IDs are placeholders                |
| Worker secrets                                                                           | `wrangler secret put`                   | Never in Terraform state                                                                      |
| D1 schema                                                                                | `wrangler d1 migrations apply`          | `workers/sync/migrations/`, applied before the code that needs them                           |
| Dashboard static site                                                                    | `wrangler pages deploy`                 | Bundles the `/api/*` Pages Function                                                           |

## Local development

Requirements: Node 22+ and pnpm 10+. Terraform 1.10+ is only needed to validate the IaC.

```sh
git clone https://github.com/alghanmi/fluxtube.git
cd fluxtube
pnpm install --frozen-lockfile
```

Root scripts, which run across every workspace:

| Script              | Does                                                                    |
| ------------------- | ----------------------------------------------------------------------- |
| `pnpm test`         | vitest in every workspace (`@cloudflare/vitest-plugin` for the Workers) |
| `pnpm typecheck`    | `tsc --noEmit` in every workspace                                       |
| `pnpm lint`         | oxlint over the whole repository                                        |
| `pnpm format`       | Prettier `--write`                                                      |
| `pnpm format:check` | Prettier `--check`, as CI runs it                                       |
| `pnpm docs:check`   | Fail if this README misses a root script or has a broken link           |

One workspace at a time:

```sh
pnpm --filter @fluxtube/sync test
pnpm --filter @fluxtube/dashboard test
pnpm --filter @fluxtube/dashboard-web test   # Preact islands, under happy-dom
pnpm --filter @fluxtube/sync test:watch
```

Running a Worker against real resources, or offline against a local D1, is covered in [`docs/setup.md`](./docs/setup.md). Both `wrangler.toml` files carry placeholders, so a local run needs your own gitignored copy.

## Deploying your own instance

Deployment happens outside this repository. Everything account-specific (the Cloudflare account and resource IDs, the R2 bucket names, API tokens, dashboard credentials) is supplied by you at deploy time; nothing here encodes a real value.

### What you need

- A Cloudflare account with Workers, D1, R2 and Pages, and an R2 bucket for Terraform state.
- A Miniflux instance, and YouTube playlists (`PL…`; Watch Later is not available through the API).
- A Google Cloud project with YouTube Data API v3 enabled, and an OAuth 2.0 _Web application_ client.
- A domain for the dashboard. It becomes the WebAuthn relying-party ID.
- A passkey that verifies you, with a device PIN, fingerprint or face unlock. The dashboard requires user verification when you register and every time you sign in, so a security key with no PIN set is refused. Phone and password-manager passkeys verify by default.
- Optionally: Healthchecks.io checks and a Grafana Cloud stack.

### Inputs and secrets

Terraform inputs are listed with placeholder values in [`terraform.tfvars.example`](./infrastructure/terraform/environments/production/terraform.tfvars.example). The backend is fully partial; [`backend.hcl.example`](./infrastructure/terraform/environments/production/backend.hcl.example) shows its shape.

Worker secrets, set with `wrangler secret put --name <worker>` on the Worker that reads them:

| Secret                                                       | Read by   | Why                                                                                                                       |
| ------------------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `MINIFLUX_API_TOKEN`                                         | sync      | Read entries and mark them read. Only in env-managed mode; a claimed dashboard keeps the instance's token encrypted in D1 |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`                 | both      | OAuth token exchange (sync) and the dashboard's YouTube sign-in                                                           |
| `YOUTUBE_REFRESH_TOKEN`                                      | sync      | Only in env-managed mode; a claimed dashboard keeps it encrypted in D1                                                    |
| `MANUAL_TRIGGER_TOKEN`                                       | both      | Bearer token for `POST /sync`, `GET /audit` and the `/api/*` operator routes                                              |
| `D1_KEYCHAIN`                                                | both      | `{ current, keys }` JSON for AES-GCM encryption of D1 columns. Must be the same on both Workers                           |
| `SESSION_SIGNING_KEY`                                        | dashboard | HMAC key for session cookies                                                                                              |
| `GRAFANA_LOKI_TOKEN`, `GRAFANA_OTLP_TOKEN`                   | both      | Optional: log and metric push                                                                                             |
| `HEARTBEAT_URL`, `HEARTBEAT_URL_AUTH`, `HEARTBEAT_URL_QUOTA` | sync      | Optional Healthchecks.io ping URLs. A ping URL lets its holder ping the check, so it is a secret                          |

Plain-text vars, passed on every deploy as `wrangler deploy --var NAME:value`. Leave out any you don't need; an empty value is rejected.

| Var                                                                              | Read by   | Why                                                                                               |
| -------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------- |
| `INSTANCE_ID`                                                                    | both      | The Terraform `instance_id`. Labels every log line and metric                                     |
| `RP_ID`                                                                          | dashboard | The WebAuthn relying-party ID. Must equal `dashboard_domain`, or sign-in fails                    |
| `SYNC_LOG_LEVEL`                                                                 | sync      | `debug`, `info` (default), `warn` or `error`                                                      |
| `PASS2_EVERY_N_RUNS`                                                             | sync      | Look for removed videos on every Nth scheduled run. Default 4                                     |
| `EXTERNAL_REQUEST_LIMIT`                                                         | sync      | External requests one run may make. Default 50, the Workers Free limit; Workers Paid allows 10000 |
| `GRAFANA_LOKI_URL`, `GRAFANA_LOKI_USER`, `GRAFANA_OTLP_URL`, `GRAFANA_OTLP_USER` | both      | Optional: where to push logs and metrics                                                          |
| `MINIFLUX_URL`, `CATEGORY_PLAYLIST_MAPPING`                                      | sync      | Only in env-managed mode; a claimed dashboard keeps both in D1                                    |

Key rotation is in [`docs/encryption-keychain.md`](./docs/encryption-keychain.md).

### A stable URL for `POST /sync` and `GET /audit` (optional)

Both endpoints are on the sync Worker's `workers.dev` address. To serve them on a hostname of your own instead, set two Terraform inputs:

- `sync_subdomain`: one label with no dots, for example `fluxtube-sync`. On the zone `example.com` that gives `fluxtube-sync.example.com`.
- `cloudflare_zone_id`: the zone's ID. Terraform reads the zone's name from Cloudflare.

Before you apply:

- The API token needs **Zone → Workers Routes → Edit** on that zone.
- The hostname must be free. Cloudflare refuses one that already has a CNAME record, and creates the DNS record and certificate itself.
- The hostname will appear in public certificate logs. Both endpoints still require the bearer token.

`terraform output sync_domain` prints the result. The `workers.dev` address turns off with the same deploy, so move any caller to the new hostname. To get it back, empty `sync_subdomain` and deploy. Leave `routes` out of `wrangler.toml`: Terraform owns the hostname, and a deploy without `routes` doesn't touch it.

### Deploying a release

Run these steps in order, for every release:

```mermaid
flowchart TD
  v["1. Validate: ref is a vX.Y.Z tag on this repo,<br/>version matches, checked-out sha = payload sha"] --> co["2. Check out the tag"]
  co --> tf["3. terraform init + apply"]
  tf --> out["4. Read names, IDs and sync_workers_dev from terraform output;<br/>write them into the wrangler.toml files"]
  out --> mig["5. wrangler d1 migrations apply --remote"]
  mig --> wd["6. wrangler deploy --name … --keep-vars<br/>--var … --define VERSION for both Workers"]
  wd --> pages["7. Build dashboard/; wrangler pages deploy"]
  pages --> smoke["8. GET /api/health reports the new version"]
  smoke --> graf["9. Optional: push docs/grafana dashboards + alerts"]
```

- **Step 4 is not optional.** `wrangler deploy` re-uploads bindings from `wrangler.toml`, and the committed D1 UUID, R2 bucket, `SYNC` service target and Worker names are placeholders. So is `workers_dev` in the sync one: write the `sync_workers_dev` output there, or the deploy turns the `workers.dev` address back on. Without `--name`, wrangler creates a stray Worker instead of updating yours.
- **Migrations go before the code** (step 5), so new code never runs against an old schema. They are idempotent, but they are not reversible.
- **Step 6 passes the vars.** Terraform creates the Workers but sets no vars, bindings or secrets on them. `--keep-vars` keeps a var you stop passing, so delete a retired one in the Cloudflare dashboard.
- **Terraform owns the cron triggers.** Neither `wrangler.toml` declares `[triggers]`, and the `cron_enabled` / `dashboard_cron_enabled` variables are the kill switches.
- **Step 9** is `pnpm --filter @fluxtube/scripts sync-grafana`, with a Grafana API token in the environment. See [`docs/observability.md`](./docs/observability.md).

The same steps, with the reasoning for each, are in [`docs/architecture.md`](./docs/architecture.md#deploying-a-release).

#### Upgrading a deployment made before the `cloudflare_worker` migration

Older releases managed both Workers as `cloudflare_workers_script`. Move to `cloudflare_worker` once, by hand, before deploying this release. Skip this on a new deployment.

Add these blocks to `environments/production/main.tf` in your checkout. They adopt the Workers you already have:

```hcl
import {
  to = module.fluxtube.cloudflare_worker.sync
  id = format("%s/fluxtube-%s-sync", var.cloudflare_account_id, var.instance_id)
}

import {
  to = module.fluxtube.cloudflare_worker.dashboard
  id = format("%s/fluxtube-%s-dashboard", var.cloudflare_account_id, var.instance_id)
}
```

Then run a plan and read it. It must say `2 to import, 0 to add, 0 to change, 0 to destroy`, and list both `cloudflare_workers_script` resources as no longer managed. Stop if anything would be destroyed or replaced. Applying it changes only Terraform state, and a second plan should then report no changes. Remove the blocks afterwards. Without them, a plan would try to create Workers that already exist.

### Automating it

When release-please cuts a release, `release-please.yml` itself sends a `repository_dispatch` of type `deploy-release` with `{ version, sha, actor, ref }`. It goes to the repository named in the `DEPLOY_TARGET_REPO` environment secret, authenticated with `DEPLOY_DISPATCH_TOKEN`. Point it at whatever runs the steps above, or leave both unset and deploy by hand. The dispatch is fired from that workflow because GitHub does not trigger other workflows for a release created with `GITHUB_TOKEN`. To re-send it for an existing tag, run **Notify deploy (manual)** (`notify-deploy.yml`) with the tag (`v1.2.1`, or a bare `1.2.1`). It sends the tag's own commit as `sha`, so the payload passes step 1 even when `main` has moved on.

Scope `DEPLOY_DISPATCH_TOKEN` to firing dispatches at that repository and nothing else. With step 1 in place, a leaked token can only redeploy a release that already exists.

## Releases

```mermaid
sequenceDiagram
  autonumber
  actor Dev
  participant Main as main
  participant RP as release-please
  participant Dep as your deploy

  Dev->>Main: squash-merge a PR (Conventional Commit title)
  Main->>RP: release-please.yml updates the release PR
  Dev->>Main: merge the release PR
  RP->>RP: tag vX.Y.Z, GitHub release, CHANGELOG
  RP->>Dep: release-please.yml: repository_dispatch deploy-release
```

The PR title is the release decision. `feat:` bumps the minor version, `fix:` the patch, and `feat!:` or `BREAKING CHANGE:` the major (FluxTube is on 1.x). `chore:`, `docs:`, `ci:`, `test:` and `refactor:` cut no release. Tooling and docs are never `feat:`.

## Observability

All four surfaces are optional; enable any subset.

| Surface                | What                                                   | Configure via                                                                 |
| ---------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| **stdout JSON logs**   | Always on; view with `wrangler tail`                   | —                                                                             |
| **Healthchecks.io**    | Cron dead-man's switch, plus alerts per failure reason | `HEARTBEAT_URL`, `HEARTBEAT_URL_AUTH`, `HEARTBEAT_URL_QUOTA` (Worker secrets) |
| **Grafana Cloud Loki** | Structured log shipping                                | `GRAFANA_LOKI_URL`, `GRAFANA_LOKI_USER`, `GRAFANA_LOKI_TOKEN`                 |
| **Grafana Cloud OTLP** | Gauge metrics for each run, over OTLP/HTTP JSON        | `GRAFANA_OTLP_URL`, `GRAFANA_OTLP_USER`, `GRAFANA_OTLP_TOKEN`                 |

Every log line and metric carries `version` and `instance_id`, so one Grafana stack can serve several instances. Both Workers ship logs, told apart by the Loki `service` label (`sync`, `dashboard`); the dashboard Worker's lines are an audit trail of sign-ins, recovery, backups and edits. `fluxtube_build_info` reports the release each Worker runs, and an alert fires when the sync and dashboard Workers of one instance report different releases. [`docs/observability.md`](./docs/observability.md) has LogQL and PromQL recipes and the metric reference. The dashboards and alert rules are in `docs/grafana/`.

## CI

| Workflow              | Runs on                                 | Does                                                                          |
| --------------------- | --------------------------------------- | ----------------------------------------------------------------------------- |
| `pr-checks.yml`       | PR                                      | `pnpm docs:check`, Prettier check, typecheck, lint, test, build, `pnpm audit` |
| `terraform-check.yml` | PR touching `infrastructure/terraform/` | `terraform fmt -check`, `validate` and the module's tests, no credentials     |
| `release-please.yml`  | push to `main`                          | Maintains the release PR; on a release, fires the deploy dispatch             |
| `notify-deploy.yml`   | manual, with a tag                      | Re-sends the deploy dispatch for an existing release                          |

CI holds no credentials beyond the dispatch token.

## Repo layout

```
.
├── workers/
│   ├── sync/                    # cron-driven sync Worker; migrations/ holds the D1 schema
│   └── dashboard/               # HTTP API Worker: Hono, WebAuthn, R2 backups
├── dashboard/                   # Astro PWA, served by Pages, calling the dashboard Worker
├── site/                        # marketing site (Astro)
├── infrastructure/terraform/    # module + production environment (partial backend)
├── docs/                        # architecture, setup, observability, encryption keychain
│   └── grafana/                 # dashboards and alert rules as JSON
├── scripts/                     # sync-grafana.ts, docs-check.sh
└── .github/workflows/           # see CI
```

## Contributing

PRs are welcome. Use Conventional Commit titles; see [Releases](#releases).

## License

MIT. See [`LICENSE`](./LICENSE).

The site and dashboard self-host their typefaces, Fraunces and IBM Plex Mono, from the pinned `@fontsource` packages. Both are under the SIL Open Font License 1.1. Each package's licence text is in `site/public/fonts/` and `dashboard/public/fonts/` and is served next to the fonts. Neither surface loads anything from a third-party origin, and both CSPs allow fonts from `'self'` only.

## Security

See [`SECURITY.md`](./SECURITY.md) for the vulnerability disclosure policy.
