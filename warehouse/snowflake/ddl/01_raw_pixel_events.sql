-- Snowflake port of warehouse/ddl/raw_pixel_events.sql (append-only landing
-- table). Column names/order and semantics are IDENTICAL to the BigQuery table;
-- see that file for the per-column descriptions.
--
-- Loaded by Amazon Data Firehose → Snowflake (Snowpipe Streaming): Firehose maps
-- each record's top-level JSON keys (the collector's Envelope) onto these
-- columns, so a new Envelope field needs a column here first.
--
-- Type mapping: STRING→VARCHAR, INT64→NUMBER, FLOAT64→FLOAT, BOOL→BOOLEAN,
-- JSON→VARIANT, TIMESTAMP→TIMESTAMP_TZ (values arrive as UTC ISO-8601 'Z').
--
-- BigQuery's day partition + require_partition_filter has no Snowflake
-- equivalent; the clustering key gives the same pruning for received_at-bounded
-- queries, and cost is capped by the warehouse/resource monitor instead.
-- Retention (BigQuery partition expiry) is the FGP_RETENTION task in tasks/.

CREATE TABLE IF NOT EXISTS ${database}.${schema}.RAW_PIXEL_EVENTS (
  event_id              VARCHAR       NOT NULL COMMENT 'Dedupe key — client/gateway-assigned UUID for the event.',
  received_at           TIMESTAMP_TZ  NOT NULL COMMENT 'Gateway ingestion time. Clustering column.',
  event_timestamp       TIMESTAMP_TZ           COMMENT 'Client-reported event time.',
  event_name            VARCHAR                COMMENT 'Event name / type. Clustering column.',
  pixel_id              VARCHAR                COMMENT 'Tenant pixel identifier. Clustering column.',
  account_id            VARCHAR                COMMENT 'Tenant account identifier.',
  source_ip             VARCHAR                COMMENT 'Source IP address of the request.',
  user_agent            VARCHAR                COMMENT 'User-Agent header of the request.',
  raw_payload           VARIANT       NOT NULL COMMENT 'Untransformed (PII-redacted) event body.',
  http_headers          VARIANT                COMMENT 'Request HTTP headers captured at ingestion.',
  ingest_pipeline       VARCHAR                COMMENT 'Name/version of the pipeline that ingested the event.',
  schema_version        NUMBER                 COMMENT 'Schema version of the event payload.',
  ti_uid                VARCHAR                COMMENT 'Durable per-browser user id (ti_uid cookie).',
  ti_global             VARCHAR                COMMENT 'Durable cross-property/global id (ti_global cookie).',
  ti_sess               VARCHAR                COMMENT 'Session id (ti_sess cookie).',
  email_sha256          VARCHAR                COMMENT 'Peppered HMAC-SHA256 of the normalized lead email.',
  phone_sha256          VARCHAR                COMMENT 'Peppered HMAC-SHA256 of the normalized lead phone.',
  device_fp             VARCHAR                COMMENT 'Peppered HMAC-SHA256 of the canonical device-fingerprint signals.',
  device_fp_confidence  FLOAT                  COMMENT 'Fingerprint confidence [0,1]; the cookieless re-link gate.',
  device_fp_ios_guarded BOOLEAN                COMMENT 'Apple/Safari anti-fingerprinting guard fired.',
  tracking_allowed      BOOLEAN                COMMENT 'Consent gate; FALSE excludes the row from identity views.',
  consent_state         VARCHAR                COMMENT 'Resolved consent state (granted/denied).',
  consent_reason        VARCHAR                COMMENT 'Which signal decided consent (audit only).',
  prev_page_url         VARCHAR                COMMENT 'Previous intra-session page URL (ti_page cookie).',
  bot_flag              BOOLEAN                COMMENT 'Observe-only bot/abuse flag; identity views exclude TRUE.',
  bot_reason            VARCHAR                COMMENT 'Bounded bot-reason token; NULL when not a bot.',
  lead_value            FLOAT                  COMMENT 'Standardized numeric value/score of the event (>= 0).',
  listing               VARIANT                COMMENT 'Structured listing object as sent.',
  vehicle               VARIANT                COMMENT 'Structured vehicle attributes as sent.'
)
CLUSTER BY (TO_DATE(received_at), pixel_id, event_name)
COMMENT = 'FGP pixel landing table (Snowflake port of BigQuery raw_pixel_events).';
