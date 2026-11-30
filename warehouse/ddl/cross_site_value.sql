-- Cross-Site Value model (EPIC E) — internal, analyst-facing warehouse surface.
--
-- This file is the VIEW BODY (a bare SELECT). Terraform is the source of truth
-- for `apply`: infra/terraform/main.tf renders this file via templatefile into a
-- `google_bigquery_table` view resource (its `view.query` must be a query, not a
-- CREATE statement). To create the view BY HAND, substitute the two placeholders
-- and wrap it:
--
--   CREATE VIEW `${project_id}.${dataset_id}.cross_site_value` AS
--   <the query below>
--
-- What it does: for a RESOLVED person, exposes which distinct sites/tenants they
-- touched, how often, and (downstream) what value they generated — the whole
-- point of a first-party graph that spans properties. It answers the cross-site
-- value question that person_map (identity) and identity_map (edges) do not.
--
-- Built ON TOP OF person_map, joined back to raw_pixel_events for the site
-- dimension. This is the DRY choice already established by person_map-on-
-- identity_map: the consent gate (tracking_allowed IS NOT FALSE), the bot/abuse
-- gate (bot_flag IS NOT TRUE, FGP-19) and the cookieless device_fp re-link gate
-- (FGP-15) are baked into identity_map and flow through person_map, so the
-- person↔UUID mapping half inherits all three and cannot drift. The gates are
-- ALSO re-applied on the raw_pixel_events half below so a person's *non-anchor*
-- (UUID-only) events on other sites don't smuggle denied/bot rows back in.
--
-- Coupling (mirrors the person_map <-> identity_map cross-reference): this view
-- reads person_map's output columns (`id_type`, `id_value`, `master_person_id`,
-- `master_person_id_type`, `master_person_rank`, `received_at`) and
-- raw_pixel_events' `ti_uid` / `ti_global` / `pixel_id` / `account_id` /
-- `event_name` / `event_id` / gate columns (`tracking_allowed`, `bot_flag`) by
-- name. A rename in either upstream silently breaks this view — keep them in
-- sync (see the reciprocal note in person_map.sql / main.tf).
--
-- Value metric: "value" is kept as a DOCUMENTED DOWNSTREAM AGGREGATION, not
-- hard-coded here, because raw_pixel_events has no monetary column today
-- (raw_payload is JSON). This view exposes the raw per-event grain; the
-- canonical collapse in warehouse/README.md computes value as event/site counts
-- and cross-site reach (a SUM(JSON_VALUE(raw_payload,'$.value')) monetary rollup
-- is an optional extension once a value field is standardized — out of scope
-- here to avoid guessing a payload contract).
--
-- Shape — PER-EVENT association rows, collapse deferred downstream (the same
-- "edges here, closure downstream" contract as identity_map / person_map). A
-- GROUP BY on the OUTPUT would pre-aggregate received_at away and break
-- require_partition_filter, so the collapse to one-row-per-person lives in the
-- README's canonical query, not here.
--
-- Boundary (inherited D1 single-hop limit — see person_map.sql):
--   * Only ANCHORED persons appear. A UUID that never co-occurred with an
--     email/phone hash has no master_person_id, so purely anonymous UUID-only
--     traffic is NOT attributed here.
--   * No transitive email<->phone unification; shared-device ambiguity (a UUID
--     seen with two anchors resolves to a deterministic-but-arbitrary master)
--     carries over, and cross-site counts inherit it.
--
-- Cost control: raw_pixel_events sets require_partition_filter = true and the
-- constraint propagates through the views, so every query THROUGH
-- cross_site_value must still constrain received_at (kept as the passthrough
-- column below so callers keep partition-filter pushdown onto the event scan).

WITH
-- (1) Base events, with the read-time gates RE-APPLIED (they are already baked
-- into the person_uuid half via person_map, but this half reads raw rows
-- directly, so a person's non-anchor / UUID-only events must be gated here too).
-- NULL tracking_allowed (pre-v5) = allowed; NULL/absent bot_flag (pre-v9) =
-- human — matching the IS NOT FALSE / IS NOT TRUE convention used upstream.
events AS (
  SELECT
    received_at,
    event_id,
    ti_uid,
    ti_global,
    pixel_id,
    account_id,
    event_name
  FROM `${project_id}.${dataset_id}.raw_pixel_events`
  WHERE tracking_allowed IS NOT FALSE
    AND bot_flag IS NOT TRUE
),
-- (2) One (id_type, id_value) -> exactly ONE master per UUID. person_map emits
-- one row per anchor co-occurrence, so it MUST be pre-collapsed here BEFORE the
-- join, or a UUID with N anchor events fans the join out N-fold and inflates
-- counts (the single most important correctness detail). D1 tiebreak: email
-- beats phone (master_person_rank), then lexicographic on the hash value —
-- identical to person_map's documented canonical collapse.
--
-- The wide received_at floor is NOT a footprint bound. person_map inherits
-- require_partition_filter from raw_pixel_events, so THIS scan must carry its
-- own partition filter — and the caller's received_at predicate only reaches the
-- `events` scan (its passthrough column), never this second lineage. Person
-- resolution is deliberately FULL-HISTORY so a UUID's master is known even when
-- the anchoring event falls outside the caller's footprint window; the caller's
-- window bounds which events are *counted*, not which persons are *known*.
person_uuid AS (
  SELECT
    id_type,
    id_value,
    picked.master_person_id,
    picked.master_person_id_type,
    picked.master_person_rank
  FROM (
    SELECT
      id_type,
      id_value,
      ARRAY_AGG(
        STRUCT(master_person_id, master_person_id_type, master_person_rank)
        ORDER BY master_person_rank, master_person_id
        LIMIT 1
      )[OFFSET(0)] AS picked
    FROM `${project_id}.${dataset_id}.person_map`
    WHERE received_at >= TIMESTAMP('2020-01-01')
    GROUP BY id_type, id_value
  )
),
-- (3) Explode each gated event into its UUID identifiers (matching identity_map's
-- UNNEST style), dropping absent ids. This is the join key back to the person
-- mapping and is what picks up a person's UUID-only events on other sites.
event_ids AS (
  SELECT
    e.received_at,
    e.event_id,
    e.pixel_id,
    e.account_id,
    e.event_name,
    u.id_type,
    u.id_value
  FROM events AS e,
  UNNEST([
    STRUCT('ti_uid'    AS id_type, e.ti_uid    AS id_value),
    STRUCT('ti_global' AS id_type, e.ti_global AS id_value)
  ]) AS u
  WHERE u.id_value IS NOT NULL
)
-- Per-event association rows: (person) x (site touched on that event). An event
-- whose ti_uid and ti_global resolve to the same master yields one row per
-- identifier; the downstream COUNT(DISTINCT event_id) collapses those, so
-- per-person counts are not inflated (shared-device dual-master ambiguity, when
-- present, carries over from person_map by design).
SELECT
  ev.received_at,               -- passthrough partition column (from raw_pixel_events)
  ev.event_id,
  p.master_person_id,
  p.master_person_id_type,
  p.master_person_rank,
  ev.pixel_id,                  -- the "site" (tenant pixel)
  ev.account_id,
  ev.event_name
FROM event_ids AS ev
JOIN person_uuid AS p
  ON p.id_type = ev.id_type
  AND p.id_value = ev.id_value
