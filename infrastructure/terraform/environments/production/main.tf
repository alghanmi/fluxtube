terraform {
  required_version = ">= 1.10" # use_lockfile in the S3 backend needs 1.10+

  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      # 5.25.0 and 5.26.0 can't refresh a wrangler-deployed
      # cloudflare_workers_script: "main script part "worker.js" is missing
      # from multipart response". 5.25.0 changed how the resource reads the
      # multipart upload; it now looks for the part named by main_module (our
      # placeholder, worker.js), but wrangler uploads the real bundle under its
      # own name. Capped below 5.25.0 until a release fixes it (#197).
      #
      # The Workers are now `cloudflare_worker`, which doesn't read the bundle, so
      # the cap can go once a plan on a newer version comes back clean. State from
      # an older release still holds the old resource until it is migrated (see
      # the README's upgrade section).
      #
      # The committed .terraform.lock.hcl pins 5.24.0, the last version proven
      # against live state. Bump it only after a plan succeeds against a
      # real deployment: CI's validate can't catch a refresh
      # failure, which is how the 5.25.0 bump (#192) got merged.
      version = "~> 5.21, < 5.25.0"
    }
  }

  # Partial backend: every identifying value (`bucket`, `key`, `endpoints`) is
  # supplied at `terraform init` time via -backend-config flags (see
  # backend.hcl.example), so no real value lives in this repo.
  backend "s3" {
    use_lockfile                = true
    region                      = "auto"
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
    use_path_style              = true
  }
}

provider "cloudflare" {
  api_token = var.cloudflare_api_token
}

module "fluxtube" {
  source = "../../_modules/fluxtube-environment"

  cloudflare_account_id = var.cloudflare_account_id

  # Multi-instance identity
  instance_id      = var.instance_id
  dashboard_domain = var.dashboard_domain
  history_window   = var.history_window

  # Sync Worker
  cron_schedule = var.cron_schedule
  cron_enabled  = var.cron_enabled

  # Dashboard worker
  dashboard_cron_schedule = var.dashboard_cron_schedule
  dashboard_cron_enabled  = var.dashboard_cron_enabled
  backup_retention_days   = var.backup_retention_days
}

output "instance_id" {
  value = module.fluxtube.instance_id
}

output "prefix" {
  value = module.fluxtube.prefix
}

output "sync_worker_name" {
  value = module.fluxtube.sync_worker_name
}

output "dashboard_worker_name" {
  value = module.fluxtube.dashboard_worker_name
}

output "d1_database_id" {
  value = module.fluxtube.d1_database_id
}

output "d1_database_name" {
  value = module.fluxtube.d1_database_name
}

output "backup_bucket_name" {
  value = module.fluxtube.backup_bucket_name
}

output "pages_project_name" {
  value = module.fluxtube.pages_project_name
}

output "dashboard_domain" {
  value = module.fluxtube.dashboard_domain
}

output "sync_cron_schedule" {
  value = module.fluxtube.sync_cron_schedule
}

output "dashboard_cron_schedule" {
  value = module.fluxtube.dashboard_cron_schedule
}
