# ── The sync Worker ─────────────────────────────────────────────────────────
#
# Ownership split:
#   - Terraform owns the Worker itself: its name, observability and workers.dev
#     settings, and the cron trigger below.
#   - wrangler owns everything uploaded with the code: the bundle,
#     compatibility settings, bindings, plain-text vars and secrets.
#
# What the Worker expects at deploy time, none of it set here:
#   - DB (D1): workers/sync/wrangler.toml, filled in from the outputs of this
#     module just before `wrangler deploy`.
#   - Plain-text vars: `wrangler deploy --var`. README lists them.
#   - Secrets: `wrangler secret put --name <worker>`.
resource "cloudflare_worker" "sync" {
  account_id = var.cloudflare_account_id
  name       = local.sync_worker_name
  logpush    = false

  # Must match [observability] in workers/sync/wrangler.toml field for field:
  # an upload resets whatever that file leaves out.
  observability = {
    enabled            = true
    head_sampling_rate = 1
    logs = {
      enabled            = true
      head_sampling_rate = 1
      invocation_logs    = true
      persist            = true
    }
    traces = {
      enabled            = false
      head_sampling_rate = 1
      persist            = true
    }
  }

  # workers.dev serves POST /sync and GET /audit only while there is no custom
  # domain to do it. `wrangler deploy` applies `workers_dev` from wrangler.toml
  # over this, so each deploy writes the `sync_workers_dev` output there first.
  subdomain = {
    enabled          = var.sync_subdomain == ""
    previews_enabled = false
  }
}

# Terraform used to manage this Worker as a `cloudflare_workers_script`, which
# carries the code and so broke whenever wrangler replaced it (#197). This drops
# the old resource from state and leaves the live Worker alone. Never remove
# `destroy = false`: without it the Worker and its secrets are deleted.
removed {
  from = cloudflare_workers_script.sync

  lifecycle {
    destroy = false
  }
}

# ── Cron trigger ────────────────────────────────────────────────────────────
#
# `var.cron_enabled` toggles `schedules` between an empty list and the
# configured cron expression. Empty = "no scheduled invocations" — the
# cron stops firing without destroying the resource.
resource "cloudflare_workers_cron_trigger" "sync" {
  account_id  = var.cloudflare_account_id
  script_name = cloudflare_worker.sync.name
  schedules   = var.cron_enabled ? [{ cron = var.cron_schedule }] : []
}

# ── Custom domain (optional) ────────────────────────────────────────────────
#
# Gives POST /sync and GET /audit a hostname that survives the Worker being
# recreated. Cloudflare makes the DNS record and the certificate itself, so
# neither is declared here. Off while `sync_subdomain` is empty.
#
# wrangler.toml must not declare this hostname under `routes`: with no routes
# there, `wrangler deploy` leaves custom domains alone.
data "cloudflare_zone" "sync" {
  count = var.sync_subdomain == "" ? 0 : 1

  zone_id = var.cloudflare_zone_id
}

resource "cloudflare_workers_custom_domain" "sync" {
  count = var.sync_subdomain == "" ? 0 : 1

  account_id       = var.cloudflare_account_id
  zone_id          = data.cloudflare_zone.sync[0].zone_id
  hostname         = format("%s.%s", var.sync_subdomain, data.cloudflare_zone.sync[0].name)
  service          = cloudflare_worker.sync.name
  enabled          = true
  previews_enabled = false

  lifecycle {
    precondition {
      condition     = format("%s.%s", var.sync_subdomain, data.cloudflare_zone.sync[0].name) != var.dashboard_domain
      error_message = "sync_subdomain resolves to dashboard_domain, which already serves the dashboard. Pick another name."
    }
  }
}
