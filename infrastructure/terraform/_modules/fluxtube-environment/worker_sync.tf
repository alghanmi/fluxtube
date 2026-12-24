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

  # Matches workers_dev / preview_urls in wrangler.toml. The provider's default
  # is enabled = false, which would take POST /sync and GET /audit offline.
  subdomain = {
    enabled          = true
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
