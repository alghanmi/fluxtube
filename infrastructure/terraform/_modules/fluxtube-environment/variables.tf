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

# ── Sync Worker ──────────────────────────────────────────────────────────────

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

# ── Worker vars and secrets: not Terraform inputs ────────────────────────────
#
# Terraform creates the Workers but never uploads to them, so it has nothing to
# do with what they read at runtime. Plain-text vars go to
# `wrangler deploy --var`, secrets to `wrangler secret put`. That keeps secrets
# out of Terraform state and gives each value one owner. README lists both.
