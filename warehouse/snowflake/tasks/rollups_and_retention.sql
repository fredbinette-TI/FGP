-- Snowflake replacements for the BigQuery scheduled jobs:
--
--   * FGP_ROLLUP_IDENTITY_DAILY / FGP_ROLLUP_CROSS_SITE_DAILY — ports of
--     warehouse/rollups/*.sql. Each run fully rebuilds its rollup over the
--     trailing ${window_months} months (INSERT OVERWRITE = BigQuery's
--     WRITE_TRUNCATE), so DSAR deletes propagate within one interval, exactly
--     as before.
--   * FGP_RETENTION — replaces BigQuery partition expiry (D3 data
--     minimization): deletes raw/dead-letter rows older than ${retention_days}
--     (default 761 = ceil(25 months * 30.4375)).
--
-- Placeholders: ${database}, ${schema}, ${window_months}, ${retention_days},
-- ${rollup_cron} (e.g. 'USING CRON 0 5 * * * UTC').
-- Run as FGP_ROLLUP so the tasks execute with that role's least-privilege grants.

USE ROLE FGP_ROLLUP;

CREATE OR REPLACE TASK ${database}.${schema}.FGP_ROLLUP_IDENTITY_DAILY
  WAREHOUSE = FGP_ROLLUP_WH
  SCHEDULE = '${rollup_cron}'
AS
INSERT OVERWRITE INTO ${database}.${schema}.ROLLUP_IDENTITY_DAILY
SELECT
  TO_DATE(received_at) AS day,
  COUNT(DISTINCT resolved_id) AS resolved_identities,
  COUNT(*) AS identity_edges
FROM ${database}.${schema}.IDENTITY_MAP
WHERE received_at >= DATEADD(MONTH, -${window_months}, CURRENT_TIMESTAMP())
GROUP BY day;

CREATE OR REPLACE TASK ${database}.${schema}.FGP_ROLLUP_CROSS_SITE_DAILY
  WAREHOUSE = FGP_ROLLUP_WH
  SCHEDULE = '${rollup_cron}'
AS
INSERT OVERWRITE INTO ${database}.${schema}.ROLLUP_CROSS_SITE_DAILY
WITH events AS (
  SELECT
    TO_DATE(received_at) AS day,
    master_person_id,
    pixel_id,
    event_id
  FROM ${database}.${schema}.CROSS_SITE_VALUE
  WHERE received_at >= DATEADD(MONTH, -${window_months}, CURRENT_TIMESTAMP())
),
per_person_day AS (
  SELECT day, master_person_id, COUNT(DISTINCT pixel_id) AS site_count
  FROM events
  GROUP BY day, master_person_id
),
cross_site AS (
  SELECT day, COUNT(*) AS cross_site_persons
  FROM per_person_day
  WHERE site_count > 1
  GROUP BY day
),
daily AS (
  SELECT
    day,
    COUNT(DISTINCT master_person_id) AS distinct_persons,
    COUNT(DISTINCT pixel_id) AS distinct_sites,
    COUNT(DISTINCT event_id) AS event_count
  FROM events
  GROUP BY day
)
SELECT
  d.day,
  d.distinct_persons,
  COALESCE(c.cross_site_persons, 0) AS cross_site_persons,
  d.distinct_sites,
  d.event_count
FROM daily AS d
LEFT JOIN cross_site AS c ON c.day = d.day;

CREATE OR REPLACE TASK ${database}.${schema}.FGP_RETENTION
  WAREHOUSE = FGP_ROLLUP_WH
  SCHEDULE = '${rollup_cron}'
AS
BEGIN
  DELETE FROM ${database}.${schema}.RAW_PIXEL_EVENTS
   WHERE received_at < DATEADD(DAY, -${retention_days}, CURRENT_TIMESTAMP());
  DELETE FROM ${database}.${schema}.DEAD_LETTER_EVENTS
   WHERE received_at < DATEADD(DAY, -${retention_days}, CURRENT_TIMESTAMP());
END;

-- Tasks are created suspended; enable them explicitly.
ALTER TASK ${database}.${schema}.FGP_ROLLUP_IDENTITY_DAILY   RESUME;
ALTER TASK ${database}.${schema}.FGP_ROLLUP_CROSS_SITE_DAILY RESUME;
ALTER TASK ${database}.${schema}.FGP_RETENTION               RESUME;
