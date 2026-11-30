-- Snowflake port of warehouse/ddl/identity_map.sql (see that file for the full
-- rationale: consent gate, bot exclusion, cookieless re-link gate, edge model).
-- Semantics are identical; only the dialect changes:
--   UNNEST([STRUCT(...), ...]) → UNION ALL of one SELECT per identifier.

CREATE OR REPLACE VIEW ${database}.${schema}.IDENTITY_MAP AS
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
  FROM ${database}.${schema}.RAW_PIXEL_EVENTS
  WHERE tracking_allowed IS DISTINCT FROM FALSE   -- NULL (pre-v5) = allowed
    AND bot_flag IS DISTINCT FROM TRUE            -- NULL (pre-v9) = human
),
gated AS (
  SELECT
    event_id,
    received_at,
    ti_uid,
    ti_global,
    email_sha256,
    phone_sha256,
    CASE
      WHEN COALESCE(device_fp_confidence, 0) >= 0.5
       AND device_fp_ios_guarded IS DISTINCT FROM TRUE
      THEN device_fp
    END AS device_fp
  FROM consented
),
resolved AS (
  SELECT
    event_id,
    received_at,
    COALESCE(email_sha256, phone_sha256, ti_global, ti_uid, device_fp) AS resolved_id,
    email_sha256,
    phone_sha256,
    ti_global,
    ti_uid,
    device_fp
  FROM gated
),
ids AS (
  SELECT event_id, received_at, resolved_id, 'email_sha256' AS id_type, email_sha256 AS id_value FROM resolved WHERE email_sha256 IS NOT NULL
  UNION ALL
  SELECT event_id, received_at, resolved_id, 'phone_sha256', phone_sha256 FROM resolved WHERE phone_sha256 IS NOT NULL
  UNION ALL
  SELECT event_id, received_at, resolved_id, 'ti_global', ti_global FROM resolved WHERE ti_global IS NOT NULL
  UNION ALL
  SELECT event_id, received_at, resolved_id, 'ti_uid', ti_uid FROM resolved WHERE ti_uid IS NOT NULL
  UNION ALL
  SELECT event_id, received_at, resolved_id, 'device_fp', device_fp FROM resolved WHERE device_fp IS NOT NULL
)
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
  AND CONCAT(a.id_type, a.id_value) < CONCAT(b.id_type, b.id_value);
