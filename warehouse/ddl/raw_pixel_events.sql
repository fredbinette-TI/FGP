-- Canonical DDL for the raw_pixel_events landing table.
--
-- Terraform (infra/terraform) is the source of truth for `apply`. This file
-- documents intent and backs the DDL <-> schema parity check. Column names,
-- types, and modes MUST match infra/terraform/schemas/raw_pixel_events.json.
--
-- Replace ${project_id} / ${dataset_id} before running by hand.

CREATE TABLE IF NOT EXISTS `${project_id}.${dataset_id}.raw_pixel_events`
(
  event_id        STRING    NOT NULL OPTIONS (description = "Dedupe key — client/gateway-assigned UUID for the event."),
  received_at     TIMESTAMP NOT NULL OPTIONS (description = "Gateway ingestion time. Partition column."),
  event_timestamp TIMESTAMP          OPTIONS (description = "Client-reported event time."),
  event_name      STRING             OPTIONS (description = "Event name / type. Cluster column."),
  pixel_id        STRING             OPTIONS (description = "Tenant pixel identifier. Cluster column."),
  account_id      STRING             OPTIONS (description = "Tenant account identifier."),
  source_ip       STRING             OPTIONS (description = "Source IP address of the request."),
  user_agent      STRING             OPTIONS (description = "User-Agent header of the request."),
  raw_payload     JSON      NOT NULL OPTIONS (description = "Untransformed event body, stored as JSON for queryability."),
  http_headers    JSON               OPTIONS (description = "Request HTTP headers captured at ingestion."),
  ingest_pipeline STRING             OPTIONS (description = "Name/version of the pipeline that ingested the event."),
  schema_version  INT64              OPTIONS (description = "Schema version of the event payload."),
  ti_uid          STRING             OPTIONS (description = "Durable per-browser user id (ti_uid cookie)."),
  ti_global       STRING             OPTIONS (description = "Durable cross-property/global id (ti_global cookie)."),
  ti_sess         STRING             OPTIONS (description = "Session id (ti_sess cookie)."),
  email_sha256    STRING             OPTIONS (description = "Peppered HMAC-SHA256 of the normalized lead email; null when absent or un-peppered."),
  phone_sha256    STRING             OPTIONS (description = "Peppered HMAC-SHA256 of the normalized lead phone; null when absent or un-peppered."),
  device_fp        STRING            OPTIONS (description = "Peppered HMAC-SHA256 of the canonical device-fingerprint signals; weak fallback join key, null when absent or un-peppered."),
  device_fp_confidence  FLOAT64      OPTIONS (description = "Derived confidence [0,1] of the fingerprint's discriminating power; the cookieless re-link gate in identity_map. Null exactly when device_fp is null. Null on pre-v7 rows (treated as below-threshold: historical device_fp stitching stops)."),
  device_fp_ios_guarded BOOL         OPTIONS (description = "The Apple/Safari anti-fingerprinting guard fired: confidence capped and re-link disabled so distinct Apple devices don't false-merge. Null exactly when device_fp is null. Null on pre-v7 rows."),
  tracking_allowed BOOL              OPTIONS (description = "Whether tracking was permitted for this event (consent gate). False nulls the identity/PII/device_fp columns and excludes the row from the identity-resolution view. Null on pre-v5 rows (treated as allowed)."),
  consent_state    STRING            OPTIONS (description = "Resolved consent state (granted/denied) when a decision was made; null when unresolved."),
  consent_reason   STRING            OPTIONS (description = "Which signal decided consent (optout/gpc/dnt/payload/default); audit-only provenance for DSAR. Not an enforcement gate — tracking_allowed remains the boolean gate. Null when unresolved (pre-v8 rows)."),
  prev_page_url    STRING            OPTIONS (description = "Previous intra-session page URL, reconstructed server-side from the ti_page first-party cookie; null when unknown."),
  bot_flag         BOOL              OPTIONS (description = "Observe-only bot/abuse flag stamped at ingest (FGP-19). Operational metadata, not consent-gated (stamped even on a denied hit). Enforcement is downstream: identity_map excludes rows where bot_flag IS TRUE. Null on pre-v9 rows (treated as human/not-a-bot)."),
  bot_reason       STRING            OPTIONS (description = "Categorical provenance token for why bot_flag was set (ua:crawler/ua:automation/ua:empty/fp:headless); a bounded enum, never the raw User-Agent. Null when not a bot, the classifier is disabled, or on pre-v9 rows."),
  lead_value       FLOAT64           OPTIONS (description = "Standardized numeric value/score of the event (FGP-33) — the SUM/AVG value-rollup input; finite and >= 0. Commerce/intent metadata, not consent-gated. Null when absent/malformed or on pre-v10 rows."),
  listing          JSON              OPTIONS (description = "Structured listing object as sent (id/price/url/…), JSON-typed like raw_payload (FGP-33). Commerce/intent metadata, not consent-gated. Null unless a plain object or on pre-v10 rows."),
  vehicle          JSON              OPTIONS (description = "Structured vehicle attributes as sent (make/model/year/vin/…), JSON-typed like raw_payload (FGP-33). Commerce/intent metadata, not consent-gated. Null unless a plain object or on pre-v10 rows.")
)
PARTITION BY TIMESTAMP_TRUNC(received_at, DAY)
CLUSTER BY pixel_id, event_name
OPTIONS (
  require_partition_filter = true,
  labels = [("managed_by", "terraform")]
);
