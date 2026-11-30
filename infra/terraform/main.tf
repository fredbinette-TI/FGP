locals {
  common_labels = {
    env        = var.env
    managed_by = "terraform"
  }

  # Effective raw_pixel_events partition expiry (D3 retention).
  # partition_expiration_days is an explicit day-count OVERRIDE; when unset,
  # derive the day-count from retention_months (25 mo => ceil(25 * 30.4375) =
  # 761 days). A ternary is required here — coalesce() rejects a null first arg.
  raw_partition_expiration_days = var.partition_expiration_days != null ? var.partition_expiration_days : ceil(var.retention_months * 30.4375)
  raw_partition_expiration_ms   = local.raw_partition_expiration_days * 24 * 60 * 60 * 1000

  # dead_letter_events partition expiry. This table may hold unredacted PII with
  # no hashed key to purge on, so bounded expiry is its only erasure lever.
  deadletter_partition_expiration_ms = var.deadletter_retention_days == null ? null : var.deadletter_retention_days * 24 * 60 * 60 * 1000

  # Identity-resolution view body, rendered from the canonical DDL doc.
  identity_map_view_sql = templatefile("${path.module}/../../warehouse/ddl/identity_map.sql", {
    project_id = var.project_id
    dataset_id = var.dataset_id
  })

  # Master-person-id view body (EPIC D, D1), rendered from its canonical DDL
  # doc. Built on top of identity_map (see the resource below).
  person_map_view_sql = templatefile("${path.module}/../../warehouse/ddl/person_map.sql", {
    project_id = var.project_id
    dataset_id = var.dataset_id
  })

  # Cross-site value view body (EPIC E), rendered from its canonical DDL doc.
  # Built on top of person_map (identity) joined back to raw_pixel_events (the
  # site dimension) — see the resource below.
  cross_site_value_view_sql = templatefile("${path.module}/../../warehouse/ddl/cross_site_value.sql", {
    project_id = var.project_id
    dataset_id = var.dataset_id
  })

  # Rollup rolling-window bound (EPIC E, FGP-22). Defaults to the raw retention
  # window so the rollup never scans further back than the base table retains.
  # ceil() forces an INTEGER month count — INTERVAL <n> MONTH rejects a fraction,
  # and retention_months only validates > 0 (may be fractional).
  rollup_window_months = ceil(var.rollup_window_months != null ? var.rollup_window_months : var.retention_months)

  # Scheduled-query bodies for the daily rollups, rendered from the canonical
  # SELECT files in warehouse/rollups/ (kept OUTSIDE warehouse/ddl/ so the
  # DDL<->schema parity check never mis-parses a non-CREATE-TABLE body). Each
  # reads the gated VIEWS (never raw_pixel_events) and carries the rolling
  # received_at floor that satisfies require_partition_filter. Rendered
  # unconditionally (cheap, no provider calls); only referenced by the
  # count-gated data-transfer configs in rollups.tf.
  rollup_identity_daily_sql = templatefile("${path.module}/../../warehouse/rollups/rollup_identity_daily.sql", {
    project_id    = var.project_id
    dataset_id    = var.dataset_id
    window_months = local.rollup_window_months
  })

  rollup_cross_site_daily_sql = templatefile("${path.module}/../../warehouse/rollups/rollup_cross_site_daily.sql", {
    project_id    = var.project_id
    dataset_id    = var.dataset_id
    window_months = local.rollup_window_months
  })
}

resource "google_bigquery_dataset" "fgp" {
  project    = var.project_id
  dataset_id = var.dataset_id
  location   = var.location

  # A warehouse dataset should never be wiped by a `terraform destroy` unless
  # the operator explicitly opts in.
  delete_contents_on_destroy = var.delete_contents_on_destroy

  labels = local.common_labels

  # Ensure the BigQuery API is enabled before the dataset is created. Depend on
  # the whole for_each resource (not a single keyed instance) so this stays
  # valid when enable_services=false yields an empty map.
  depends_on = [google_project_service.apis]
}

# Landing / append-only table that pixel events are streamed into.
resource "google_bigquery_table" "raw_pixel_events" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.fgp.dataset_id
  table_id            = "raw_pixel_events"
  deletion_protection = var.deletion_protection

  schema = file("${path.module}/schemas/raw_pixel_events.json")

  time_partitioning {
    type          = "DAY"
    field         = "received_at"
    expiration_ms = local.raw_partition_expiration_ms
  }

  require_partition_filter = true

  clustering = ["pixel_id", "event_name"]

  labels = local.common_labels
}

# Identity-resolution model: a declarative VIEW over raw_pixel_events that
# stitches the several identifiers into a resolved canonical id and emits the
# identity-graph co-occurrence edges. Consent-enforced at read time (rows with
# tracking_allowed = FALSE are excluded). The SQL lives in warehouse/ddl so it
# doubles as documentation; templatefile injects the project/dataset. A view
# holds no data, so deletion_protection is disabled (cheap to recreate).
resource "google_bigquery_table" "identity_map" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.fgp.dataset_id
  table_id            = "identity_map"
  deletion_protection = false

  view {
    query          = local.identity_map_view_sql
    use_legacy_sql = false
  }

  labels = local.common_labels

  # The view references the base table; create it first.
  depends_on = [google_bigquery_table.raw_pixel_events]
}

# Master Person ID model (EPIC D, ticket D1): a declarative VIEW over the
# identity_map graph that collapses the UUID identifiers (ti_uid, ti_global)
# sharing a strong hashed identity (email_sha256 / phone_sha256) under one master
# person id. Built ON TOP OF identity_map so it inherits the consent gate and the
# cookieless device_fp re-link gate for free (and cannot drift from them). Its
# output columns are coupled to identity_map's edge column names — keep the two
# in sync (see warehouse/ddl/person_map.sql). The SQL lives in warehouse/ddl so
# it doubles as documentation; templatefile injects the project/dataset. A view
# holds no data, so deletion_protection is disabled (cheap to recreate).
resource "google_bigquery_table" "person_map" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.fgp.dataset_id
  table_id            = "person_map"
  deletion_protection = false

  view {
    query          = local.person_map_view_sql
    use_legacy_sql = false
  }

  labels = local.common_labels

  # The view references identity_map; create that first.
  depends_on = [google_bigquery_table.identity_map]
}

# Cross-Site Value model (EPIC E): a declarative VIEW that answers the cross-site
# value question — for a resolved person, which distinct sites/tenants they
# touched and how often. It is built ON TOP OF person_map (the UUID -> master
# mapping) and joined back to raw_pixel_events for the site dimension (pixel_id /
# account_id / event_name), re-applying the read-time consent + bot gates on that
# join so a person's non-anchor events cannot smuggle denied/bot rows back in.
# Inherits person_map's consent / bot / device_fp gates for free (and cannot
# drift from them). Its body reads person_map's and raw_pixel_events' columns by
# name — keep the three in sync (see warehouse/ddl/cross_site_value.sql). The SQL
# lives in warehouse/ddl so it doubles as documentation; templatefile injects the
# project/dataset. A view holds no data, so deletion_protection is disabled.
resource "google_bigquery_table" "cross_site_value" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.fgp.dataset_id
  table_id            = "cross_site_value"
  deletion_protection = false

  view {
    query          = local.cross_site_value_view_sql
    use_legacy_sql = false
  }

  labels = local.common_labels

  # The view references both person_map (identity) and raw_pixel_events (the site
  # dimension); create both upstreams first.
  depends_on = [
    google_bigquery_table.person_map,
    google_bigquery_table.raw_pixel_events,
  ]
}

# Dead-letter table for events that fail decode / parse / validate / transform / load.
resource "google_bigquery_table" "dead_letter_events" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.fgp.dataset_id
  table_id            = "dead_letter_events"
  deletion_protection = var.deletion_protection

  schema = file("${path.module}/schemas/dead_letter_events.json")

  time_partitioning {
    type          = "DAY"
    field         = "received_at"
    expiration_ms = local.deadletter_partition_expiration_ms
  }

  clustering = ["error_stage"]

  labels = local.common_labels
}
