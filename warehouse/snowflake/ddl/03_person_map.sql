-- Snowflake port of warehouse/ddl/person_map.sql (master-person-id associations,
-- D1). Identical semantics; dialect change: IF(...) → IFF(...).

CREATE OR REPLACE VIEW ${database}.${schema}.PERSON_MAP AS
WITH anchor_edges AS (
  SELECT
    received_at,
    event_id,
    IFF(id_type_a IN ('ti_uid', 'ti_global'), id_type_a, id_type_b)   AS id_type,
    IFF(id_type_a IN ('ti_uid', 'ti_global'), id_value_a, id_value_b) AS id_value,
    IFF(id_type_a IN ('email_sha256', 'phone_sha256'), id_type_a, id_type_b)   AS master_person_id_type,
    IFF(id_type_a IN ('email_sha256', 'phone_sha256'), id_value_a, id_value_b) AS master_person_id
  FROM ${database}.${schema}.IDENTITY_MAP
  WHERE (
      (id_type_a IN ('ti_uid', 'ti_global') AND id_type_b IN ('email_sha256', 'phone_sha256'))
      OR
      (id_type_b IN ('ti_uid', 'ti_global') AND id_type_a IN ('email_sha256', 'phone_sha256'))
    )
)
SELECT
  received_at,
  event_id,
  id_type,
  id_value,
  master_person_id_type,
  master_person_id,
  CASE master_person_id_type
    WHEN 'email_sha256' THEN 1
    WHEN 'phone_sha256' THEN 2
  END AS master_person_rank
FROM anchor_edges;
