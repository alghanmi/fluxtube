# Local development

For contributors and people forking the project. **Deploying your own instance** is covered in [the README](../README.md#deploying-your-own-instance).

## Prerequisites

- **Node.js 22** (or whatever the latest LTS is)
- **pnpm 10+** (`npm install -g pnpm`, or use [Corepack](https://nodejs.org/api/corepack.html))
- **Wrangler** if you want to run a Worker locally. It is a dev dependency of both Workers, so `pnpm exec wrangler` inside `workers/sync` or `workers/dashboard` runs the pinned version after `pnpm install`
- **Terraform 1.10+** if you want to validate / experiment with the IaC (the S3 backend's `use_lockfile` needs it)

## Bootstrap

```sh
git clone https://github.com/alghanmi/fluxtube.git
cd fluxtube
pnpm install
```

That's it for read-only / development. The lockfile is committed; `pnpm install --frozen-lockfile` mirrors what CI runs.

## Running tests

```sh
# Sync Worker tests (vitest with @cloudflare/vitest-plugin)
pnpm --filter @fluxtube/sync test

# Dashboard Worker tests (Hono routes, WebAuthn ceremonies, R2 backup shape)
pnpm --filter @fluxtube/dashboard test

# Dashboard PWA islands (Preact components, under happy-dom)
pnpm --filter @fluxtube/dashboard-web test

# Watch mode
pnpm --filter @fluxtube/sync test:watch

# Full CI parity — all workspaces
pnpm docs:check
pnpm format:check
pnpm typecheck
pnpm lint
pnpm test
pnpm -r build
pnpm audit --audit-level=high
```

The `pr-checks.yml` workflow runs the same steps across every workspace (sync, dashboard Worker, dashboard PWA, site, scripts) on every PR. The Worker tests run Vitest 5 inside workerd through `@cloudflare/vitest-plugin`, against a local D1; `fetch` is stubbed, so no test reaches the network.

## Running a Worker locally

`wrangler dev --remote` runs the Worker in Cloudflare's edge network, hitting your account's resources. Useful for end-to-end testing against real D1 / real Miniflux / real YouTube API. Applies to both `workers/sync` and `workers/dashboard`.

**Important:** both Workers' `wrangler.toml` checked into this repo carry **placeholders** — D1 UUID (both), R2 bucket name and `SYNC` service target (dashboard). For `wrangler dev --remote` to actually connect, you need real IDs from your own account. Two ways:

### Option A — personal `wrangler.local.toml` (recommended)

Make a gitignored copy per Worker with your real values:

```sh
cp workers/sync/wrangler.toml workers/sync/wrangler.local.toml
# edit workers/sync/wrangler.local.toml: replace the 0000 UUID with your D1 ID
echo 'workers/sync/wrangler.local.toml' >> .git/info/exclude

# and separately for the dashboard Worker:
cp workers/dashboard/wrangler.toml workers/dashboard/wrangler.local.toml
# edit: replace the 0000 D1 UUID + the fluxtube-placeholder-* R2 bucket name
echo 'workers/dashboard/wrangler.local.toml' >> .git/info/exclude
```

Then point wrangler at it:

```sh
cd workers/sync
pnpm exec wrangler dev --remote --config wrangler.local.toml
```

### Option B — `--persist-to` for offline state

For testing the sync algorithm without touching real D1, use a local SQLite file:

```sh
cd workers/sync
pnpm exec wrangler dev --persist-to .wrangler/state
# Run migrations against the local DB once:
pnpm exec wrangler d1 migrations apply fluxtube-<instance_id> --local
```

The D1 name at runtime is `fluxtube-<instance_id>` (Terraform composes it from `var.instance_id`). Use the same name locally so migrations land in the right database.

## Local secrets

The Workers read runtime secrets via env at Cloudflare. For local dev, populate `.dev.vars` (gitignored) with whatever you want to set; each Worker has its own example:

```sh
cp workers/sync/.dev.vars.example workers/sync/.dev.vars
# fill in MINIFLUX_API_TOKEN, YOUTUBE_*, etc.
cp workers/dashboard/.dev.vars.example workers/dashboard/.dev.vars
```

Wrangler dev reads `.dev.vars` automatically when running `wrangler dev --remote`.

**Never commit a real `.dev.vars`.** It's already gitignored, but check before you `git add -A`.

## Terraform local validation

```sh
cd infrastructure/terraform/_modules/fluxtube-environment
terraform init -backend=false
terraform validate
terraform test   # the provider is mocked, so no credentials
```

`terraform fmt -check -recursive` from the root keeps formatting consistent. CI enforces both on every PR.

## Conventional Commits

This repo uses [Conventional Commits](https://www.conventionalcommits.org/). release-please reads commit prefixes and proposes version bumps:

- `feat: ...` → minor bump
- `fix: ...` → patch bump
- `chore:`, `docs:`, `test:`, `ci:`, `refactor:`, `style:` → no bump
- `feat!:` or a `BREAKING CHANGE:` footer → major bump (FluxTube is on 1.x; `bump-minor-pre-major` was retired at 1.0.0)

Examples of good commit messages:

```
feat(sync): handle YouTube /live URLs in extractVideo
fix(sync): preserve playlist cache between Pass 1 and Pass 2
chore(deps): bump @cloudflare/vitest-plugin from 1.9.0 to 1.10.0
docs: clarify the skip_shorts behavior in the README
```

## Submitting changes

Standard GitHub flow: fork, branch, PR. CI runs the checks above on every PR via `pr-checks.yml`. For Terraform changes, `terraform-check.yml` runs `fmt -check`, `validate` and `terraform test`.

PRs that touch:

- `workers/**` or `dashboard/**` → must keep tests green; new features need new tests
- `infrastructure/terraform/**` → must pass `terraform fmt -check -recursive`, `validate` and `terraform test`
- `docs/grafana/**` → JSON files are pushed to Grafana on the next release; validate locally with `jq empty` before pushing

See [`CLAUDE.md`](../CLAUDE.md) for code conventions and the deeper architecture.
