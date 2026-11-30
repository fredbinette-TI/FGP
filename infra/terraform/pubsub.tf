# ---------------------------------------------------------------------------
# Pub/Sub ingest buffer (FGP-6)
#
# Gateway -> pixel_events topic -> BigQuery subscription -> raw_pixel_events.
# Messages that repeatedly fail the BigQuery write are dead-lettered to the
# pixel_events_dlq topic, which has its own pull subscription so dead-lettered
# messages are retained and inspectable (a bare DLQ topic silently drops them).
#
# All resources are gated on var.enable_pubsub via `count` so the module
# degrades to the current warehouse-only behaviour when the buffer is disabled.
# ---------------------------------------------------------------------------

# Main buffer topic the gateway publishes pixel events to.
resource "google_pubsub_topic" "pixel_events" {
  count = var.enable_pubsub ? 1 : 0

  project = var.project_id
  name    = var.topic_id
  labels  = local.common_labels

  message_retention_duration = var.message_retention_duration

  # Enable the Pub/Sub API before creating the topic (whole-resource depends_on
  # stays valid when enable_services yields an empty set).
  depends_on = [google_project_service.apis]
}

# Dead-letter topic for messages that repeatedly fail the BigQuery write.
resource "google_pubsub_topic" "pixel_events_dlq" {
  count = var.enable_pubsub ? 1 : 0

  project = var.project_id
  name    = var.dlq_topic_id
  labels  = local.common_labels

  message_retention_duration = var.message_retention_duration

  depends_on = [google_project_service.apis]
}

# BigQuery subscription: streams the buffer topic straight into raw_pixel_events.
resource "google_pubsub_subscription" "pixel_events_to_bq" {
  count = var.enable_pubsub ? 1 : 0

  project = var.project_id
  name    = var.bq_subscription_id
  topic   = google_pubsub_topic.pixel_events[0].id
  labels  = local.common_labels

  message_retention_duration = var.message_retention_duration
  ack_deadline_seconds       = var.ack_deadline_seconds

  # Never let the subscription itself expire — it is infra-managed.
  expiration_policy {
    ttl = ""
  }

  bigquery_config {
    # Format expected by Pub/Sub: {projectId}.{datasetId}.{tableId}
    table = "${google_bigquery_table.raw_pixel_events.project}.${google_bigquery_table.raw_pixel_events.dataset_id}.${google_bigquery_table.raw_pixel_events.table_id}"

    # Map top-level JSON keys of the message payload onto table columns.
    use_table_schema = true

    # Ignore payload keys with no matching column instead of failing the write.
    drop_unknown_fields = true

    # We do not persist Pub/Sub metadata columns; the payload carries the data.
    write_metadata = false
  }

  # Messages that repeatedly fail the BigQuery write (e.g. missing a REQUIRED
  # column or a bad timestamp) are routed to the DLQ instead of blocking the
  # subscription.
  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.pixel_events_dlq[0].id
    max_delivery_attempts = var.max_delivery_attempts
  }

  # The BigQuery subscription requires the BigQuery IAM grants to exist before
  # it can be created, and the DLQ publish grant before dead-lettering works.
  depends_on = [
    google_project_service.apis,
    google_bigquery_dataset_iam_member.pubsub_bq_data_editor,
    google_bigquery_dataset_iam_member.pubsub_bq_metadata_viewer,
    google_pubsub_topic_iam_member.pubsub_dlq_publisher,
  ]
}

# Retention / pull subscription on the DLQ so dead-lettered messages are kept
# and inspectable. Without a subscription the DLQ topic would drop messages.
resource "google_pubsub_subscription" "pixel_events_dlq_pull" {
  count = var.enable_pubsub ? 1 : 0

  project = var.project_id
  name    = var.dlq_subscription_id
  topic   = google_pubsub_topic.pixel_events_dlq[0].id
  labels  = local.common_labels

  message_retention_duration = var.message_retention_duration
  ack_deadline_seconds       = var.ack_deadline_seconds

  expiration_policy {
    ttl = ""
  }

  depends_on = [google_project_service.apis]
}

# ---------------------------------------------------------------------------
# Application-level (validate-stage) dead-letter path (FGP-11)
#
# Distinct from pixel_events_dlq above: that DLQ carries BigQuery-WRITE failures
# shaped like raw_pixel_events. This dedicated topic carries app-level VALIDATE-
# stage rejects shaped like dead_letter_events, streamed into that table by its
# own BigQuery subscription. Reusing pixel_events_dlq would mis-map its
# raw_pixel_events-shaped payloads, hence a separate topic.
#
# Gated on var.enable_pubsub via `count` like the rest of the buffer, so
# warehouse-only stays free.
# ---------------------------------------------------------------------------

resource "google_pubsub_topic" "app_deadletter" {
  count = var.enable_pubsub ? 1 : 0

  project = var.project_id
  name    = var.app_deadletter_topic_id
  labels  = local.common_labels

  message_retention_duration = var.message_retention_duration

  depends_on = [google_project_service.apis]
}

# BigQuery subscription: streams validate-stage rejects into dead_letter_events.
resource "google_pubsub_subscription" "app_deadletter_to_bq" {
  count = var.enable_pubsub ? 1 : 0

  project = var.project_id
  name    = var.app_deadletter_subscription_id
  topic   = google_pubsub_topic.app_deadletter[0].id
  labels  = local.common_labels

  message_retention_duration = var.message_retention_duration
  ack_deadline_seconds       = var.ack_deadline_seconds

  # Never let the subscription itself expire — it is infra-managed.
  expiration_policy {
    ttl = ""
  }

  bigquery_config {
    # Format expected by Pub/Sub: {projectId}.{datasetId}.{tableId}
    table = "${google_bigquery_table.dead_letter_events.project}.${google_bigquery_table.dead_letter_events.dataset_id}.${google_bigquery_table.dead_letter_events.table_id}"

    # Map top-level JSON keys of the message payload onto table columns.
    use_table_schema = true

    # Ignore payload keys with no matching column instead of failing the write.
    drop_unknown_fields = true

    # We do not persist Pub/Sub metadata columns; the payload carries the data.
    write_metadata = false
  }

  # The dataset-scoped BigQuery grants to the Pub/Sub service agent (created for
  # the raw_pixel_events subscription) also cover the dead_letter_events table,
  # so this subscription reuses them — no additional IAM needed.
  depends_on = [
    google_project_service.apis,
    google_bigquery_dataset_iam_member.pubsub_bq_data_editor,
    google_bigquery_dataset_iam_member.pubsub_bq_metadata_viewer,
  ]
}
