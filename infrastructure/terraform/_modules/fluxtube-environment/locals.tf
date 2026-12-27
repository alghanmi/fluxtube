locals {
  # ── Resource-name prefix ──────────────────────────────────────────────────
  #
  # Every Cloudflare resource in this module derives its name from this
  # prefix, so a single Cloudflare account can host N independent instances
  # by supplying different `instance_id` values from different Terraform
  # states. Naming shape:
  #
  #   instance_id = "example"
  #     → prefix                = "fluxtube-example"
  #     → sync worker           = "fluxtube-example-sync"
  #     → dashboard worker      = "fluxtube-example-dashboard"
  #     → d1 database           = "fluxtube-example"
  #     → r2 backup bucket      = "fluxtube-example-backups"
  #     → pages project         = "fluxtube-example-dashboard"
  prefix                = format("fluxtube-%s", var.instance_id)
  sync_worker_name      = format("%s-sync", local.prefix)
  dashboard_worker_name = format("%s-dashboard", local.prefix)
  d1_name               = local.prefix
  backup_bucket_name    = format("%s-backups", local.prefix)
  pages_project_name    = format("%s-dashboard", local.prefix)
}
