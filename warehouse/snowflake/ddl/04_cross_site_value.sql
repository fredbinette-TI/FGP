-- Snowflake port of warehouse/ddl/cross_site_value.sql (EPIC E per-person
-- cross-site footprint). Identical semantics; dialect changes:
--   ARRAY_AGG(STRUCT(...) ORDER BY ... LIMIT 1)[OFFSET(0)] → QUALIFY ROW_NUMBER() = 1
--     (pick each UUID's best master person: lowest rank, then lowest id — the
--     same deterministic tie-break);
--   UNNEST([STRUCT(...), ...]) → UNION ALL.
-- The BigQuery body's `received_at >= TIMESTAMP('2020-01-01')` existed only to
-- satisfy require_partition_filter; Snowflake has no such requirement, so the
-- floor is dropped (it excluded nothing real).

CREATE OR REPLACE VIEW ${database}.${schema}.CROSS_SITE_VALUE AS
WITH
events AS (
  SELECT
    received_at,
    event_id,
    ti_uid,
    ti_global,
    pixel_id,
    account_id,
    event_name
  FROM ${database}.${schema}.RAW_PIXEL_EVENTS
  WHERE tracking_allowed IS DISTINCT FROM FALSE
    AND bot_flag IS DISTINCT FROM TRUE
),
person_uuid AS (
  SELECT
    id_type,
    id_value,
    master_person_id,
    master_person_id_type,
    master_person_rank
  FROM ${database}.${schema}.PERSON_MAP
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY id_type, id_value
    ORDER BY master_person_rank, master_person_id
  ) = 1
),
event_ids AS (
  SELECT received_at, event_id, pixel_id, account_id, event_name,
         'ti_uid' AS id_type, ti_uid AS id_value
  FROM events WHERE ti_uid IS NOT NULL
  UNION ALL
  SELECT received_at, event_id, pixel_id, account_id, event_name,
         'ti_global', ti_global
  FROM events WHERE ti_global IS NOT NULL
)
SELECT
  ev.received_at,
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
  AND p.id_value = ev.id_value;
