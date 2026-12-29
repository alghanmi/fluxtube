variable "cloudflare_api_token" {
  description = "Cloudflare API token scoped to Workers, D1, R2, and Pages, plus Workers Routes on the zone when sync_subdomain is set. Sourced from CLOUDFLARE_API_TOKEN secret."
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

# ── Sync Worker ──────────────────────────────────────────────────────────────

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

variable "sync_subdomain" {
  description = "Optional single-label name for the sync Worker's operator endpoints, without the zone. Replaces the workers.dev address. Empty = workers.dev."
  type        = string
  default     = ""
}

variable "cloudflare_zone_id" {
  description = "Zone for sync_subdomain. Unused while that is empty."
  type        = string
  default     = ""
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

# Worker vars and secrets are not Terraform inputs: see the module's variables.tf.
