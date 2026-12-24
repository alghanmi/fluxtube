variable "cloudflare_api_token" {
  description = "Cloudflare API token scoped to Workers, D1, R2, and Pages. Sourced from CLOUDFLARE_API_TOKEN secret."
  type        = string
  sensitive   = true
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID. Sourced from CF_ACCOUNT_ID secret."
  type        = string
}

# ── Multi-instance identity (Phase 7) ────────────────────────────────────────

variable "instance_id" {
  description = "Multi-instance identifier — becomes the prefix for every resource name."
  type        = string
}

variable "dashboard_domain" {
  description = "Public hostname the dashboard PWA is served from."
  type        = string
}

variable "history_window" {
  description = "Default max mapping snapshots kept in mapping_history."
  type        = number
  default     = 10
}

# ── Sync worker (env-managed mode, retained during dual-mode overlap) ────────

variable "miniflux_url" {
  description = "Miniflux instance base URL — no trailing slash. Only read in env-managed mode."
  type        = string
  default     = ""
}

variable "category_playlist_mapping" {
  description = "JSON-encoded array of {category, playlist_id} entries. Only read in env-managed mode."
  type        = string
  default     = "[]"
}

variable "sync_log_level" {
  description = "Worker log level: debug, info, warn, or error."
  type        = string
  default     = "info"
}

variable "pass2_every_n_runs" {
  description = "Scheduled sync runs include Pass 2 (removal detection) only on every Nth cron slot. 1 = every run; the default 4 on */30 = removals noticed within 2 hours."
  type        = number
  default     = 4
}

variable "external_request_limit" {
  description = "External requests one sync run may make: a Cloudflare plan limit, 50 on Workers Free and 10000 by default on Workers Paid. A run close to it leaves the remaining videos for the next run. Raise it only if the account's Workers plan allows more."
  type        = number
  default     = 50
}

variable "heartbeat_url" {
  description = "Deprecated: set the matching HEARTBEAT_URL* Worker secret instead; a value here is stored in Terraform state. Healthchecks.io ping base URL — no trailing slash, no /fail suffix. Empty disables heartbeats."
  type        = string
  default     = ""
}

variable "heartbeat_url_auth" {
  description = "Deprecated: set the matching HEARTBEAT_URL* Worker secret instead; a value here is stored in Terraform state. Healthchecks.io ping URL for invalid_grant FatalError. Empty disables auth-specific alert."
  type        = string
  default     = ""
}

variable "heartbeat_url_quota" {
  description = "Deprecated: set the matching HEARTBEAT_URL* Worker secret instead; a value here is stored in Terraform state. Healthchecks.io ping URL for quota_exhausted FatalError. Empty disables quota-specific alert."
  type        = string
  default     = ""
}

variable "cron_schedule" {
  description = "Cron schedule for the sync Worker's scheduled handler."
  type        = string
  default     = "*/30 * * * *"
}

variable "cron_enabled" {
  description = "Whether to create the sync Worker's cron trigger."
  type        = bool
  default     = true
}

# ── Dashboard worker (Phase 7) ───────────────────────────────────────────────

variable "dashboard_cron_schedule" {
  description = "Cron schedule for the dashboard Worker's nightly backup."
  type        = string
  default     = "15 4 * * *"
}

variable "dashboard_cron_enabled" {
  description = "Whether to create the dashboard Worker's cron trigger."
  type        = bool
  default     = true
}

variable "backup_retention_days" {
  description = "R2 lifecycle rule — delete backups older than this many days."
  type        = number
  default     = 120
}

# ── Worker secrets ──────────────────────────────────────────────────────────
#
# All Worker runtime secrets are set on both Workers with
# `wrangler secret put --name <worker>`. Terraform's role stops at the D1/R2/KV/
# service bindings — see the module's variables.tf for the full rationale.

# ── Observability ───────────────────────────────────────────────────────────

variable "grafana_loki_url" {
  description = "Grafana Cloud Loki base URL. Empty disables log shipping."
  type        = string
  default     = ""
}

variable "grafana_loki_user" {
  description = "Grafana Cloud user ID (numeric). Empty disables log shipping."
  type        = string
  default     = ""
}

variable "grafana_otlp_url" {
  description = "Grafana Cloud OTLP/HTTP base URL. Empty disables metrics shipping."
  type        = string
  default     = ""
}

variable "grafana_otlp_user" {
  description = "Grafana Cloud user ID (numeric) for OTLP metrics. Empty disables shipping."
  type        = string
  default     = ""
}
