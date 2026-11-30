-- Snowflake ports of warehouse/ddl/rollup_identity_daily.sql and
-- rollup_cross_site_daily.sql. Rebuilt in full by the tasks in tasks/ (the
-- analog of the BigQuery scheduled query's WRITE_TRUNCATE). Distinct-count
-- columns are display-grain and NOT summable across days.

CREATE TABLE IF NOT EXISTS ${database}.${schema}.ROLLUP_IDENTITY_DAILY (
  day                 DATE   COMMENT 'UTC calendar day derived from received_at.',
  resolved_identities NUMBER COMMENT 'COUNT(DISTINCT resolved_id) for the day (not summable).',
  identity_edges      NUMBER COMMENT 'COUNT(*) of identity_map edges on the day (additive).'
)
CLUSTER BY (day);

CREATE TABLE IF NOT EXISTS ${database}.${schema}.ROLLUP_CROSS_SITE_DAILY (
  day                DATE   COMMENT 'UTC calendar day derived from received_at.',
  distinct_persons   NUMBER COMMENT 'COUNT(DISTINCT master_person_id) on the day (not summable).',
  cross_site_persons NUMBER COMMENT 'Distinct persons touching > 1 site on the day (not summable).',
  distinct_sites     NUMBER COMMENT 'COUNT(DISTINCT pixel_id) on the day (not summable).',
  event_count        NUMBER COMMENT 'COUNT(DISTINCT event_id) attributed to a person (additive).'
)
CLUSTER BY (day);
