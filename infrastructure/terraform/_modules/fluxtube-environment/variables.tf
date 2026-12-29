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

variable "sync_subdomain" {
  description = "Optional name for the sync Worker's operator endpoints, without the zone (e.g. \"fluxtube-sync\" → \"fluxtube-sync.example.com\"). Replaces the workers.dev address. Empty = workers.dev."
  type        = string
  default     = ""

  validation {
    condition     = var.sync_subdomain == "" || can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.sync_subdomain))
    error_message = "sync_subdomain must be a single lowercase DNS label with no dots. The zone name is added for you."
  }

  validation {
    condition     = var.sync_subdomain == "" || var.cloudflare_zone_id != ""
    error_message = "sync_subdomain needs cloudflare_zone_id, the zone to create the hostname in."
  }
}

variable "cloudflare_zone_id" {
  description = "Zone for sync_subdomain. The zone's name is read from Cloudflare. Unused while sync_subdomain is empty."
  type        = string
  default     = ""

  validation {
    condition     = var.cloudflare_zone_id == "" || can(regex("^[0-9a-f]{32}$", var.cloudflare_zone_id))
    error_message = "cloudflare_zone_id must be the 32-character hex zone ID, not the zone's name."
  }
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
