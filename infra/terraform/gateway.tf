# ---------------------------------------------------------------------------
# Pixel gateway edge/compute layer (FGP-7)
#
#   client ──▶ global external HTTPS Application LB (+ Cloud CDN)
#                 │  Serverless NEG
#                 ▼
#            Cloud Run gateway  ──publish──▶ Pub/Sub topic (fgp-pixel-events)
#                 │
#                 └─ reads the hashing pepper from Secret Manager (latest version)
#
# The Cloud Run service only accepts traffic from the load balancer
# (ingress = internal + Cloud Load Balancing); the public pixel is exposed by
# granting run.invoker to allUsers (toggle via var.allow_unauthenticated) and
# routed through the LB.
#
# Everything is gated on var.enable_gateway via `count`, so warehouse-only
# users pay for none of the billable edge resources (global LB, static IP, CDN).
# When var.domain is null the LB is still applyable — it exposes an HTTP (:80)
# forwarding rule and skips the managed cert (which needs a DNS A-record and
# stays PROVISIONING until one exists). Set var.domain to enable HTTPS (:443)
# with an :80 → :443 redirect.
# ---------------------------------------------------------------------------

locals {
  # HTTPS is only wired when a domain is supplied for the managed certificate.
  gateway_https = var.enable_gateway && var.domain != null
}

# Dedicated least-privilege runtime identity for the gateway (never the default
# compute SA). Granted secretAccessor + pubsub.publisher in iam.tf.
resource "google_service_account" "gateway" {
  count = var.enable_gateway ? 1 : 0

  project      = var.project_id
  account_id   = "${var.service}-run"
  display_name = "FGP pixel gateway runtime SA (${var.service})"
}

# The pixel gateway itself.
resource "google_cloud_run_v2_service" "gateway" {
  count = var.enable_gateway ? 1 : 0

  project  = var.project_id
  name     = var.service
  location = var.region
  labels   = local.common_labels

  # Only the load balancer (and internal traffic) may reach the service; direct
  # *.run.app ingress is refused.
  ingress = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"

  template {
    service_account = google_service_account.gateway[0].email

    scaling {
      min_instance_count = var.min_instances
      max_instance_count = var.max_instances
    }

    containers {
      image = var.image

      # Pepper is injected from Secret Manager (latest version) — never baked
      # into the image or committed. The operator supplies the version (see
      # secrets.tf / var.pepper_value).
      env {
        name = "FGP_PEPPER"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.pepper[0].secret_id
            version = "latest"
          }
        }
      }

      # Where to publish hashed pixel events. Empty when the Pub/Sub buffer is
      # disabled (warehouse-only); the gateway can no-op or buffer accordingly.
      env {
        name  = "FGP_PUBSUB_TOPIC"
        value = var.enable_pubsub ? one(google_pubsub_topic.pixel_events[*].name) : ""
      }

      # Validate-stage dead-letter topic (FGP-11). Empty when the Pub/Sub buffer
      # is disabled; the gateway then no-ops dead-letters (warehouse-only degrade).
      env {
        name  = "FGP_DEADLETTER_TOPIC"
        value = var.enable_pubsub ? one(google_pubsub_topic.app_deadletter[*].name) : ""
      }

      # Credentialed-CORS allowlist for the browser-facing /e endpoint. Empty
      # (the default) reflects any origin — the pixel embeds on arbitrary
      # opted-in tenant domains; set var.cors_allowed_origins to restrict it.
      env {
        name  = "FGP_CORS_ALLOWED_ORIGINS"
        value = join(",", var.cors_allowed_origins)
      }
    }
  }

  # Enable the Cloud Run API before deploying the service. Whole-resource
  # depends_on stays valid when enable_services yields an empty set.
  depends_on = [google_project_service.apis]
}

# Public pixel: allow unauthenticated invocations, reached through the LB.
# Disabled where a Domain-Restricted-Sharing org policy blocks allUsers.
resource "google_cloud_run_v2_service_iam_member" "gateway_public" {
  count = var.enable_gateway && var.allow_unauthenticated ? 1 : 0

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.gateway[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# Serverless NEG that fronts the Cloud Run service for the LB backend.
resource "google_compute_region_network_endpoint_group" "gateway" {
  count = var.enable_gateway ? 1 : 0

  project               = var.project_id
  name                  = "${var.service}-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = google_cloud_run_v2_service.gateway[0].name
  }

  # Compute API gate for the whole LB chain (backend/url-map/proxies/forwarding
  # rules transitively depend on this NEG and the global address below).
  depends_on = [google_project_service.apis]
}

# Global backend service fronting the NEG, with Cloud CDN enabled.
resource "google_compute_backend_service" "gateway" {
  count = var.enable_gateway ? 1 : 0

  project               = var.project_id
  name                  = "${var.service}-backend"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  enable_cdn            = true

  # Optional Cloud Armor bot/abuse rate-limiting (FGP-19). Null (no-op) when
  # var.enable_cloud_armor is false, so default deployments are unchanged.
  security_policy = one(google_compute_security_policy.gateway[*].id)

  backend {
    group = google_compute_region_network_endpoint_group.gateway[0].id
  }

  cdn_policy {
    cache_mode       = "CACHE_ALL_STATIC"
    default_ttl      = var.cdn_default_ttl
    max_ttl          = var.cdn_max_ttl
    client_ttl       = var.cdn_client_ttl
    negative_caching = true
  }
}

# Static global anycast IP the forwarding rules bind to (the LB address).
resource "google_compute_global_address" "gateway" {
  count = var.enable_gateway ? 1 : 0

  project = var.project_id
  name    = "${var.service}-ip"
  labels  = local.common_labels

  depends_on = [google_project_service.apis]
}

# Routing url-map: everything to the CDN-backed gateway backend.
resource "google_compute_url_map" "gateway" {
  count = var.enable_gateway ? 1 : 0

  project         = var.project_id
  name            = "${var.service}-urlmap"
  default_service = google_compute_backend_service.gateway[0].id
}

# When a domain is set, :80 permanently redirects to HTTPS instead of serving.
resource "google_compute_url_map" "gateway_redirect" {
  count = local.gateway_https ? 1 : 0

  project = var.project_id
  name    = "${var.service}-redirect"

  default_url_redirect {
    https_redirect         = true
    redirect_response_code = "MOVED_PERMANENTLY_DEFAULT"
    strip_query            = false
  }

  depends_on = [google_project_service.apis]
}

# Managed SSL certificate — gated on a domain. Stays PROVISIONING (~up to 60m)
# until a DNS A-record points the domain at google_compute_global_address.
resource "google_compute_managed_ssl_certificate" "gateway" {
  count = local.gateway_https ? 1 : 0

  project = var.project_id
  name    = "${var.service}-cert"

  managed {
    domains = [var.domain]
  }

  depends_on = [google_project_service.apis]
}

# HTTP proxy: serves the gateway directly when there is no domain, or redirects
# to HTTPS when a domain (and cert) is configured.
resource "google_compute_target_http_proxy" "gateway" {
  count = var.enable_gateway ? 1 : 0

  project = var.project_id
  name    = "${var.service}-http-proxy"
  url_map = var.domain == null ? google_compute_url_map.gateway[0].id : google_compute_url_map.gateway_redirect[0].id
}

# HTTPS proxy — domain only.
resource "google_compute_target_https_proxy" "gateway" {
  count = local.gateway_https ? 1 : 0

  project          = var.project_id
  name             = "${var.service}-https-proxy"
  url_map          = google_compute_url_map.gateway[0].id
  ssl_certificates = [google_compute_managed_ssl_certificate.gateway[0].id]
}

# :80 forwarding rule — always present so the LB is addressable without a domain.
resource "google_compute_global_forwarding_rule" "gateway_http" {
  count = var.enable_gateway ? 1 : 0

  project               = var.project_id
  name                  = "${var.service}-http-fr"
  target                = google_compute_target_http_proxy.gateway[0].id
  ip_address            = google_compute_global_address.gateway[0].id
  port_range            = "80"
  load_balancing_scheme = "EXTERNAL_MANAGED"
}

# :443 forwarding rule — domain only.
resource "google_compute_global_forwarding_rule" "gateway_https" {
  count = local.gateway_https ? 1 : 0

  project               = var.project_id
  name                  = "${var.service}-https-fr"
  target                = google_compute_target_https_proxy.gateway[0].id
  ip_address            = google_compute_global_address.gateway[0].id
  port_range            = "443"
  load_balancing_scheme = "EXTERNAL_MANAGED"
}
