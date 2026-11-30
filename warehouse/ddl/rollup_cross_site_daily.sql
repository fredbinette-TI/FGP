-- Canonical DDL for the rollup_cross_site_daily table (EPIC E, FGP-22).
--
-- Terraform (infra/terraform/rollups.tf) is the source of truth for `apply`.
-- This file documents intent and backs the DDL <-> schema parity check. Column
-- names, types, and modes MUST match infra/terraform/schemas/rollup_cross_site_daily.json.
--
-- A small, day-partitioned MATERIALIZED rollup of daily cross-site footprint
-- metrics, populated by the scheduled query in
-- warehouse/rollups/rollup_cross_site_daily.sql (which reads the cross_site_value
-- VIEW, never raw_pixel_events, so it inherits the consent + bot + re-link gates
-- and cannot drift). Dashboards read this instead of re-scanning the views.
--
-- require_partition_filter = true forces every read to constrain `day` (bounds
-- scan cost, matching raw_pixel_events). WRITE_TRUNCATE each run makes the
-- rebuild idempotent, so DSAR deletes / opt-outs on the base table clear within
-- one schedule interval; partition expiry bounds staleness of any residual copy.
--
-- NOTE: distinct_persons / cross_site_persons / distinct_sites are per-day
-- COUNT(DISTINCT ...) values — a display grain that is NOT summable across days.
-- event_count is additive.
--
-- Replace ${project_id} / ${dataset_id} before running by hand.

CREATE TABLE IF NOT EXISTS `${project_id}.${dataset_id}.rollup_cross_site_daily`
(
  day                DATE           OPTIONS (description = "UTC calendar day (partition + display grain), derived from received_at. NULLABLE (never null in practice) so the scheduled-query WRITE_TRUNCATE load never hits a REQUIRED-mode mismatch."),
  distinct_persons   INT64          OPTIONS (description = "COUNT(DISTINCT master_person_id) resolved on the day. Display-grain distinct — NOT summable across days."),
  cross_site_persons INT64          OPTIONS (description = "Distinct persons who touched more than one distinct site (pixel_id) on the day. Display-grain distinct — NOT summable across days."),
  distinct_sites     INT64          OPTIONS (description = "COUNT(DISTINCT pixel_id) touched on the day. Display-grain distinct — NOT summable across days."),
  event_count        INT64          OPTIONS (description = "COUNT(DISTINCT event_id) attributed to a resolved person on the day (additive across days).")
)
PARTITION BY day
CLUSTER BY day
OPTIONS (
  require_partition_filter = true,
  labels = [("managed_by", "terraform")]
);
