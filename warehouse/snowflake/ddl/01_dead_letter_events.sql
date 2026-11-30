-- Snowflake port of warehouse/ddl/dead_letter_events.sql. Loaded by the
-- dead-letter Firehose stream (FGP_FIREHOSE_DEADLETTER_STREAM). raw_payload stays
-- VARCHAR on purpose: a rejected payload may be invalid JSON.

CREATE TABLE IF NOT EXISTS ${database}.${schema}.DEAD_LETTER_EVENTS (
  error_id        VARCHAR       NOT NULL COMMENT 'Unique identifier for this dead-letter record.',
  received_at     TIMESTAMP_TZ  NOT NULL COMMENT 'Gateway ingestion time.',
  raw_payload     VARCHAR       NOT NULL COMMENT 'Untransformed event body as text — may be unparseable.',
  error_stage     VARCHAR                COMMENT 'decode | parse | validate | transform | load. Clustering column.',
  error_reason    VARCHAR                COMMENT 'Short machine-readable reason for the failure.',
  error_detail    VARCHAR                COMMENT 'Detailed error message / stack trace.',
  source_ip       VARCHAR                COMMENT 'Source IP address of the request.',
  ingest_pipeline VARCHAR                COMMENT 'Name/version of the pipeline that attempted ingestion.',
  attributes      VARIANT                COMMENT 'Additional structured metadata about the failed event.'
)
CLUSTER BY (TO_DATE(received_at), error_stage)
COMMENT = 'FGP dead-letter table (Snowflake port of BigQuery dead_letter_events).';
