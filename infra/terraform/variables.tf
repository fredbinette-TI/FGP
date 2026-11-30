variable "project_id" {
  type        = string
  description = "GCP project ID that owns the BigQuery dataset and tables."
}

variable "dataset_id" {
  type        = string
  description = "BigQuery dataset ID for the raw warehouse layer."
  default     = "fgp_raw"

  validation {
    condition     = can(regex("^[a-zA-Z0-9_]+$", var.dataset_id))
    error_message = "dataset_id may only contain letters, numbers, and underscores."
  }
}

variable "location" {
  type        = string
  description = "BigQuery dataset location / region (e.g. US, EU, us-central1)."
  default     = "US"
}

variable "env" {
  type        = string
  description = "Deployment environment label (e.g. dev, staging, prod)."
  default     = "dev"
}

variable "retention_months" {
  type        = number
  description = "Retention window (months) for raw_pixel_events partitions — the data-minimization default (D3). 25 mo => ceil(25 * 30.4375) = 761 days of partition expiry. To retain longer/indefinitely, set partition_expiration_days to a large explicit day-count (it overrides this)."
  default     = 25

  validation {
    condition     = var.retention_months > 0
    error_message = "retention_months must be a positive number."
  }
}

variable "partition_expiration_days" {
  type        = number
  description = "Explicit partition expiration in days for raw_pixel_events. When set (non-null) it OVERRIDES retention_months — pin an exact day-count, or a very large value to effectively retain indefinitely. Null (default) => derive from retention_months."
  default     = null

  validation {
    condition     = var.partition_expiration_days == null || var.partition_expiration_days > 0
    error_message = "partition_expiration_days must be null or a positive number."
  }
}

variable "deadletter_retention_days" {
  type        = number
  description = "Partition expiration in days for dead_letter_events. This table stores raw (pre-redaction) payloads that MAY contain unredacted PII and has no hashed keys, so bounded expiry is the ONLY erasure lever for it (see warehouse/README.md). Null disables expiry (retain indefinitely — not recommended for this PII surface)."
  default     = 90

  validation {
    condition     = var.deadletter_retention_days == null || var.deadletter_retention_days > 0
    error_message = "deadletter_retention_days must be null or a positive number."
  }
}

variable "deletion_protection" {
  type        = bool
  description = "Whether tables are protected from deletion by Terraform. Override to false only for throwaway dev datasets."
  default     = true
}

variable "delete_contents_on_destroy" {
  type        = bool
  description = "Whether `terraform destroy` may delete a non-empty dataset. Keep false for the warehouse."
  default     = false
}

# ---------------------------------------------------------------------------
# Project API (service) enablement (FGP-1)
# ---------------------------------------------------------------------------

variable "enable_services" {
  type        = bool
  description = "Whether Terraform manages GCP API enablement (google_project_service) so a fresh project bootstraps itself. Set false for orgs that enable APIs centrally; the module then assumes the APIs in activate_apis are already on."
  default     = true
}

variable "activate_apis" {
  type        = list(string)
  description = "APIs to enable on the project when enable_services is true. The default is a superset; pubsub/run/compute/secretmanager are only strictly needed when the matching enable_pubsub/enable_gateway toggles are on, and bigquerydatatransfer only when enable_rollups is on, but a static superset is simplest and harmless."
  default = [
    "bigquery.googleapis.com",
    "bigquerydatatransfer.googleapis.com",
    "pubsub.googleapis.com",
    "run.googleapis.com",
    "compute.googleapis.com",
    "secretmanager.googleapis.com",
    "iam.googleapis.com",
    "iap.googleapis.com",
    "serviceusage.googleapis.com",
  ]

  validation {
    condition     = alltrue([for api in var.activate_apis : can(regex("^[a-z][a-z0-9.-]*\\.googleapis\\.com$", api))])
    error_message = "each activate_apis entry must be a fully-qualified API name ending in .googleapis.com (e.g. bigquery.googleapis.com)."
  }
}

# ---------------------------------------------------------------------------
# Pub/Sub ingest buffer (FGP-6)
# ---------------------------------------------------------------------------

variable "enable_pubsub" {
  type        = bool
  description = "Toggle the Pub/Sub ingest buffer (topic + DLQ + BigQuery subscription) independently of the warehouse. When false the module degrades to warehouse-only."
  default     = true
}

variable "topic_id" {
  type        = string
  description = "Pub/Sub topic ID for the pixel-event ingest buffer."
  default     = "fgp-pixel-events"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-_.~+%]{2,254}$", var.topic_id))
    error_message = "topic_id must be a valid Pub/Sub resource name (start with a letter, 3-255 chars)."
  }
}

variable "dlq_topic_id" {
  type        = string
  description = "Pub/Sub dead-letter topic ID for messages that repeatedly fail the BigQuery write."
  default     = "fgp-pixel-events-dlq"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-_.~+%]{2,254}$", var.dlq_topic_id))
    error_message = "dlq_topic_id must be a valid Pub/Sub resource name (start with a letter, 3-255 chars)."
  }
}

variable "bq_subscription_id" {
  type        = string
  description = "Pub/Sub BigQuery subscription ID that streams the topic into raw_pixel_events."
  default     = "fgp-pixel-events-to-bq"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-_.~+%]{2,254}$", var.bq_subscription_id))
    error_message = "bq_subscription_id must be a valid Pub/Sub resource name (start with a letter, 3-255 chars)."
  }
}

variable "dlq_subscription_id" {
  type        = string
  description = "Pub/Sub pull subscription ID on the DLQ topic so dead-lettered messages are retained and inspectable."
  default     = "fgp-pixel-events-dlq-pull"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-_.~+%]{2,254}$", var.dlq_subscription_id))
    error_message = "dlq_subscription_id must be a valid Pub/Sub resource name (start with a letter, 3-255 chars)."
  }
}

variable "app_deadletter_topic_id" {
  type        = string
  description = "Pub/Sub topic ID for application-level (validate-stage) dead-letter events, streamed to the dead_letter_events table. Distinct from dlq_topic_id, which carries BigQuery-write failures shaped like raw_pixel_events."
  default     = "fgp-deadletter-events"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-_.~+%]{2,254}$", var.app_deadletter_topic_id))
    error_message = "app_deadletter_topic_id must be a valid Pub/Sub resource name (start with a letter, 3-255 chars)."
  }
}

variable "app_deadletter_subscription_id" {
  type        = string
  description = "Pub/Sub BigQuery subscription ID that streams the app dead-letter topic into dead_letter_events."
  default     = "fgp-deadletter-events-to-bq"

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-_.~+%]{2,254}$", var.app_deadletter_subscription_id))
    error_message = "app_deadletter_subscription_id must be a valid Pub/Sub resource name (start with a letter, 3-255 chars)."
  }
}

variable "message_retention_duration" {
  type        = string
  description = "How long Pub/Sub retains unacknowledged messages on the subscriptions, as a duration string (e.g. 604800s = 7d)."
  default     = "604800s"

  validation {
    condition     = can(regex("^[0-9]+(\\.[0-9]+)?s$", var.message_retention_duration))
    error_message = "message_retention_duration must be a duration in seconds ending with 's' (e.g. 604800s)."
  }
}

variable "ack_deadline_seconds" {
  type        = number
  description = "Ack deadline (seconds) for the subscriptions. Pub/Sub allows 10-600."
  default     = 60

  validation {
    condition     = var.ack_deadline_seconds >= 10 && var.ack_deadline_seconds <= 600
    error_message = "ack_deadline_seconds must be between 10 and 600."
  }
}

variable "max_delivery_attempts" {
  type        = number
  description = "Dead-letter threshold: after this many failed BigQuery-write deliveries a message is routed to the DLQ. Pub/Sub allows 5-100."
  default     = 5

  validation {
    condition     = var.max_delivery_attempts >= 5 && var.max_delivery_attempts <= 100
    error_message = "max_delivery_attempts must be between 5 and 100 (Pub/Sub dead-letter constraint)."
  }
}

# ---------------------------------------------------------------------------
# Pixel gateway: Cloud Run + Secret Manager (pepper) + LB/CDN (FGP-7)
# ---------------------------------------------------------------------------

variable "enable_gateway" {
  type        = bool
  description = "Toggle the pixel gateway edge/compute layer (Cloud Run service + Serverless NEG + global HTTPS LB + Cloud CDN + pepper secret). When false the module degrades to warehouse (+ optional Pub/Sub) only, so LB/static-IP/CDN are never billed."
  default     = true
}

variable "region" {
  type        = string
  description = "GCP region for the regional compute resources (Cloud Run service, Serverless NEG). Distinct from var.location, which is the BigQuery dataset multi-region."
  default     = "us-central1"

  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]$", var.region))
    error_message = "region must be a valid GCP region (e.g. us-central1, europe-west1)."
  }
}

variable "service" {
  type        = string
  description = "Cloud Run service name for the pixel gateway. Set by the Deploy workflow to the repo name (TF_VAR_service)."
  default     = "fgp-pixel-gateway"

  validation {
    condition     = can(regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.service))
    error_message = "service must be a valid Cloud Run service name (lowercase letters, digits, hyphens; start with a letter; max 63 chars)."
  }
}

variable "image" {
  type        = string
  description = "Container image the Cloud Run gateway runs. Defaults to the public Cloud Run hello placeholder so an apply without a Dockerfile still succeeds (matches deploy.yml)."
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "domain" {
  type        = string
  description = "Optional custom domain for the managed SSL certificate fronting the gateway LB. When null, the LB is provisioned with an HTTP (:80) forwarding rule only so it stays applyable without DNS; set a domain to enable the managed cert + HTTPS (:443)."
  default     = null
}

variable "min_instances" {
  type        = number
  description = "Cloud Run minimum instance count (autoscaling floor). 0 allows scale-to-zero."
  default     = 0

  validation {
    condition     = var.min_instances >= 0
    error_message = "min_instances must be >= 0."
  }
}

variable "max_instances" {
  type        = number
  description = "Cloud Run maximum instance count (autoscaling ceiling)."
  default     = 10

  validation {
    condition     = var.max_instances >= 1
    error_message = "max_instances must be >= 1."
  }
}

variable "allow_unauthenticated" {
  type        = bool
  description = "Grant roles/run.invoker to allUsers so the public pixel is reachable through the LB. Set false where Domain-Restricted-Sharing (DRS) org policy blocks allUsers bindings."
  default     = true
}

variable "cdn_default_ttl" {
  type        = number
  description = "Cloud CDN default cache TTL (seconds) for cacheable responses that don't set their own max-age."
  default     = 3600

  validation {
    condition     = var.cdn_default_ttl >= 0
    error_message = "cdn_default_ttl must be >= 0."
  }
}

variable "cdn_max_ttl" {
  type        = number
  description = "Cloud CDN maximum cache TTL (seconds); caps any max-age the origin sets."
  default     = 86400

  validation {
    condition     = var.cdn_max_ttl >= 0
    error_message = "cdn_max_ttl must be >= 0."
  }
}

variable "cdn_client_ttl" {
  type        = number
  description = "Cloud CDN client TTL (seconds); upper bound on the max-age served to clients."
  default     = 3600

  validation {
    condition     = var.cdn_client_ttl >= 0
    error_message = "cdn_client_ttl must be >= 0."
  }
}

variable "pepper_secret_id" {
  type        = string
  description = "Secret Manager secret ID for the hashing pepper the gateway uses to keyed-hash IP / identifiers before publish."
  default     = "fgp-pixel-pepper"

  validation {
    condition     = can(regex("^[a-zA-Z0-9_-]{1,255}$", var.pepper_secret_id))
    error_message = "pepper_secret_id may only contain letters, numbers, underscores, and hyphens (max 255 chars)."
  }
}

variable "pepper_value" {
  type        = string
  description = "Optional pepper secret value. When set (via a sensitive TF_VAR_pepper_value), a secret version is created; otherwise the operator adds the version out-of-band and the value never touches the repo. Never commit a real value."
  default     = null
  sensitive   = true
}

variable "cors_allowed_origins" {
  type        = list(string)
  description = "Allowlist of browser Origins the collector reflects for credentialed CORS on /e. Empty (the default) reflects any origin, since the tracking pixel is embedded on arbitrary opted-in tenant domains; set an explicit list to restrict which sites may POST/GET events with cookies. Surfaced as FGP_CORS_ALLOWED_ORIGINS (comma-joined) on the Cloud Run service."
  default     = []
}

# ---------------------------------------------------------------------------
# Optional Cloud Armor bot/abuse rate-limiting (FGP-19 / D4)
# ---------------------------------------------------------------------------

variable "enable_cloud_armor" {
  type        = bool
  description = "Toggle the optional Cloud Armor edge defense (a rate-limiting security policy attached to the gateway backend). Default false so no billable policy is provisioned and existing deployments are unchanged; the backend's security_policy is null (no-op) when off. The observe-only ingest bot_flag heuristics run regardless of this toggle."
  default     = false
}

variable "cloud_armor_rate_limit_count" {
  type        = number
  description = "Cloud Armor throttle threshold: max requests per client IP within cloud_armor_rate_limit_interval_sec before requests are dropped with 429. Only used when enable_cloud_armor is true."
  default     = 100

  validation {
    condition     = var.cloud_armor_rate_limit_count > 0
    error_message = "cloud_armor_rate_limit_count must be a positive number."
  }
}

variable "cloud_armor_rate_limit_interval_sec" {
  type        = number
  description = "Cloud Armor rate-limit interval (seconds) the threshold count is measured over. Only used when enable_cloud_armor is true."
  default     = 60

  validation {
    condition     = var.cloud_armor_rate_limit_interval_sec > 0
    error_message = "cloud_armor_rate_limit_interval_sec must be a positive number."
  }
}

variable "cloud_armor_ban_duration_sec" {
  type        = number
  description = "Cloud Armor ban duration (seconds) applied to a client IP that keeps exceeding the rate-limit threshold, so a sustained flood is dropped cheaply. Only used when enable_cloud_armor is true."
  default     = 600

  validation {
    condition     = var.cloud_armor_ban_duration_sec >= 0
    error_message = "cloud_armor_ban_duration_sec must be >= 0."
  }
}

# ---------------------------------------------------------------------------
# Dashboard API: read-only BigQuery Cloud Run service (FGP-21 / E1)
#
# A SECOND Cloud Run service, gated OFF by default so a default apply is
# byte-for-byte unchanged and adds no billing (matches enable_cloud_armor's
# opt-in convention). No CD path builds its image yet — a follow-up; an apply
# with enable_dashboard_api = true uses the placeholder image below.
# ---------------------------------------------------------------------------

variable "enable_dashboard_api" {
  type        = bool
  description = "Toggle the read-only Dashboard API (a second Cloud Run service + dedicated least-privilege runtime SA + dataset-scoped bigquery.dataViewer + project bigquery.jobUser). Default false so no extra service/IAM is provisioned and existing deployments are unchanged. No CD path builds its image yet (follow-up); enabling uses dashboard_api_image (placeholder by default)."
  default     = false
}

variable "dashboard_api_service" {
  type        = string
  description = "Cloud Run service name for the Dashboard API. Distinct from var.service (the pixel gateway)."
  default     = "fgp-dashboard-api"

  validation {
    condition     = can(regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.dashboard_api_service))
    error_message = "dashboard_api_service must be a valid Cloud Run service name (lowercase letters, digits, hyphens; start with a letter; max 63 chars)."
  }
}

variable "dashboard_api_image" {
  type        = string
  description = "Container image the Dashboard API Cloud Run service runs. Defaults to the public Cloud Run hello placeholder so an apply without a built dashboard image still succeeds (there is no CD path for this image yet)."
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "dashboard_api_min_instances" {
  type        = number
  description = "Cloud Run minimum instance count for the Dashboard API (autoscaling floor). 0 allows scale-to-zero."
  default     = 0

  validation {
    condition     = var.dashboard_api_min_instances >= 0
    error_message = "dashboard_api_min_instances must be >= 0."
  }
}

variable "dashboard_api_max_instances" {
  type        = number
  description = "Cloud Run maximum instance count for the Dashboard API (autoscaling ceiling)."
  default     = 4

  validation {
    condition     = var.dashboard_api_max_instances >= 1
    error_message = "dashboard_api_max_instances must be >= 1."
  }
}

variable "dashboard_api_allow_unauthenticated" {
  type        = bool
  description = "Grant roles/run.invoker to allUsers on the Dashboard API. Default FALSE — this is NOT a public pixel; a real auth story (IAP / authenticated frontend) is out of scope for the skeleton, so the service stays private unless an operator explicitly opts in."
  default     = false
}

variable "dashboard_api_max_bytes_billed" {
  type        = number
  description = "Hard maximumBytesBilled cap (bytes) surfaced to the Dashboard API as FGP_MAX_BYTES_BILLED, applied to every query job so a runaway scan is killed rather than billed. Defaults to 1 GiB."
  default     = 1073741824

  validation {
    condition     = var.dashboard_api_max_bytes_billed > 0
    error_message = "dashboard_api_max_bytes_billed must be a positive number of bytes."
  }
}

variable "dashboard_api_cors_allowed_origins" {
  type        = list(string)
  description = "Allowlist of browser Origins the Dashboard API reflects for cross-origin reads (the dashboard frontend). Empty (the default) DENIES all cross-origin reads — unlike the public pixel, this is not a public endpoint. Surfaced as FGP_CORS_ALLOWED_ORIGINS (comma-joined)."
  default     = []
}

# ---------------------------------------------------------------------------
# Scheduled rollup tables (FGP-22 / E2)
#
# Small day-partitioned rollups materialized from the gated views by a BigQuery
# scheduled query (Data Transfer Service), so dashboards stop re-scanning
# raw_pixel_events. Gated OFF by default so a default apply is byte-for-byte
# unchanged and adds no billing (matches enable_cloud_armor / enable_dashboard_api).
# ---------------------------------------------------------------------------

variable "enable_rollups" {
  type        = bool
  description = "Toggle the scheduled daily rollup tables (rollup_identity_daily + rollup_cross_site_daily), their dedicated scheduler SA, and one scheduled query (google_bigquery_data_transfer_config) per rollup. Default false so no rollup tables / transfer configs / SA are provisioned and existing deployments are unchanged. The rollup bodies read the gated VIEWS (never raw_pixel_events) so consent/bot/re-link gates are inherited; a full WRITE_TRUNCATE rebuild each run keeps DSAR deletes propagating within one interval."
  default     = false
}

variable "rollup_schedule" {
  type        = string
  description = "Schedule for the rollup scheduled queries, in the BigQuery Data Transfer Service schedule syntax (e.g. 'every 24 hours', 'every day 05:00'). Only used when enable_rollups is true."
  default     = "every 24 hours"
}

variable "rollup_window_months" {
  type        = number
  description = "Rolling window (months) the rollup bodies scan back over via a received_at floor (TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL <n> MONTH)). This is the ONLY footprint bound on the scheduled query (DTS has no maximumBytesBilled knob) and it satisfies require_partition_filter. Null (default) => derive from retention_months so the rollup never scans further back than the base table retains. ceil()'d to an integer month count internally."
  default     = null

  validation {
    condition     = var.rollup_window_months == null || var.rollup_window_months > 0
    error_message = "rollup_window_months must be null or a positive number."
  }
}

variable "rollup_identity_table" {
  type        = string
  description = "Table name for the daily identity-activity rollup. Also surfaced to the Dashboard API as FGP_ROLLUP_IDENTITY_TABLE."
  default     = "rollup_identity_daily"

  validation {
    condition     = can(regex("^[a-zA-Z_][a-zA-Z0-9_]*$", var.rollup_identity_table))
    error_message = "rollup_identity_table may only contain letters, numbers, and underscores (and must not start with a digit)."
  }
}

variable "rollup_cross_site_table" {
  type        = string
  description = "Table name for the daily cross-site footprint rollup. Also surfaced to the Dashboard API as FGP_ROLLUP_CROSS_SITE_TABLE (the /api/cross-site/summary endpoint reads it)."
  default     = "rollup_cross_site_daily"

  validation {
    condition     = can(regex("^[a-zA-Z_][a-zA-Z0-9_]*$", var.rollup_cross_site_table))
    error_message = "rollup_cross_site_table may only contain letters, numbers, and underscores (and must not start with a digit)."
  }
}

# ---------------------------------------------------------------------------
# Dashboard SPA + shared front door (FGP-32 / E12)
#
# A THIRD Cloud Run service (the static SPA) fronted — together with the
# Dashboard API — by ONE shared external HTTPS Application LB, so the SPA gets
# its expected same-origin `/api/...` with no CORS. Gated OFF by default so a
# default apply is byte-for-byte unchanged and adds no billing (matches the
# enable_cloud_armor / enable_dashboard_api opt-in convention).
# ---------------------------------------------------------------------------

variable "enable_dashboard" {
  type        = bool
  description = "Toggle the dashboard SPA Cloud Run service + the shared external HTTPS Application LB that fronts BOTH the SPA (default route) and the Dashboard API (/api/* route) for a same-origin front door. Default false so no SPA service / LB / static IP is provisioned and existing deployments are unchanged. Enabling this also drives the Dashboard API behind the LB (its ingress locks to internal+LB-only); it implies enable_dashboard_api for the /api backend to exist."
  default     = false
}

variable "dashboard_service" {
  type        = string
  description = "Cloud Run service name for the dashboard SPA. Distinct from var.service (gateway) and var.dashboard_api_service (API)."
  default     = "fgp-dashboard"

  validation {
    condition     = can(regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.dashboard_service))
    error_message = "dashboard_service must be a valid Cloud Run service name (lowercase letters, digits, hyphens; start with a letter; max 63 chars)."
  }
}

variable "dashboard_image" {
  type        = string
  description = "Container image the dashboard SPA Cloud Run service runs. Defaults to the public Cloud Run hello placeholder so an apply without a built SPA image still succeeds; the Deploy workflow overrides it via TF_VAR_dashboard_image once the dashboard/Dockerfile image is built."
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "dashboard_domain" {
  type        = string
  description = "Custom domain for the shared dashboard LB's managed SSL certificate. When null the LB exposes HTTP (:80) only so it stays applyable without DNS. REQUIRED when enable_iap is true — IAP mandates HTTPS (see the enable_iap validation). The managed cert stays PROVISIONING until a DNS A-record points the domain at dashboard_lb_ip."
  default     = null
}

variable "dashboard_min_instances" {
  type        = number
  description = "Cloud Run minimum instance count for the dashboard SPA (autoscaling floor). 0 allows scale-to-zero."
  default     = 0

  validation {
    condition     = var.dashboard_min_instances >= 0
    error_message = "dashboard_min_instances must be >= 0."
  }
}

variable "dashboard_max_instances" {
  type        = number
  description = "Cloud Run maximum instance count for the dashboard SPA (autoscaling ceiling)."
  default     = 4

  validation {
    condition     = var.dashboard_max_instances >= 1
    error_message = "dashboard_max_instances must be >= 1."
  }
}

# ---------------------------------------------------------------------------
# Identity-Aware Proxy (IAP) for the dashboard front door (FGP-32 / E12)
#
# IAP is enabled on the LB BACKEND SERVICES (not directly on Cloud Run) to stay
# consistent with the repo's LB pattern. Gated OFF by default. IAP REQUIRES
# HTTPS, so enable_iap effectively requires dashboard_domain (enforced by a
# validation on enable_iap below). The OAuth client secret is SENSITIVE and is
# sourced from a repo secret / TF_VAR, never committed.
# ---------------------------------------------------------------------------

variable "enable_iap" {
  type        = bool
  description = "Toggle Identity-Aware Proxy on the shared dashboard LB backends (SPA + API). Default false. Requires enable_dashboard AND dashboard_domain (IAP mandates HTTPS) — both enforced by a resource precondition / check block rather than a variable validation, so it stays compatible with Terraform < 1.9 (cross-variable validation is 1.9+). When true the IAP service agent is granted run.invoker on both Cloud Run services and only iap_members reach the app (roles/iap.httpsResourceAccessor). Provide an OAuth client via iap_create_brand=true (Internal brand) OR an existing iap_oauth_client_id/secret."
  default     = false
}

variable "iap_create_brand" {
  type        = bool
  description = "When true, create a google_iap_brand (OAuth consent screen) + google_iap_client for the project. NOTE: google_iap_brand only creates an ORG-INTERNAL brand and a project may already have a brand (a singleton) — if so, leave this false and pass an existing iap_oauth_client_id/secret instead. Only used when enable_iap is true."
  default     = false
}

variable "iap_support_email" {
  type        = string
  description = "Support email for the IAP OAuth consent brand. Required only when enable_iap && iap_create_brand (must be a user or a group the caller owns). Empty otherwise."
  default     = ""
}

variable "iap_oauth_client_id" {
  type        = string
  description = "Existing IAP OAuth 2.0 client ID to protect the backends with, when NOT creating a brand/client here (iap_create_brand=false). Ignored when iap_create_brand=true (the created client is used). Empty otherwise."
  default     = ""
}

variable "iap_oauth_client_secret" {
  type        = string
  description = "Secret for iap_oauth_client_id. SENSITIVE — supply via TF_VAR_iap_oauth_client_secret / a repo secret, never commit it. Ignored when iap_create_brand=true."
  default     = ""
  sensitive   = true
}

variable "iap_members" {
  type        = list(string)
  description = "IAM members granted roles/iap.httpsResourceAccessor (allowed through IAP to the dashboard + API), e.g. [\"group:analytics@example.com\", \"user:alice@example.com\"]. Empty (the default) grants no human access — set it so operators can actually reach the front door. Only used when enable_iap is true."
  default     = []
}
