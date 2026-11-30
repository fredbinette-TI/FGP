-- Canonical DDL for the rollup_identity_daily table (EPIC E, FGP-22).
--
-- Terraform (infra/terraform/rollups.tf) is the source of truth for `apply`.
-- This file documents intent and backs the DDL <-> schema parity check. Column
-- names, types, and modes MUST match infra/terraform/schemas/rollup_identity_daily.json.
--
-- A small, day-partitioned MATERIALIZED rollup of daily identity-resolution
-- activity, populated by the scheduled query in
-- warehouse/rollups/rollup_identity_daily.sql (which reads the identity_map VIEW,
-- never raw_pixel_events, so it inherits the consent + bot gates and cannot
-- drift). Dashboards read this instead of re-scanning raw_pixel_events.
--
-- require_partition_filter = true forces every read to constrain `day` (bounds
-- scan cost, matching raw_pixel_events). WRITE_TRUNCATE each run makes the
-- rebuild idempotent, so DSAR deletes / opt-outs on the base table clear within
-- one schedule interval; partition expiry bounds staleness of any residual copy.
--
-- Replace ${project_id} / ${dataset_id} before running by hand.

CREATE TABLE IF NOT EXISTS `${project_id}.${dataset_id}.rollup_identity_daily`
(
  day                 DATE           OPTIONS (description = "UTC calendar day (partition + display grain), derived from received_at. NULLABLE (never null in practice) so the scheduled-query WRITE_TRUNCATE load never hits a REQUIRED-mode mismatch."),
  resolved_identities INT64          OPTIONS (description = "COUNT(DISTINCT resolved_id) for the day. A display-grain distinct — NOT summable across days."),
  identity_edges      INT64          OPTIONS (description = "COUNT(*) of identity_map co-occurrence edges observed on the day (additive across days).")
)
PARTITION BY day
CLUSTER BY day
OPTIONS (
  require_partition_filter = true,
  labels = [("managed_by", "terraform")]
);
