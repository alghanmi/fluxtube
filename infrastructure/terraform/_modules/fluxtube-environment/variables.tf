variable "cloudflare_account_id" {
  description = "Cloudflare account ID that owns the Workers, D1, R2, and Pages resources."
  type        = string
}

# ── Multi-instance identity (Phase 7) ────────────────────────────────────────
#
# `instance_id` becomes the prefix for every resource name. One Cloudflare
# account can host N independent FluxTube instances by supplying different
# `instance_id` values from different Terraform states. The value also lands
# in the backup payloads (`instance_id` field) so a cross-instance restore
# is disambiguable.

variable "instance_id" {
  description = "Multi-instance identifier — becomes the prefix for every resource name (e.g. \"example\" → \"fluxtube-example-sync\")."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9-]+$", var.instance_id)) && length(var.instance_id) <= 32
    error_message = "instance_id must match ^[a-z0-9-]+$ and be at most 32 characters."
  }
}

variable "dashboard_domain" {
  description = "Public hostname the dashboard PWA is served from (e.g. \"fluxtube.example.com\"). Used as the WebAuthn relying-party ID + as the OAuth callback host."
  type        = string
}

variable "history_window" {
  description = "Maximum number of mapping snapshots kept in mapping_history. UI setting default; users can bump it per instance."
  type        = number
  default     = 10

  validation {
    condition     = var.history_window >= 1 && var.history_window <= 100
    error_message = "history_window must be between 1 and 100."
  }
}

# ── Sync worker (v0 config, retained during dual-mode overlap) ───────────────

variable "miniflux_url" {
  description = "Miniflux instance base URL, no trailing slash. Only read while the sync worker is in env-managed mode (before Phase 9 cutover flips the D1_MANAGED flag)."
  type        = string
  default     = ""
}

variable "category_playlist_mapping" {
  description = "JSON-encoded array of {category, playlist_id} entries. Only read in env-managed mode."
  type        = string
  default     = "[]"
}

variable "sync_log_level" {
  description = "One of: debug, info, warn, error."
  type        = string
  default     = "info"

  validation {
    condition     = contains(["debug", "info", "warn", "error"], var.sync_log_level)
    error_message = "sync_log_level must be one of: debug, info, warn, error."
  }
}

variable "pass2_every_n_runs" {
  description = "Scheduled sync runs include Pass 2 (removal detection) only on every Nth cron slot. 1 = every run. The default 4, on the default */30 schedule, notices a video you remove within 2 hours and saves about three quarters of Pass 2's list quota. Needs a \"*/M * * * *\" cron_schedule; any other schedule runs Pass 2 every run. Manual POST /sync always runs Pass 2."
  type        = number
  default     = 4

  validation {
    condition     = var.pass2_every_n_runs >= 1 && var.pass2_every_n_runs <= 48 && floor(var.pass2_every_n_runs) == var.pass2_every_n_runs
    error_message = "pass2_every_n_runs must be an integer between 1 and 48."
  }
}

variable "external_request_limit" {
  description = "External requests one sync run may make: a Cloudflare plan limit, 50 on Workers Free and 10000 by default on Workers Paid. A run close to it leaves the remaining videos for the next run. Raise it only if the account's Workers plan allows more."
  type        = number
  default     = 50

  validation {
    condition     = var.external_request_limit >= 20 && floor(var.external_request_limit) == var.external_request_limit
    error_message = "external_request_limit must be an integer of at least 20."
  }
}

variable "heartbeat_url" {
  description = "Deprecated: prefer the HEARTBEAT_URL Worker secret. A value here becomes a plain_text binding, stored in Terraform state; a ping URL is a credential. Healthchecks.io base URL — no trailing slash, no /fail suffix. Empty disables heartbeats."
  type        = string
  default     = ""
}

variable "heartbeat_url_auth" {
  description = "Deprecated: prefer the HEARTBEAT_URL_AUTH Worker secret. A value here becomes a plain_text binding, stored in Terraform state; a ping URL is a credential. Healthchecks.io base URL pinged on invalid_grant FatalError. Empty = no auth-specific alert."
  type        = string
  default     = ""
}

variable "heartbeat_url_quota" {
  description = "Deprecated: prefer the HEARTBEAT_URL_QUOTA Worker secret. A value here becomes a plain_text binding, stored in Terraform state; a ping URL is a credential. Healthchecks.io base URL pinged on quota_exhausted FatalError. Empty = no quota-specific alert."
  type        = string
  default     = ""
}

variable "cron_schedule" {
  description = "Cron expression for the sync Worker's scheduled handler."
  type        = string
  default     = "*/30 * * * *"
}

variable "cron_enabled" {
  description = "Whether to create the sync Worker's cron trigger."
  type        = bool
  default     = true
}

# ── Dashboard worker (Phase 7 additions) ─────────────────────────────────────

variable "dashboard_cron_schedule" {
  description = "Cron expression for the dashboard Worker's nightly backup scheduled handler."
  type        = string
  default     = "15 4 * * *"
}

variable "dashboard_cron_enabled" {
  description = "Whether to create the dashboard Worker's cron trigger."
  type        = bool
  default     = true
}

variable "backup_retention_days" {
  description = "R2 lifecycle rule — delete backup objects older than this many days."
  type        = number
  default     = 120
}

# ── Worker secrets — NOT Terraform-managed ──────────────────────────────────
#
# SESSION_SIGNING_KEY, D1_KEYCHAIN, MANUAL_TRIGGER_TOKEN,
# YOUTUBE_CLIENT_ID/SECRET, GRAFANA_LOKI_TOKEN, GRAFANA_OTLP_TOKEN,
# MINIFLUX_API_TOKEN, YOUTUBE_REFRESH_TOKEN — are set on both running
# Workers with `wrangler secret put --name <worker>`, by whatever
# secrets tooling the operator uses. This module deliberately does
# NOT accept them as variables — Terraform's role stops at the D1 /
# R2 / KV / service bindings; the secret_text lifecycle is single-
# owned by wrangler.
#
# Trade-off documented, not just "removed": Terraform-owned
# secret_text bindings would put the value under Terraform state (so
# `terraform plan` shows drift if wrangler clobbers it), which is a
# real property. The counter-argument that wins for FluxTube: the
# interaction between `wrangler deploy` and Terraform-set secrets
# isn't crisp in Cloudflare's docs, and the operator's mental model
# stays simpler with one channel (wrangler) owning secrets end-to-end.

# ── Observability (unchanged from v0) ────────────────────────────────────────

variable "grafana_loki_url" {
  description = "Grafana Cloud Loki base URL (e.g. https://logs-prod-<n>.grafana.net). Empty disables log shipping."
  type        = string
  default     = ""
}

variable "grafana_loki_user" {
  description = "Grafana Cloud user ID (numeric). Empty disables log shipping."
  type        = string
  default     = ""
}

variable "grafana_otlp_url" {
  description = "Grafana Cloud OTLP/HTTP base URL (My Account → OpenTelemetry tile). Empty disables metrics shipping."
  type        = string
  default     = ""
}

variable "grafana_otlp_user" {
  description = "Grafana Cloud numeric user ID for OTLP metrics. Empty disables shipping."
  type        = string
  default     = ""
}
