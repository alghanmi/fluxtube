terraform {
  required_version = ">= 1.10" # use_lockfile in the S3 backend needs 1.10+

  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      # The committed .terraform.lock.hcl pins the exact version. Bump it only
      # after a plan succeeds against a real deployment: CI's validate can't
      # catch a refresh failure, which is how a broken bump (#192) got merged.
      version = "~> 5.30"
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

  # Optional custom domain for the sync Worker
  sync_subdomain     = var.sync_subdomain
  cloudflare_zone_id = var.cloudflare_zone_id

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

output "sync_domain" {
  value = module.fluxtube.sync_domain
}

output "sync_workers_dev" {
  value = module.fluxtube.sync_workers_dev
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
