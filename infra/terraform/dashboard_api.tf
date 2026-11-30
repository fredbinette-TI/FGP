# ---------------------------------------------------------------------------
# Dashboard API: read-only BigQuery Cloud Run service (FGP-21 / E1)
#
#   dashboard frontend ──▶ Cloud Run Dashboard API ──query──▶ BigQuery views
#                                    │                          (identity_map / person_map)
#                                    └─ runs read-only query jobs under a
#                                       dedicated least-privilege runtime SA
#                                       (dataViewer on the dataset + jobUser)
#
# A SECOND Cloud Run service alongside the pixel gateway, gated on
# var.enable_dashboard_api via `count` so a default apply provisions NOTHING
# here and is byte-for-byte unchanged / unbilled (matches the enable_cloud_armor
# opt-in convention). The IAM grants live in iam.tf (also gated).
#
# FGP-32 / E12 wires a CD path (deploy.yml builds this image) and, when the
# dashboard SPA is enabled, fronts this service behind the SHARED external HTTPS
# LB (dashboard.tf) for a same-origin `/api/...`. Enabling the dashboard implies
# this service (local.dashboard_api_enabled) so the LB's /api backend exists.
# An apply with the API enabled but no built image uses var.dashboard_api_image,
# which defaults to the public Cloud Run hello placeholder, so it still succeeds.
# ---------------------------------------------------------------------------

locals {
  # The Dashboard API is provisioned when enabled directly OR when the dashboard
  # SPA is enabled: the shared LB (dashboard.tf) needs an /api backend, which
  # needs this service. So enable_dashboard IMPLIES the API.
  dashboard_api_enabled = var.enable_dashboard_api || var.enable_dashboard
}

# Dedicated least-privilege runtime identity for the Dashboard API (never the
# default compute SA). Granted ONLY read roles in iam.tf.
resource "google_service_account" "dashboard_api" {
  count = local.dashboard_api_enabled ? 1 : 0

  project      = var.project_id
  account_id   = "${var.dashboard_api_service}-run"
  display_name = "FGP Dashboard API runtime SA (${var.dashboard_api_service})"
}

resource "google_cloud_run_v2_service" "dashboard_api" {
  count = local.dashboard_api_enabled ? 1 : 0

  project  = var.project_id
  name     = var.dashboard_api_service
  location = var.region
  labels   = local.common_labels

  # When fronted by the shared LB (dashboard on), lock ingress to internal+LB so
  # the API is reachable ONLY through the same-origin front door (optionally
  # IAP-protected). Standalone (API enabled without the LB) keeps the default
  # all-ingress so the existing dashboard_api_allow_unauthenticated path works.
  ingress = var.enable_dashboard ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : "INGRESS_TRAFFIC_ALL"

  template {
    service_account = google_service_account.dashboard_api[0].email

    scaling {
      min_instance_count = var.dashboard_api_min_instances
      max_instance_count = var.dashboard_api_max_instances
    }

    containers {
      image = var.dashboard_api_image

      # Project is resolved implicitly via ADC / the metadata server on Cloud
      # Run, so no GCP_PROJECT_ID is injected here.

      # Dataset + job location the read endpoints query. Location MUST match the
      # dataset's location or every job errors.
      env {
        name  = "FGP_DATASET"
        value = google_bigquery_dataset.fgp.dataset_id
      }
      env {
        name  = "FGP_BQ_LOCATION"
        value = var.location
      }

      # Hard per-job cost cap so a runaway scan is killed rather than billed.
      env {
        name  = "FGP_MAX_BYTES_BILLED"
        value = tostring(var.dashboard_api_max_bytes_billed)
      }

      # Rollup table names (FGP-22). Kept in sync with the IaC table-name vars so
      # the /api/cross-site/summary endpoint reads the right table. These are the
      # names only — the rollups themselves are provisioned by rollups.tf and
      # gated on enable_rollups; the endpoint degrades to 502 if they are absent.
      env {
        name  = "FGP_ROLLUP_IDENTITY_TABLE"
        value = var.rollup_identity_table
      }
      env {
        name  = "FGP_ROLLUP_CROSS_SITE_TABLE"
        value = var.rollup_cross_site_table
      }

      # CORS allowlist for the dashboard frontend. Empty (the default) DENIES
      # cross-origin reads — this is not a public endpoint.
      env {
        name  = "FGP_CORS_ALLOWED_ORIGINS"
        value = join(",", var.dashboard_api_cors_allowed_origins)
      }
    }
  }

  # Enable the Cloud Run API before deploying. Whole-resource depends_on stays
  # valid when enable_services yields an empty set.
  depends_on = [google_project_service.apis]
}

# Optional public invoker for STANDALONE use (API enabled without the shared LB).
# Default OFF (var.dashboard_api_allow_unauthenticated = false). When the API is
# behind the LB (var.enable_dashboard), invoker is instead granted to allUsers
# (LB, no IAP) or the IAP SA (LB + IAP) — see dashboard.tf / iap.tf — so this
# standalone allUsers grant is suppressed to avoid an IAP auth bypass.
resource "google_cloud_run_v2_service_iam_member" "dashboard_api_public" {
  count = local.dashboard_api_enabled && var.dashboard_api_allow_unauthenticated && !var.enable_dashboard ? 1 : 0

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.dashboard_api[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}
