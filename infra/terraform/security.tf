# ---------------------------------------------------------------------------
# Optional edge bot/abuse defense: Cloud Armor rate-limiting (FGP-19 / D4)
#
# This is the OPTIONAL edge complement to the ingest-time bot_flag heuristics
# (src/botfilter.ts): Cloud Armor evaluates at the load balancer BEFORE the CDN
# and backend, throttling abusive source IPs before they ever reach Cloud Run.
#
# Gated behind var.enable_cloud_armor via `count`, DEFAULT FALSE — so a default
# `terraform validate`/apply and every existing warehouse-only or gateway-only
# user provisions NOTHING billable here. When off, gateway.tf attaches a null
# security_policy (a no-op), leaving today's behavior unchanged.
#
# The policy rate-limits by client IP (rate_based_ban action): a source IP that
# exceeds the configured threshold within the interval is BANNED (429) for a
# fixed duration, so a sustained flood is dropped cheaply rather than re-counted
# every request. A default rule (priority 2147483647) ALLOWS everything else, so
# legitimate traffic is never blocked — only abusive bursts are shaped.
# ---------------------------------------------------------------------------

resource "google_compute_security_policy" "gateway" {
  count = var.enable_cloud_armor ? 1 : 0

  project     = var.project_id
  name        = "${var.service}-armor"
  description = "FGP pixel gateway bot/abuse rate-limiting (FGP-19)."

  # Rate-limit + ban abusive source IPs above the configured request rate.
  rule {
    priority    = 1000
    description = "Rate-limit + ban per client IP above the threshold."
    action      = "rate_based_ban"

    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }

    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"

      # Group counters by originating client IP.
      enforce_on_key = "IP"

      rate_limit_threshold {
        count        = var.cloud_armor_rate_limit_count
        interval_sec = var.cloud_armor_rate_limit_interval_sec
      }

      # Ban a client that exceeds the threshold for a fixed window so a sustained
      # flood is dropped cheaply rather than re-counted on every request.
      ban_duration_sec = var.cloud_armor_ban_duration_sec
    }
  }

  # Default: allow everything not matched above. Required lowest-priority rule.
  rule {
    priority    = 2147483647
    description = "Default allow."
    action      = "allow"

    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
  }

  depends_on = [google_project_service.apis]
}
