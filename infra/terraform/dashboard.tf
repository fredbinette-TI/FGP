# ---------------------------------------------------------------------------
# Dashboard SPA + shared same-origin front door (FGP-32 / E12)
#
#   client ──▶ external HTTPS Application LB ──┬─ /api/* ─▶ Dashboard API (Cloud Run)
#                 │  (url-map path matcher)    └─  /*    ─▶ Dashboard SPA (Cloud Run, nginx)
#                 │
#                 └─ optionally IAP-protected (iap.tf) — one Google sign-in in front of BOTH.
#
# ONE external HTTPS LB fronts BOTH Cloud Run backends so the SPA gets its
# expected SAME-ORIGIN `/api/...` (no CORS — dashboard_api_cors_allowed_origins
# stays empty). Both services set ingress to internal+LB-only, so the LB is the
# sole entry point. Mirrors the proven gateway.tf LB pattern.
#
# Everything is gated on var.enable_dashboard via `count`, so a default apply
# provisions NOTHING here and stays byte-for-byte unchanged / unbilled (matches
# the enable_gateway / enable_dashboard_api opt-in convention). Enabling the
# dashboard implies the Dashboard API (local.dashboard_api_enabled) so the /api
# backend exists. When var.dashboard_domain is null the LB is still applyable
# (HTTP :80 only, no managed cert); set a domain for HTTPS (:443) — REQUIRED
# when enable_iap is on.
# ---------------------------------------------------------------------------

locals {
  # HTTPS is only wired when a domain is supplied for the managed certificate
  # (mirrors gateway.tf's gateway_https). IAP requires this to be true — enforced
  # by the enable_iap validation in variables.tf.
  dashboard_https = var.enable_dashboard && var.dashboard_domain != null
}

# Dedicated least-privilege runtime identity for the SPA (never the default
# compute SA). The SPA serves STATIC files only — it gets NO BigQuery or other
# data grants anywhere (unlike the Dashboard API SA).
resource "google_service_account" "dashboard" {
  count = var.enable_dashboard ? 1 : 0

  project      = var.project_id
  account_id   = "${var.dashboard_service}-run"
  display_name = "FGP Dashboard SPA runtime SA (${var.dashboard_service})"
}

# The dashboard SPA (nginx serving the built Vite bundle with a history fallback).
resource "google_cloud_run_v2_service" "dashboard" {
  count = var.enable_dashboard ? 1 : 0

  project  = var.project_id
  name     = var.dashboard_service
  location = var.region
  labels   = local.common_labels

  # Only the load balancer (and internal traffic) may reach the service; direct
  # *.run.app ingress is refused so the LB (optionally IAP-protected) is the
  # single front door.
  ingress = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"

  template {
    service_account = google_service_account.dashboard[0].email

    scaling {
      min_instance_count = var.dashboard_min_instances
      max_instance_count = var.dashboard_max_instances
    }

    containers {
      image = var.dashboard_image

      # The SPA is a static nginx image; it takes no config beyond $PORT (which
      # Cloud Run injects and nginx.conf listens on). It calls the API at the
      # same origin `/api/...`, routed by the LB below.
    }
  }

  depends_on = [google_project_service.apis]
}

# Serverless NEG that fronts the SPA Cloud Run service for the LB backend.
resource "google_compute_region_network_endpoint_group" "dashboard" {
  count = var.enable_dashboard ? 1 : 0

  project               = var.project_id
  name                  = "${var.dashboard_service}-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = google_cloud_run_v2_service.dashboard[0].name
  }

  # Compute API gate for the whole LB chain (backends/url-map/proxies/forwarding
  # rules transitively depend on this NEG and the global address below).
  depends_on = [google_project_service.apis]
}

# Serverless NEG that fronts the Dashboard API Cloud Run service. The API
# service is provisioned by dashboard_api.tf and is guaranteed to exist here
# because enable_dashboard implies local.dashboard_api_enabled.
resource "google_compute_region_network_endpoint_group" "dashboard_api" {
  count = var.enable_dashboard ? 1 : 0

  project               = var.project_id
  name                  = "${var.dashboard_api_service}-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = google_cloud_run_v2_service.dashboard_api[0].name
  }

  depends_on = [google_project_service.apis]
}

# Backend service for the SPA (the LB default route). No Cloud CDN: an
# IAP-protected origin must not be edge-cached, and the SPA is tiny.
resource "google_compute_backend_service" "dashboard" {
  count = var.enable_dashboard ? 1 : 0

  project               = var.project_id
  name                  = "${var.dashboard_service}-backend"
  load_balancing_scheme = "EXTERNAL_MANAGED"

  backend {
    group = google_compute_region_network_endpoint_group.dashboard[0].id
  }

  # Identity-Aware Proxy on the backend (not directly on Cloud Run), consistent
  # with the repo's LB pattern. Null/absent when enable_iap is off. Client
  # id/secret come from iap.tf (either a created client or existing vars).
  dynamic "iap" {
    for_each = local.iap_enabled ? [1] : []
    content {
      enabled              = true
      oauth2_client_id     = local.iap_oauth_client_id
      oauth2_client_secret = local.iap_oauth_client_secret
    }
  }

  # IAP mandates HTTPS — an HTTP-only LB cannot carry the IAP session. Fail the
  # plan here (this backend exists exactly when the dashboard, and thus IAP, is
  # on) rather than provisioning a broken/locked-out front door. A precondition
  # (TF 1.2+) avoids the TF 1.9+ cross-variable `validation` requirement.
  lifecycle {
    precondition {
      condition     = !var.enable_iap || var.dashboard_domain != null
      error_message = "enable_iap requires dashboard_domain (IAP mandates HTTPS + a managed certificate)."
    }
  }
}

# Backend service for the Dashboard API (the LB /api/* route).
resource "google_compute_backend_service" "dashboard_api" {
  count = var.enable_dashboard ? 1 : 0

  project               = var.project_id
  name                  = "${var.dashboard_api_service}-backend"
  load_balancing_scheme = "EXTERNAL_MANAGED"

  backend {
    group = google_compute_region_network_endpoint_group.dashboard_api[0].id
  }

  dynamic "iap" {
    for_each = local.iap_enabled ? [1] : []
    content {
      enabled              = true
      oauth2_client_id     = local.iap_oauth_client_id
      oauth2_client_secret = local.iap_oauth_client_secret
    }
  }
}

# Public invoker for the SPA when the LB fronts it WITHOUT IAP — the LB is then
# the open front door (a deliberately open dashboard; enable_iap to gate it).
# Mutually exclusive with the IAP-SA invoker in iap.tf, so the front door always
# fails CLOSED (never both allUsers and IAP at once).
resource "google_cloud_run_v2_service_iam_member" "dashboard_public" {
  count = var.enable_dashboard && !var.enable_iap ? 1 : 0

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.dashboard[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# Public invoker for the Dashboard API when fronted by the LB WITHOUT IAP, so
# LB→Cloud Run traffic is authorized. With IAP on, the IAP SA gets invoker
# instead (iap.tf) and allUsers is never granted here.
resource "google_cloud_run_v2_service_iam_member" "dashboard_api_lb_public" {
  count = var.enable_dashboard && !var.enable_iap ? 1 : 0

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.dashboard_api[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# Static global anycast IP the forwarding rules bind to (the LB address).
resource "google_compute_global_address" "dashboard" {
  count = var.enable_dashboard ? 1 : 0

  project = var.project_id
  name    = "${var.dashboard_service}-ip"
  labels  = local.common_labels

  depends_on = [google_project_service.apis]
}

# Routing url-map: /api and /api/* -> the API backend, everything else -> the SPA.
resource "google_compute_url_map" "dashboard" {
  count = var.enable_dashboard ? 1 : 0

  project         = var.project_id
  name            = "${var.dashboard_service}-urlmap"
  default_service = google_compute_backend_service.dashboard[0].id

  host_rule {
    hosts        = ["*"]
    path_matcher = "front-door"
  }

  path_matcher {
    name            = "front-door"
    default_service = google_compute_backend_service.dashboard[0].id

    path_rule {
      paths   = ["/api", "/api/*"]
      service = google_compute_backend_service.dashboard_api[0].id
    }
  }
}

# When a domain is set, :80 permanently redirects to HTTPS instead of serving.
resource "google_compute_url_map" "dashboard_redirect" {
  count = local.dashboard_https ? 1 : 0

  project = var.project_id
  name    = "${var.dashboard_service}-redirect"

  default_url_redirect {
    https_redirect         = true
    redirect_response_code = "MOVED_PERMANENTLY_DEFAULT"
    strip_query            = false
  }

  depends_on = [google_project_service.apis]
}

# Managed SSL certificate — gated on a domain. Stays PROVISIONING (~up to 60m)
# until a DNS A-record points the domain at google_compute_global_address.
resource "google_compute_managed_ssl_certificate" "dashboard" {
  count = local.dashboard_https ? 1 : 0

  project = var.project_id
  name    = "${var.dashboard_service}-cert"

  managed {
    domains = [var.dashboard_domain]
  }

  depends_on = [google_project_service.apis]
}

# HTTP proxy: serves the front door directly when there is no domain, or
# redirects to HTTPS when a domain (and cert) is configured.
resource "google_compute_target_http_proxy" "dashboard" {
  count = var.enable_dashboard ? 1 : 0

  project = var.project_id
  name    = "${var.dashboard_service}-http-proxy"
  url_map = var.dashboard_domain == null ? google_compute_url_map.dashboard[0].id : google_compute_url_map.dashboard_redirect[0].id
}

# HTTPS proxy — domain only.
resource "google_compute_target_https_proxy" "dashboard" {
  count = local.dashboard_https ? 1 : 0

  project          = var.project_id
  name             = "${var.dashboard_service}-https-proxy"
  url_map          = google_compute_url_map.dashboard[0].id
  ssl_certificates = [google_compute_managed_ssl_certificate.dashboard[0].id]
}

# :80 forwarding rule — always present so the LB is addressable without a domain.
resource "google_compute_global_forwarding_rule" "dashboard_http" {
  count = var.enable_dashboard ? 1 : 0

  project               = var.project_id
  name                  = "${var.dashboard_service}-http-fr"
  target                = google_compute_target_http_proxy.dashboard[0].id
  ip_address            = google_compute_global_address.dashboard[0].id
  port_range            = "80"
  load_balancing_scheme = "EXTERNAL_MANAGED"
}

# :443 forwarding rule — domain only.
resource "google_compute_global_forwarding_rule" "dashboard_https" {
  count = local.dashboard_https ? 1 : 0

  project               = var.project_id
  name                  = "${var.dashboard_service}-https-fr"
  target                = google_compute_target_https_proxy.dashboard[0].id
  ip_address            = google_compute_global_address.dashboard[0].id
  port_range            = "443"
  load_balancing_scheme = "EXTERNAL_MANAGED"
}
