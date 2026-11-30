# ---------------------------------------------------------------------------
# IAM for the Pub/Sub ingest buffer (FGP-6)
#
# A BigQuery subscription is written to BigQuery by the Pub/Sub service agent,
# not by the caller. That agent therefore needs BigQuery write access on the
# dataset, plus publish rights on the DLQ topic and subscribe rights on the
# source subscription for dead-lettering to function.
#
# All resources are gated on var.enable_pubsub via `count` so no IAM is touched
# when the buffer is disabled.
# ---------------------------------------------------------------------------

# Force-create the Pub/Sub service agent so IAM bindings below don't race a
# not-yet-created agent on a fresh project, and expose its email directly (no
# project-number lookup needed). Requires the google-beta provider.
resource "google_project_service_identity" "pubsub" {
  count = var.enable_pubsub ? 1 : 0

  provider = google-beta
  project  = var.project_id
  service  = "pubsub.googleapis.com"

  # Force-creating the service agent needs the Pub/Sub API on first. Depend on
  # the whole for_each resource so this stays valid when enable_services yields
  # an empty set.
  depends_on = [google_project_service.apis]
}

locals {
  # Member string for the Pub/Sub service agent (empty when disabled). The
  # splat + one() avoids a hard [0] index so the expression stays valid when
  # enable_pubsub is false and the service identity has count 0.
  pubsub_sa_member = var.enable_pubsub ? "serviceAccount:${one(google_project_service_identity.pubsub[*].email)}" : ""
}

# The BigQuery subscription needs to write rows into the dataset. Scope the
# grants to the dataset rather than project-wide.
resource "google_bigquery_dataset_iam_member" "pubsub_bq_data_editor" {
  count = var.enable_pubsub ? 1 : 0

  project    = var.project_id
  dataset_id = google_bigquery_dataset.fgp.dataset_id
  role       = "roles/bigquery.dataEditor"
  member     = local.pubsub_sa_member
}

resource "google_bigquery_dataset_iam_member" "pubsub_bq_metadata_viewer" {
  count = var.enable_pubsub ? 1 : 0

  project    = var.project_id
  dataset_id = google_bigquery_dataset.fgp.dataset_id
  role       = "roles/bigquery.metadataViewer"
  member     = local.pubsub_sa_member
}

# Dead-lettering requires the service agent to publish to the DLQ topic...
resource "google_pubsub_topic_iam_member" "pubsub_dlq_publisher" {
  count = var.enable_pubsub ? 1 : 0

  project = var.project_id
  topic   = google_pubsub_topic.pixel_events_dlq[0].name
  role    = "roles/pubsub.publisher"
  member  = local.pubsub_sa_member
}

# ...and to subscribe to the source subscription it dead-letters from.
resource "google_pubsub_subscription_iam_member" "pubsub_source_subscriber" {
  count = var.enable_pubsub ? 1 : 0

  project      = var.project_id
  subscription = google_pubsub_subscription.pixel_events_to_bq[0].name
  role         = "roles/pubsub.subscriber"
  member       = local.pubsub_sa_member
}

# ---------------------------------------------------------------------------
# IAM for the pixel gateway runtime SA (FGP-7)
#
# Least-privilege bindings for the dedicated Cloud Run runtime identity created
# in gateway.tf: read the pepper secret, and publish hashed events to the
# ingest topic. All gated so nothing is touched when the gateway is disabled.
# ---------------------------------------------------------------------------

locals {
  # Member string for the gateway runtime SA (empty when the gateway is off).
  gateway_sa_member = var.enable_gateway ? "serviceAccount:${one(google_service_account.gateway[*].email)}" : ""
}

# The gateway reads the hashing pepper at runtime (secret_key_ref → latest).
resource "google_secret_manager_secret_iam_member" "gateway_pepper_accessor" {
  count = var.enable_gateway ? 1 : 0

  project   = var.project_id
  secret_id = google_secret_manager_secret.pepper[0].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = local.gateway_sa_member
}

# The gateway publishes hashed pixel events to the ingest topic. Created only
# when both the gateway and the Pub/Sub buffer are enabled; the topic is
# referenced via splat + one() so config stays valid when the buffer is off.
resource "google_pubsub_topic_iam_member" "gateway_topic_publisher" {
  count = var.enable_gateway && var.enable_pubsub ? 1 : 0

  project = var.project_id
  topic   = one(google_pubsub_topic.pixel_events[*].name)
  role    = "roles/pubsub.publisher"
  member  = local.gateway_sa_member
}

# ---------------------------------------------------------------------------
# IAM for the Dashboard API runtime SA (FGP-21 / E1)
#
# Least-privilege READ-ONLY bindings for the dedicated Cloud Run runtime
# identity created in dashboard_api.tf. Two grants — and NEVER a write role:
#   * roles/bigquery.dataViewer scoped to the DATASET (read rows/views only), and
#   * roles/bigquery.jobUser at the PROJECT level (required to RUN query jobs;
#     BigQuery has no dataset-scoped job-run role).
# Both gated on enable_dashboard_api so nothing is touched when it is off.
# NOTE: fresh IAM bindings can take a minute to propagate, so the first reads
# after an apply may 403 transiently (mirrors the pubsub/gateway note above).
# ---------------------------------------------------------------------------

locals {
  # Member string for the Dashboard API runtime SA (empty when disabled). Uses
  # the EFFECTIVE flag (dashboard_api_enabled) so enabling the dashboard SPA —
  # which implies the API behind the shared LB — also wires its read IAM.
  dashboard_api_sa_member = local.dashboard_api_enabled ? "serviceAccount:${one(google_service_account.dashboard_api[*].email)}" : ""
}

# Read rows/views in the warehouse dataset — scoped to the dataset, never
# project-wide. This is the ONLY data-access role the Dashboard API gets; there
# is deliberately no dataEditor/write grant anywhere.
resource "google_bigquery_dataset_iam_member" "dashboard_api_data_viewer" {
  count = local.dashboard_api_enabled ? 1 : 0

  project    = var.project_id
  dataset_id = google_bigquery_dataset.fgp.dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = local.dashboard_api_sa_member
}

# Run query jobs. jobUser has no dataset scope in BigQuery, so it is a
# project-level grant — but it confers NO data access on its own (that comes
# only from the dataset-scoped dataViewer above).
resource "google_project_iam_member" "dashboard_api_job_user" {
  count = local.dashboard_api_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/bigquery.jobUser"
  member  = local.dashboard_api_sa_member
}

# ---------------------------------------------------------------------------
# IAM for the scheduled rollups (FGP-22 / E2)
#
# Least-privilege bindings for the dedicated scheduler SA (rollups.tf) that the
# scheduled queries run as:
#   * dataset roles/bigquery.dataViewer  — read the source VIEWS, and
#   * table  roles/bigquery.dataEditor   — write ONLY the two rollup tables
#     (table-scoped, never dataset/project-wide dataEditor), and
#   * project roles/bigquery.jobUser     — run the query jobs (no dataset scope
#     exists for job-run).
# Plus the Data Transfer Service (DTS) service agent needs
# roles/iam.serviceAccountTokenCreator on the scheduler SA so it can impersonate
# it to run the transfer. All gated on enable_rollups so nothing is touched when
# rollups are off.
#
# The Dashboard API's existing dataViewer already covers reading the rollups, so
# no new grant is needed for the read side.
#
# NOTE 1: the applier's identity ALSO needs roles/iam.serviceAccountUser (actAs)
# on the scheduler SA to create a transfer that runs as it — grant that to your
# CI/apply principal out-of-band (it is not knowable here).
# NOTE 2: fresh IAM + the DTS actAs binding can take a minute to propagate, so
# the FIRST scheduled run may fail transiently (mirrors the pubsub/gateway/
# dashboard notes above); subsequent runs succeed.
# ---------------------------------------------------------------------------

# Force-create the BigQuery Data Transfer Service agent so the token-creator
# binding below doesn't race a not-yet-created agent on a fresh project, and
# expose its email directly. Requires the google-beta provider (as with pubsub).
resource "google_project_service_identity" "bigquerydatatransfer" {
  count = var.enable_rollups ? 1 : 0

  provider = google-beta
  project  = var.project_id
  service  = "bigquerydatatransfer.googleapis.com"

  depends_on = [google_project_service.apis]
}

locals {
  # Member strings (empty when rollups are off). splat + one() keeps these valid
  # against the count-0 resources.
  rollup_scheduler_sa_member = var.enable_rollups ? "serviceAccount:${one(google_service_account.rollup_scheduler[*].email)}" : ""
  rollup_dts_sa_member       = var.enable_rollups ? "serviceAccount:${one(google_project_service_identity.bigquerydatatransfer[*].email)}" : ""
}

# Read the source views (identity_map / cross_site_value) — scoped to the
# dataset, never project-wide.
resource "google_bigquery_dataset_iam_member" "rollup_scheduler_data_viewer" {
  count = var.enable_rollups ? 1 : 0

  project    = var.project_id
  dataset_id = google_bigquery_dataset.fgp.dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = local.rollup_scheduler_sa_member
}

# Write the identity rollup — TABLE-scoped dataEditor, so the scheduler can
# WRITE_TRUNCATE this one table and nothing else in the dataset.
resource "google_bigquery_table_iam_member" "rollup_scheduler_identity_editor" {
  count = var.enable_rollups ? 1 : 0

  project    = var.project_id
  dataset_id = google_bigquery_dataset.fgp.dataset_id
  table_id   = google_bigquery_table.rollup_identity_daily[0].table_id
  role       = "roles/bigquery.dataEditor"
  member     = local.rollup_scheduler_sa_member
}

# Write the cross-site rollup — TABLE-scoped dataEditor, same rationale.
resource "google_bigquery_table_iam_member" "rollup_scheduler_cross_site_editor" {
  count = var.enable_rollups ? 1 : 0

  project    = var.project_id
  dataset_id = google_bigquery_dataset.fgp.dataset_id
  table_id   = google_bigquery_table.rollup_cross_site_daily[0].table_id
  role       = "roles/bigquery.dataEditor"
  member     = local.rollup_scheduler_sa_member
}

# Run query jobs. jobUser has no dataset scope, so it is a project-level grant —
# it confers NO data access on its own (that comes only from the grants above).
resource "google_project_iam_member" "rollup_scheduler_job_user" {
  count = var.enable_rollups ? 1 : 0

  project = var.project_id
  role    = "roles/bigquery.jobUser"
  member  = local.rollup_scheduler_sa_member
}

# The DTS service agent impersonates the scheduler SA to run the transfer, so it
# needs token-creator on that SA (scoped to the single SA, not project-wide).
resource "google_service_account_iam_member" "rollup_dts_token_creator" {
  count = var.enable_rollups ? 1 : 0

  service_account_id = google_service_account.rollup_scheduler[0].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = local.rollup_dts_sa_member
}
