-- Identity-resolution model over raw_pixel_events (EPIC D).
--
-- This file is the VIEW BODY (a bare SELECT). Terraform is the source of truth
-- for `apply`: infra/terraform/main.tf renders this file via templatefile into a
-- `google_bigquery_table` view resource (its `view.query` must be a query, not a
-- CREATE statement). To create the view BY HAND, substitute the two placeholders
-- and wrap it:
--
--   CREATE VIEW `${project_id}.${dataset_id}.identity_map` AS
--   <the query below>
--
-- What it does: stitches the several identifiers collected by the pixel into a
-- resolved canonical id and emits the identity-graph EDGES (co-occurrence pairs
-- observed on the same event).
--
-- Consent at read time: rows with tracking_allowed = FALSE are EXCLUDED, so a
-- denied/opted-out event never contributes to the graph. NULL tracking_allowed
-- (pre-v5 rows, which predate the consent column) is treated as allowed.
--
-- Bot/abuse exclusion at read time (FGP-19): rows flagged bot_flag = TRUE at
-- ingest are EXCLUDED here too, so declared crawlers / automation clients never
-- stitch into the identity graph. This is where the observe-only ingest flag is
-- actually ENFORCED — the raw row is retained, so the exclusion is fully
-- reversible (re-run the view). NULL/absent bot_flag (pre-v9 rows) is treated as
-- human, matching the `IS NOT FALSE` convention used for tracking_allowed.
--
-- Cookieless re-link gate (FGP-15): device_fp is a WEAK, cookie-blocked-browser
-- fallback, so it stitches identities ONLY when its derived confidence clears
-- the re-link threshold AND the Apple/Safari anti-fingerprinting guard did NOT
-- fire:
--   COALESCE(device_fp_confidence, 0) >= 0.5 AND device_fp_ios_guarded IS NOT TRUE
-- (0.5 mirrors FP_RELINK_THRESHOLD in src/scoring.ts — keep the two in sync.)
-- A gated-out device_fp is removed from BOTH the resolved id and the
-- co-occurrence edges, so a low-confidence or Apple print never false-merges two
-- identities. PRE-v7 rows have NULL device_fp_confidence; COALESCE(...,0) treats
-- NULL as below-threshold, i.e. historical device_fp stitching STOPS. That is
-- the stricter, safer privacy default (behavior change for old rows); the
-- continuity alternative would be `device_fp_confidence IS NULL OR >= 0.5`.
--
-- Resolved id priority (most stable / highest-signal first):
--   email_sha256 > phone_sha256 > ti_global > ti_uid > device_fp
-- This is a per-event deterministic pick. A full connected-components stitch
-- (transitively merging ids that never co-occur on one event) is DOWNSTREAM
-- scheduled work — consistent with the "downstream pipeline is out of scope for
-- this IaC" boundary in warehouse/README.md.
--
-- Cost control: raw_pixel_events sets require_partition_filter = true, so every
-- query THROUGH this view must still constrain received_at (kept as a column
-- here precisely so callers can filter on it).

WITH consented AS (
  SELECT
    event_id,
    received_at,
    ti_uid,
    ti_global,
    email_sha256,
    phone_sha256,
    device_fp,
    device_fp_confidence,
    device_fp_ios_guarded
  FROM `${project_id}.${dataset_id}.raw_pixel_events`
  -- Exclude consent-denied rows; NULL (pre-v5) is treated as allowed.
  WHERE tracking_allowed IS NOT FALSE
    -- Exclude ingest-flagged bots (FGP-19); NULL/absent (pre-v9) is human.
    AND bot_flag IS NOT TRUE
),
gated AS (
  SELECT
    event_id,
    received_at,
    ti_uid,
    ti_global,
    email_sha256,
    phone_sha256,
    -- Cookieless re-link gate: only a high-confidence, non-Apple-guarded print
    -- is usable as a join key. Everything else collapses device_fp to NULL, so
    -- it drops out of BOTH resolved_id and the edges below.
    CASE
      WHEN COALESCE(device_fp_confidence, 0) >= 0.5
       AND device_fp_ios_guarded IS NOT TRUE
      THEN device_fp
    END AS device_fp
  FROM consented
),
resolved AS (
  SELECT
    event_id,
    received_at,
    -- Deterministic canonical id by priority.
    COALESCE(email_sha256, phone_sha256, ti_global, ti_uid, device_fp) AS resolved_id,
    email_sha256,
    phone_sha256,
    ti_global,
    ti_uid,
    device_fp
  FROM gated
),
-- One row per (event, identifier present on it), tagged with the id type.
ids AS (
  SELECT
    event_id,
    received_at,
    resolved_id,
    id.id_type,
    id.id_value
  FROM resolved,
  UNNEST([
    STRUCT('email_sha256' AS id_type, email_sha256 AS id_value),
    STRUCT('phone_sha256' AS id_type, phone_sha256 AS id_value),
    STRUCT('ti_global'    AS id_type, ti_global    AS id_value),
    STRUCT('ti_uid'       AS id_type, ti_uid        AS id_value),
    STRUCT('device_fp'    AS id_type, device_fp     AS id_value)
  ]) AS id
  WHERE id.id_value IS NOT NULL
)
-- Undirected co-occurrence edges: each unordered pair of identifiers seen on the
-- same event, carrying that event's resolved canonical id. Single-identifier
-- events yield no edge (nothing to stitch).
--
-- DOWNSTREAM COUPLING: warehouse/ddl/person_map.sql (the D1 master-person-id
-- view) reads these edge columns by name (received_at, event_id, id_type_a,
-- id_value_a, id_type_b, id_value_b). Renaming/reordering them here silently
-- breaks person_map — update both in the same change.
SELECT
  a.received_at AS received_at,
  a.event_id    AS event_id,
  a.resolved_id AS resolved_id,
  a.id_type     AS id_type_a,
  a.id_value    AS id_value_a,
  b.id_type     AS id_type_b,
  b.id_value    AS id_value_b
FROM ids AS a
JOIN ids AS b
  ON a.event_id = b.event_id
  AND a.received_at = b.received_at
  -- Order the pair by (type,value) so each undirected edge appears once and no
  -- identifier pairs with itself.
  AND CONCAT(a.id_type, a.id_value) < CONCAT(b.id_type, b.id_value)
