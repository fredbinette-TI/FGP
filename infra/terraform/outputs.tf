output "enabled_services" {
  description = "GCP APIs Terraform enabled on the project (empty when enable_services is false)."
  value       = sort([for s in google_project_service.apis : s.service])
}

output "dataset_id" {
  description = "The BigQuery dataset ID for the raw warehouse layer."
  value       = google_bigquery_dataset.fgp.dataset_id
}

output "dataset_self_link" {
  description = "The URI of the created dataset."
  value       = google_bigquery_dataset.fgp.self_link
}

output "raw_pixel_events_table_id" {
  description = "Fully-qualified id of the raw_pixel_events table."
  value       = google_bigquery_table.raw_pixel_events.id
}

output "raw_pixel_events_self_link" {
  description = "Self link of the raw_pixel_events table."
  value       = google_bigquery_table.raw_pixel_events.self_link
}

output "dead_letter_events_table_id" {
  description = "Fully-qualified id of the dead_letter_events table."
  value       = google_bigquery_table.dead_letter_events.id
}

output "raw_partition_expiration_days" {
  description = "Effective raw_pixel_events partition expiry in DAYS (D3 retention) — derived from retention_months unless partition_expiration_days overrides it. 25 mo => 761 days."
  value       = local.raw_partition_expiration_days
}

output "raw_partition_expiration_ms" {
  description = "Effective raw_pixel_events partition expiry in MILLISECONDS as applied to the table's time_partitioning.expiration_ms."
  value       = local.raw_partition_expiration_ms
}

output "deadletter_partition_expiration_ms" {
  description = "Effective dead_letter_events partition expiry in milliseconds (null when deadletter_retention_days is null). Bounded expiry is the only erasure lever for that PII surface."
  value       = local.deadletter_partition_expiration_ms
}

output "dead_letter_events_self_link" {
  description = "Self link of the dead_letter_events table."
  value       = google_bigquery_table.dead_letter_events.self_link
}

# ---------------------------------------------------------------------------
# Pub/Sub ingest buffer (FGP-6) — null when var.enable_pubsub is false.
# ---------------------------------------------------------------------------

output "pixel_events_topic_id" {
  description = "Fully-qualified id of the pixel-events buffer topic (projects/<p>/topics/<name>)."
  value       = one(google_pubsub_topic.pixel_events[*].id)
}

output "pixel_events_topic_name" {
  description = "Short name of the pixel-events buffer topic."
  value       = one(google_pubsub_topic.pixel_events[*].name)
}

output "pixel_events_dlq_topic_id" {
  description = "Fully-qualified id of the dead-letter topic."
  value       = one(google_pubsub_topic.pixel_events_dlq[*].id)
}

output "pixel_events_dlq_topic_name" {
  description = "Short name of the dead-letter topic."
  value       = one(google_pubsub_topic.pixel_events_dlq[*].name)
}

output "pixel_events_bq_subscription_id" {
  description = "Fully-qualified id of the BigQuery subscription."
  value       = one(google_pubsub_subscription.pixel_events_to_bq[*].id)
}

output "pixel_events_bq_subscription_name" {
  description = "Short name of the BigQuery subscription."
  value       = one(google_pubsub_subscription.pixel_events_to_bq[*].name)
}

output "pixel_events_dlq_subscription_name" {
  description = "Short name of the DLQ retention/pull subscription."
  value       = one(google_pubsub_subscription.pixel_events_dlq_pull[*].name)
}

output "app_deadletter_topic_id" {
  description = "Fully-qualified id of the application-level (validate-stage) dead-letter topic."
  value       = one(google_pubsub_topic.app_deadletter[*].id)
}

output "app_deadletter_topic_name" {
  description = "Short name of the app dead-letter topic (surfaced to the gateway as FGP_DEADLETTER_TOPIC)."
  value       = one(google_pubsub_topic.app_deadletter[*].name)
}

output "app_deadletter_bq_subscription_name" {
  description = "Short name of the BigQuery subscription streaming the app dead-letter topic into dead_letter_events."
  value       = one(google_pubsub_subscription.app_deadletter_to_bq[*].name)
}

# ---------------------------------------------------------------------------
# Pixel gateway (FGP-7) — null when var.enable_gateway is false.
# ---------------------------------------------------------------------------

output "gateway_service_uri" {
  description = "Direct URI of the Cloud Run gateway service (ingress is LB-only, so this is not publicly reachable)."
  value       = one(google_cloud_run_v2_service.gateway[*].uri)
}

output "gateway_lb_ip" {
  description = "Static global anycast IP of the gateway load balancer (point the DNS A-record here)."
  value       = one(google_compute_global_address.gateway[*].address)
}

output "gateway_service_account_email" {
  description = "Email of the gateway's dedicated Cloud Run runtime service account."
  value       = one(google_service_account.gateway[*].email)
}

output "pepper_secret_id" {
  description = "Secret Manager secret ID holding the hashing pepper (value supplied out-of-band)."
  value       = one(google_secret_manager_secret.pepper[*].secret_id)
}

output "cloud_armor_policy_self_link" {
  description = "Self link of the optional Cloud Armor rate-limiting security policy (null when var.enable_cloud_armor is false)."
  value       = one(google_compute_security_policy.gateway[*].self_link)
}

# ---------------------------------------------------------------------------
# Dashboard API (FGP-21) — null when var.enable_dashboard_api is false.
# ---------------------------------------------------------------------------

output "dashboard_api_service_uri" {
  description = "Direct URI of the read-only Dashboard API Cloud Run service (null when disabled)."
  value       = one(google_cloud_run_v2_service.dashboard_api[*].uri)
}

output "dashboard_api_service_account_email" {
  description = "Email of the Dashboard API's dedicated least-privilege Cloud Run runtime service account (null when disabled)."
  value       = one(google_service_account.dashboard_api[*].email)
}

# ---------------------------------------------------------------------------
# Dashboard SPA + shared front door + IAP (FGP-32 / E12) — null when disabled.
# ---------------------------------------------------------------------------

output "dashboard_service_uri" {
  description = "Direct URI of the dashboard SPA Cloud Run service (ingress is LB-only, so this is not publicly reachable; use dashboard_lb_ip / the domain). Null when enable_dashboard is false."
  value       = one(google_cloud_run_v2_service.dashboard[*].uri)
}

output "dashboard_lb_ip" {
  description = "Static global anycast IP of the shared dashboard load balancer (point the DNS A-record for dashboard_domain here). Null when enable_dashboard is false."
  value       = one(google_compute_global_address.dashboard[*].address)
}

output "dashboard_service_account_email" {
  description = "Email of the dashboard SPA's dedicated Cloud Run runtime service account (static-only, no data grants). Null when enable_dashboard is false."
  value       = one(google_service_account.dashboard[*].email)
}

output "iap_oauth_client_id" {
  description = "The IAP OAuth 2.0 client ID protecting the front door (the created client's id when iap_create_brand, else the supplied one). Non-sensitive id only — never the secret. Null when IAP is disabled."
  value       = local.iap_enabled ? local.iap_oauth_client_id : null
}

# ---------------------------------------------------------------------------
# Scheduled rollups (FGP-22) — all null when var.enable_rollups is false.
# ---------------------------------------------------------------------------

output "rollup_identity_daily_table_id" {
  description = "Fully-qualified id of the rollup_identity_daily table (null when rollups are disabled)."
  value       = one(google_bigquery_table.rollup_identity_daily[*].id)
}

output "rollup_cross_site_daily_table_id" {
  description = "Fully-qualified id of the rollup_cross_site_daily table (null when rollups are disabled)."
  value       = one(google_bigquery_table.rollup_cross_site_daily[*].id)
}

output "rollup_scheduler_service_account_email" {
  description = "Email of the dedicated least-privilege rollup scheduler SA the scheduled queries run as (null when rollups are disabled)."
  value       = one(google_service_account.rollup_scheduler[*].email)
}

output "rollup_identity_transfer_config_id" {
  description = "Resource id of the scheduled query (data transfer config) that materializes rollup_identity_daily (null when rollups are disabled)."
  value       = one(google_bigquery_data_transfer_config.rollup_identity_daily[*].id)
}

output "rollup_cross_site_transfer_config_id" {
  description = "Resource id of the scheduled query (data transfer config) that materializes rollup_cross_site_daily (null when rollups are disabled)."
  value       = one(google_bigquery_data_transfer_config.rollup_cross_site_daily[*].id)
}

output "rollup_window_months" {
  description = "Effective rolling window (integer months) the rollup bodies scan back over — derived from rollup_window_months, defaulting to retention_months."
  value       = local.rollup_window_months
}
