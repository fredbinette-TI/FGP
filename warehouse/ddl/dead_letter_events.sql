-- Canonical DDL for the dead_letter_events table.
--
-- Terraform (infra/terraform) is the source of truth for `apply`. This file
-- documents intent and backs the DDL <-> schema parity check. Column names,
-- types, and modes MUST match infra/terraform/schemas/dead_letter_events.json.
--
-- raw_payload is STRING (not JSON) on purpose: a rejected payload may be
-- unparseable / invalid JSON, so it must always store.
--
-- Replace ${project_id} / ${dataset_id} before running by hand.

CREATE TABLE IF NOT EXISTS `${project_id}.${dataset_id}.dead_letter_events`
(
  error_id        STRING    NOT NULL OPTIONS (description = "Unique identifier for this dead-letter record."),
  received_at     TIMESTAMP NOT NULL OPTIONS (description = "Gateway ingestion time. Partition column."),
  raw_payload     STRING    NOT NULL OPTIONS (description = "Untransformed event body as STRING — payload may be unparseable / invalid JSON."),
  error_stage     STRING             OPTIONS (description = "Pipeline stage that rejected the event: decode | parse | validate | transform | load. Cluster column."),
  error_reason    STRING             OPTIONS (description = "Short machine-readable reason for the failure."),
  error_detail    STRING             OPTIONS (description = "Detailed error message / stack trace."),
  source_ip       STRING             OPTIONS (description = "Source IP address of the request."),
  ingest_pipeline STRING             OPTIONS (description = "Name/version of the pipeline that attempted ingestion."),
  attributes      JSON               OPTIONS (description = "Additional structured metadata about the failed event.")
)
PARTITION BY TIMESTAMP_TRUNC(received_at, DAY)
CLUSTER BY error_stage
OPTIONS (
  labels = [("managed_by", "terraform")]
);
