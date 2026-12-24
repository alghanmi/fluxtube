# ── The dashboard Worker ────────────────────────────────────────────────────
#
# Same ownership split as the sync Worker (see worker_sync.tf). What it expects
# at deploy time, none of it set here:
#   - From workers/dashboard/wrangler.toml, filled in from the outputs of this
#     module just before `wrangler deploy`:
#       DB       the D1 database it shares with the sync Worker
#       BACKUPS  the R2 bucket declared in r2.tf
#       SYNC     service binding to the sync Worker, so "Sync now" doesn't go
#                through the public internet
#   - Plain-text vars: `wrangler deploy --var`. RP_ID must equal
#     `dashboard_domain`. README lists the rest.
#   - Secrets: `wrangler secret put --name <worker>`.
resource "cloudflare_worker" "dashboard" {
  account_id = var.cloudflare_account_id
  name       = local.dashboard_worker_name
  logpush    = false

  # Must match [observability] in workers/dashboard/wrangler.toml field for field:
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

  # No public URL: the PWA reaches this Worker through the Pages service
  # binding only. Matches workers_dev / preview_urls in wrangler.toml.
  subdomain = {
    enabled          = false
    previews_enabled = false
  }
}

# Terraform used to manage this Worker as a `cloudflare_workers_script`, which
# carries the code and so broke whenever wrangler replaced it (#197). This drops
# the old resource from state and leaves the live Worker alone. Never remove
# `destroy = false`: without it the Worker and its secrets are deleted.
removed {
  from = cloudflare_workers_script.dashboard

  lifecycle {
    destroy = false
  }
}

# ── Dashboard cron trigger (nightly backup) ─────────────────────────────────
#
# Fires the dashboard Worker's `scheduled` handler which calls generateBackup().
# Offset from the sync worker's `*/30 * * * *` schedule to avoid CPU
# contention on tick boundaries.
resource "cloudflare_workers_cron_trigger" "dashboard" {
  account_id  = var.cloudflare_account_id
  script_name = cloudflare_worker.dashboard.name
  schedules   = var.dashboard_cron_enabled ? [{ cron = var.dashboard_cron_schedule }] : []
}
