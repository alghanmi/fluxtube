# The optional custom domain for the sync Worker. Runs offline: the provider is
# mocked, so no credentials and no real account are involved.

mock_provider "cloudflare" {
  mock_data "cloudflare_zone" {
    defaults = {
      name = "example.com"
    }
  }
}

variables {
  cloudflare_account_id = "0123456789abcdef0123456789abcdef"
  instance_id           = "test"
  dashboard_domain      = "fluxtube.example.com"
}

run "off_by_default" {
  assert {
    condition     = output.sync_domain == null && length(cloudflare_workers_custom_domain.sync) == 0 && length(data.cloudflare_zone.sync) == 0
    error_message = "No custom domain may exist unless sync_subdomain is set."
  }

  assert {
    condition     = output.sync_workers_dev
    error_message = "Without a custom domain, workers.dev is the only way to reach POST /sync and GET /audit."
  }
}

run "a_zone_id_alone_changes_nothing" {
  variables {
    cloudflare_zone_id = "fedcba9876543210fedcba9876543210"
  }

  assert {
    condition     = output.sync_domain == null
    error_message = "cloudflare_zone_id must have no effect without sync_subdomain."
  }
}

run "hostname_uses_the_zone_name_from_cloudflare" {
  variables {
    sync_subdomain     = "fluxtube-sync"
    cloudflare_zone_id = "fedcba9876543210fedcba9876543210"
  }

  assert {
    condition     = output.sync_domain == "fluxtube-sync.example.com"
    error_message = "The hostname must be sync_subdomain plus the zone's own name."
  }

  assert {
    condition     = cloudflare_workers_custom_domain.sync[0].service == cloudflare_worker.sync.name
    error_message = "The hostname must point at the sync Worker."
  }

  assert {
    condition     = !output.sync_workers_dev && !cloudflare_worker.sync.subdomain.previews_enabled
    error_message = "workers.dev must be off once the custom domain serves the endpoints."
  }
}

run "rejects_the_dashboard_hostname" {
  command = plan

  variables {
    sync_subdomain     = "fluxtube"
    cloudflare_zone_id = "fedcba9876543210fedcba9876543210"
  }

  expect_failures = [cloudflare_workers_custom_domain.sync]
}

run "rejects_a_dotted_name" {
  command = plan

  variables {
    sync_subdomain     = "sync.fluxtube"
    cloudflare_zone_id = "fedcba9876543210fedcba9876543210"
  }

  expect_failures = [var.sync_subdomain]
}

run "rejects_a_name_without_a_zone" {
  command = plan

  variables {
    sync_subdomain = "fluxtube-sync"
  }

  expect_failures = [var.sync_subdomain]
}

run "rejects_a_zone_name_as_the_id" {
  command = plan

  variables {
    cloudflare_zone_id = "example.com"
  }

  expect_failures = [var.cloudflare_zone_id]
}
