-- Scheduled-query BODY for rollup_cross_site_daily (EPIC E, FGP-22).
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
-- What it does: materializes daily cross-site footprint metrics for the
-- dashboard so it stops re-scanning the views over raw_pixel_events. Column list
-- + order MUST match rollup_cross_site_daily's schema (day, distinct_persons,
-- cross_site_persons, distinct_sites, event_count) or the WRITE_TRUNCATE load
-- fails.
--
-- Reads the cross_site_value VIEW, NEVER raw_pixel_events, so the consent gate
-- (tracking_allowed), bot exclusion (bot_flag) and cookieless device_fp re-link
-- gate are inherited and cannot drift. Because the view is derive-on-read, a full
-- WRITE_TRUNCATE rebuild each run re-derives from the gated view, so DSAR deletes
-- / opt-outs on the base table clear from this rollup within one schedule
-- interval.
--
-- Cost bound: the rolling received_at floor below is the ONLY footprint bound
-- (a scheduled query has no maximumBytesBilled knob). It ALSO satisfies the
-- require_partition_filter that propagates from raw_pixel_events through the
-- view — drop it and the job hard-errors (fail-safe).
--
-- Metric grain: distinct_persons / cross_site_persons / distinct_sites are
-- per-day COUNT(DISTINCT ...) values — a display grain, NOT summable across
-- days (double counts persons/sites active on multiple days). event_count is a
-- distinct event id per day and IS additive across days.

WITH events AS (
  SELECT
    DATE(received_at) AS day,
    master_person_id,
    pixel_id,
    event_id
  FROM `${project_id}.${dataset_id}.cross_site_value`
  WHERE received_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${window_months} MONTH)
),
-- Per (day, person) site reach, so "cross-site" persons = those on >1 site that
-- day. This second grain cannot be derived from the day-level distinct counts.
per_person_day AS (
  SELECT
    day,
    master_person_id,
    COUNT(DISTINCT pixel_id) AS site_count
  FROM events
  GROUP BY day, master_person_id
),
cross_site AS (
  SELECT
    day,
    COUNT(*) AS cross_site_persons
  FROM per_person_day
  WHERE site_count > 1
  GROUP BY day
),
daily AS (
  SELECT
    day,
    COUNT(DISTINCT master_person_id) AS distinct_persons,
    COUNT(DISTINCT pixel_id) AS distinct_sites,
    COUNT(DISTINCT event_id) AS event_count
  FROM events
  GROUP BY day
)
SELECT
  d.day,
  d.distinct_persons,
  COALESCE(c.cross_site_persons, 0) AS cross_site_persons,
  d.distinct_sites,
  d.event_count
FROM daily AS d
LEFT JOIN cross_site AS c USING (day)
ORDER BY d.day
