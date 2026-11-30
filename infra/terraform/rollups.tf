# ---------------------------------------------------------------------------
# Scheduled rollup tables (FGP-22 / E2)
#
#   identity_map / cross_site_value  ──scheduled query (DTS)──▶  rollup_* tables
#        (gated VIEWS, derive-on-read)   WRITE_TRUNCATE, daily     (day-partitioned)
#                                        as the scheduler SA
#
# Small, day-partitioned rollups materialized from the gated VIEWS so dashboards
# stop re-scanning raw_pixel_events. Each rollup is fed by ONE BigQuery scheduled
# query (google_bigquery_data_transfer_config, data_source_id = "scheduled_query")
# that runs as a dedicated least-privilege scheduler SA and WRITE_TRUNCATEs the
# whole table over a rolling received_at window each run.
#
# Everything is gated on var.enable_rollups via `count`, so a default apply
# provisions NOTHING here and is byte-for-byte unchanged / unbilled (matches the
# enable_cloud_armor / enable_dashboard_api opt-in convention). The scheduler-SA
# IAM grants + the bigquerydatatransfer service identity live in iam.tf (also
# gated).
#
# Privacy note (residual surface): unlike the live views, a materialized rollup
# does NOT propagate a base-table DELETE instantly. Mitigations: it reads only
# the gated views, stores only hashes-free COUNTs (no raw PII), rebuilds via
# WRITE_TRUNCATE each run (bounded staleness), and carries partition expiry.
# ---------------------------------------------------------------------------

locals {
  # Partition-expiry backstop for the rollups: anything older than the rolling
  # window auto-drops even if a scheduled rebuild is skipped. Derived from the
  # (already-integer) rollup window months. 30.4375 = avg days/month (matches
  # the raw_pixel_events retention derivation in main.tf).
  rollup_partition_expiration_ms = ceil(local.rollup_window_months * 30.4375) * 24 * 60 * 60 * 1000
}

# Daily identity-activity rollup (day, resolved_identities, identity_edges).
# Pre-created here (partitioning + require_partition_filter + clustering) so the
# scheduled query only writes DATA into it via WRITE_TRUNCATE — the load never
# redefines the table's shape. deletion_protection = false: the table is fully
# re-derivable from the gated view by a single scheduled run, so it is cheap to
# recreate and must not block teardown of an opt-in feature.
resource "google_bigquery_table" "rollup_identity_daily" {
  count = var.enable_rollups ? 1 : 0

  project             = var.project_id
  dataset_id          = google_bigquery_dataset.fgp.dataset_id
  table_id            = var.rollup_identity_table
  deletion_protection = false

  schema = file("${path.module}/schemas/rollup_identity_daily.json")

  time_partitioning {
    type          = "DAY"
    field         = "day"
    expiration_ms = local.rollup_partition_expiration_ms
  }

  require_partition_filter = true

  clustering = ["day"]

  labels = local.common_labels
}

# Daily cross-site footprint rollup (day, distinct_persons, cross_site_persons,
# distinct_sites, event_count). Pre-created like the identity rollup above.
resource "google_bigquery_table" "rollup_cross_site_daily" {
  count = var.enable_rollups ? 1 : 0

  project             = var.project_id
  dataset_id          = google_bigquery_dataset.fgp.dataset_id
  table_id            = var.rollup_cross_site_table
  deletion_protection = false

  schema = file("${path.module}/schemas/rollup_cross_site_daily.json")

  time_partitioning {
    type          = "DAY"
    field         = "day"
    expiration_ms = local.rollup_partition_expiration_ms
  }

  require_partition_filter = true

  clustering = ["day"]

  labels = local.common_labels
}

# Dedicated least-privilege identity the scheduled queries run as. Granted (in
# iam.tf) dataset dataViewer (read the source views), table-scoped dataEditor on
# ONLY the two rollup tables (write the results), and project jobUser (run the
# jobs). Never the default project SA, and never a project-wide dataEditor.
resource "google_service_account" "rollup_scheduler" {
  count = var.enable_rollups ? 1 : 0

  project = var.project_id
  # SA account_ids forbid underscores, so hyphenate the dataset id (fgp_raw ->
  # fgp-raw). Keep the dataset short enough that "<dataset>-rollup-sched" stays
  # within the 30-char account_id limit.
  account_id   = "${replace(var.dataset_id, "_", "-")}-rollup-sched"
  display_name = "FGP rollup scheduler SA (${var.dataset_id})"
}

# Scheduled query feeding rollup_identity_daily. Runs as the scheduler SA over
# the rolling window; WRITE_TRUNCATE makes each run a full idempotent rebuild
# from the gated identity_map view.
resource "google_bigquery_data_transfer_config" "rollup_identity_daily" {
  count = var.enable_rollups ? 1 : 0

  project      = var.project_id
  display_name = "fgp-rollup-identity-daily"
  # location MUST equal the dataset location or the transfer errors.
  location               = var.location
  data_source_id         = "scheduled_query"
  schedule               = var.rollup_schedule
  destination_dataset_id = google_bigquery_dataset.fgp.dataset_id
  service_account_name   = google_service_account.rollup_scheduler[0].email

  params = {
    query                           = local.rollup_identity_daily_sql
    destination_table_name_template = var.rollup_identity_table
    write_disposition               = "WRITE_TRUNCATE"
  }

  # The destination table must exist, and the SA must be able to run the job,
  # read the source view, write the rollup, and be impersonated by the DTS
  # service agent — before the first scheduled run. IAM propagation can still
  # make the first run fail transiently (see iam.tf).
  depends_on = [
    google_bigquery_table.rollup_identity_daily,
    google_project_iam_member.rollup_scheduler_job_user,
    google_bigquery_dataset_iam_member.rollup_scheduler_data_viewer,
    google_bigquery_table_iam_member.rollup_scheduler_identity_editor,
    google_service_account_iam_member.rollup_dts_token_creator,
  ]
}

# Scheduled query feeding rollup_cross_site_daily. Same contract as above over
# the gated cross_site_value view.
resource "google_bigquery_data_transfer_config" "rollup_cross_site_daily" {
  count = var.enable_rollups ? 1 : 0

  project      = var.project_id
  display_name = "fgp-rollup-cross-site-daily"
  # location MUST equal the dataset location or the transfer errors.
  location               = var.location
  data_source_id         = "scheduled_query"
  schedule               = var.rollup_schedule
  destination_dataset_id = google_bigquery_dataset.fgp.dataset_id
  service_account_name   = google_service_account.rollup_scheduler[0].email

  params = {
    query                           = local.rollup_cross_site_daily_sql
    destination_table_name_template = var.rollup_cross_site_table
    write_disposition               = "WRITE_TRUNCATE"
  }

  depends_on = [
    google_bigquery_table.rollup_cross_site_daily,
    google_project_iam_member.rollup_scheduler_job_user,
    google_bigquery_dataset_iam_member.rollup_scheduler_data_viewer,
    google_bigquery_table_iam_member.rollup_scheduler_cross_site_editor,
    google_service_account_iam_member.rollup_dts_token_creator,
  ]
}
