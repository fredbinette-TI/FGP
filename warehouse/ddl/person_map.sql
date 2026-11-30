-- Master Person ID model (EPIC D, ticket D1) over the identity_map graph.
--
-- This file is the VIEW BODY (a bare SELECT). Terraform is the source of truth
-- for `apply`: infra/terraform/main.tf renders this file via templatefile into a
-- `google_bigquery_table` view resource (its `view.query` must be a query, not a
-- CREATE statement). To create the view BY HAND, substitute the two placeholders
-- and wrap it:
--
--   CREATE VIEW `${project_id}.${dataset_id}.person_map` AS
--   <the query below>
--
-- What it does: the FIRST slice of the transitive identity stitch that
-- identity_map explicitly defers. It collapses the UUID identifiers
-- (`ti_uid`, `ti_global`) that share a strong hashed identity
-- (`email_sha256` / `phone_sha256`) under one MASTER PERSON ID (the hashed
-- anchor). Two distinct UUIDs that ever appeared alongside the same email hash
-- both resolve to that hash, so they collapse into a single master person.
--
-- Built ON TOP OF identity_map, NOT directly on raw_pixel_events. This is the
-- DRY choice: the consent gate (tracking_allowed IS NOT FALSE) and the
-- cookieless device_fp re-link gate (FGP-15) are already baked into
-- identity_map's edges, so person_map inherits BOTH automatically and cannot
-- drift from them. A consent-denied or device_fp-gated row contributes no
-- identity_map edge and therefore no association here.
--
-- Coupling: this view depends on identity_map's edge column names
-- (`id_type_a`, `id_value_a`, `id_type_b`, `id_value_b`, `received_at`,
-- `event_id`). A change to identity_map's output shape silently breaks this
-- view — keep the two in sync (see the cross-reference in identity_map.sql /
-- main.tf).
--
-- An identity_map edge that pairs a UUID with a hashed anchor IS a
-- `uuid -> person` association. We take exactly those edges (either endpoint may
-- be the UUID, since edges are ordered by (type,value), not by role), normalize
-- so the UUID is the SUBJECT and the anchor is the MASTER, and rank the anchor
-- (1=email, 2=phone) so a downstream aggregation can pick a single master
-- deterministically.
--
-- Collapse is a DOWNSTREAM aggregation over a chosen window, mirroring
-- identity_map's "edges here, closure downstream" contract. A global GROUP BY
-- inside this view would pre-aggregate received_at away and break
-- require_partition_filter (see Cost control below). The canonical query:
--
--   -- master person id per UUID within a window; email beats phone, then
--   -- lexicographic tiebreak on the hash value.
--   SELECT id_type, id_value,
--          ARRAY_AGG(master_person_id
--                    ORDER BY master_person_rank, master_person_id
--                    LIMIT 1)[OFFSET(0)] AS master_person_id
--   FROM `${project_id}.${dataset_id}.person_map`
--   WHERE received_at >= TIMESTAMP("2020-01-01")   -- required partition filter
--   GROUP BY id_type, id_value;
--
-- Worked example (events E1..E4):
--   E1: ti_uid=A                     -> no anchor edge, no association
--   E2: ti_uid=A, email_sha256=X     -> (A -> X)
--   E3: ti_uid=B, email_sha256=X     -> (B -> X)
--   E4: ti_uid=B                     -> no anchor edge, no association
-- The collapse query maps BOTH A -> X and B -> X, i.e. A and B are the same
-- master person X. That is the D1 deliverable.
--
-- Boundary (NOT done here — stays the connected-components frontier):
--   * UUID<->UUID edges (ti_uid<->ti_global for the same browser) are EXCLUDED.
--     This ticket collapses by HASHED IDENTITY, not device continuity.
--   * No transitive closure across anchors: email<->email via a shared UUID, and
--     email<->phone for the same person, are NOT unified — they remain two
--     distinct master persons. Do not assume full person unification.
--   * Shared-device ambiguity: a UUID seen with two anchors (shared browser,
--     family) has no single true person; the downstream MIN(rank, value) pick is
--     deterministic but arbitrary. Known single-hop limitation.
--
-- Cost control: raw_pixel_events sets require_partition_filter = true, and the
-- constraint propagates through identity_map to this view, so every query
-- THROUGH person_map must still constrain received_at (kept as a passthrough
-- column here precisely so callers keep partition-filter pushdown).

WITH anchor_edges AS (
  SELECT
    received_at,
    event_id,
    -- Normalize each edge so the UUID endpoint becomes the subject and the
    -- hashed-anchor endpoint becomes the master. Edges are ordered by
    -- (type,value), so the UUID may be on either side; pick per row.
    IF(id_type_a IN ('ti_uid', 'ti_global'), id_type_a, id_type_b)   AS id_type,
    IF(id_type_a IN ('ti_uid', 'ti_global'), id_value_a, id_value_b) AS id_value,
    IF(id_type_a IN ('email_sha256', 'phone_sha256'), id_type_a, id_type_b)   AS master_person_id_type,
    IF(id_type_a IN ('email_sha256', 'phone_sha256'), id_value_a, id_value_b) AS master_person_id
  FROM `${project_id}.${dataset_id}.identity_map`
  -- Keep only UUID<->hashed-anchor edges: exactly one endpoint is a UUID and the
  -- other is a hashed anchor. This drops UUID<->UUID, anchor<->anchor, and any
  -- edge touching device_fp (device continuity is out of scope for D1).
  WHERE (
      (id_type_a IN ('ti_uid', 'ti_global') AND id_type_b IN ('email_sha256', 'phone_sha256'))
      OR
      (id_type_b IN ('ti_uid', 'ti_global') AND id_type_a IN ('email_sha256', 'phone_sha256'))
    )
)
-- DOWNSTREAM COUPLING: warehouse/ddl/cross_site_value.sql (the EPIC E cross-site
-- value view) reads these output columns by name (received_at, id_type, id_value,
-- master_person_id, master_person_id_type, master_person_rank) to build its
-- one-master-per-UUID mapping. Renaming/reordering them here silently breaks that
-- view — update both in the same change (see the cross-reference there / in main.tf).
SELECT
  received_at,
  event_id,
  id_type,
  id_value,
  master_person_id_type,
  master_person_id,
  -- Deterministic anchor priority so a downstream MIN(rank, value) picks a single
  -- master per UUID: email beats phone.
  CASE master_person_id_type
    WHEN 'email_sha256' THEN 1
    WHEN 'phone_sha256' THEN 2
  END AS master_person_rank
FROM anchor_edges
