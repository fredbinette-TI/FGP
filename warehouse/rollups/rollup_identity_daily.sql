-- Scheduled-query BODY for rollup_identity_daily (EPIC E, FGP-22).
--
-- This file is the SELECT BODY of a BigQuery scheduled query (a bare SELECT, no
-- CREATE). It lives OUTSIDE warehouse/ddl/ on purpose: the DDL<->schema parity
-- check (scripts/validate_schemas.py) only parses CREATE TABLE files in ddl/, so
-- a non-CREATE body here is never mis-parsed (mirrors warehouse/dsar/).
--
-- Terraform is the source of truth for `apply`: infra/terraform/main.tf renders
-- this file via templatefile into the scheduled query params of the
-- google_bigquery_data_transfer_config in rollups.tf. To run it BY HAND,
-- substitute the three placeholders below.
--
-- What it does: materializes daily identity-resolution activity for the
-- dashboard so it stops re-scanning raw_pixel_events. Column list + order MUST
-- match rollup_identity_daily's schema (day, resolved_identities,
-- identity_edges) or the WRITE_TRUNCATE load fails.
--
-- Reads the identity_map VIEW, NEVER raw_pixel_events, so the consent gate
-- (tracking_allowed) and bot exclusion (bot_flag) are inherited and cannot
-- drift. Because the view is derive-on-read, a full WRITE_TRUNCATE rebuild each
-- run re-derives from the gated view, so DSAR deletes / opt-outs on the base
-- table clear from this rollup within one schedule interval.
--
-- Cost bound: the rolling received_at floor below is the ONLY footprint bound
-- (a scheduled query has no maximumBytesBilled knob). It ALSO satisfies the
-- require_partition_filter that propagates from raw_pixel_events through the
-- view — drop it and the job hard-errors (fail-safe).

SELECT
  DATE(received_at) AS day,
  COUNT(DISTINCT resolved_id) AS resolved_identities,
  COUNT(*) AS identity_edges
FROM `${project_id}.${dataset_id}.identity_map`
WHERE received_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${window_months} MONTH)
GROUP BY day
ORDER BY day
