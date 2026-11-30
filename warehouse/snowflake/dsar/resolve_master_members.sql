-- Snowflake port of warehouse/dsar/resolve_master_members.sql: list every
-- (id_type, id_value) linked to a master person, to feed purge_subject.sql.
--
--   SET earliest         = '2024-01-01T00:00:00Z'::TIMESTAMP_TZ;
--   SET master_person_id = '<hash>';

SELECT
  id_type,
  id_value
FROM ${database}.${schema}.PERSON_MAP
WHERE received_at >= $earliest
  AND master_person_id = $master_person_id
GROUP BY id_type, id_value;
