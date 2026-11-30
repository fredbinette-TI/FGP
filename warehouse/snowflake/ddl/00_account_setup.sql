-- Snowflake account objects for FGP (run once by an admin, e.g. ACCOUNTADMIN /
-- SYSADMIN + SECURITYADMIN). Terraform (snowflakedb/snowflake provider) should
-- become the source of truth for these once the AWS/Snowflake accounts exist;
-- until then this script documents intent and can be run by hand.
--
-- Placeholders: ${database}, ${schema}, ${loader_public_key},
-- ${dashboard_public_key}, ${monthly_credit_quota}.
--
-- Roles (least privilege, mirroring the GCP service accounts):
--   FGP_LOADER  — Amazon Data Firehose (Snowpipe Streaming) INSERT into the two
--                 landing tables only. Replaces the Pub/Sub BigQuery subscription SA.
--   FGP_READER  — dashboard-api: SELECT only (read path can never mutate).
--   FGP_ROLLUP  — the rollup/retention tasks: owns the rollup tables + tasks.

CREATE DATABASE IF NOT EXISTS ${database};
CREATE SCHEMA IF NOT EXISTS ${database}.${schema};

-- Dedicated, auto-suspending warehouses. The dashboard warehouse is the cost cap
-- that replaces BigQuery's maximumBytesBilled (plus the per-statement timeout the
-- dashboard-api sets and the resource monitor below).
CREATE WAREHOUSE IF NOT EXISTS FGP_DASHBOARD_WH
  WAREHOUSE_SIZE = 'XSMALL' AUTO_SUSPEND = 60 AUTO_RESUME = TRUE
  INITIALLY_SUSPENDED = TRUE STATEMENT_TIMEOUT_IN_SECONDS = 120;
CREATE WAREHOUSE IF NOT EXISTS FGP_ROLLUP_WH
  WAREHOUSE_SIZE = 'XSMALL' AUTO_SUSPEND = 60 AUTO_RESUME = TRUE
  INITIALLY_SUSPENDED = TRUE STATEMENT_TIMEOUT_IN_SECONDS = 3600;

CREATE RESOURCE MONITOR IF NOT EXISTS FGP_MONTHLY
  WITH CREDIT_QUOTA = ${monthly_credit_quota} FREQUENCY = MONTHLY
  START_TIMESTAMP = IMMEDIATELY
  TRIGGERS ON 80 PERCENT DO NOTIFY
           ON 100 PERCENT DO SUSPEND;
ALTER WAREHOUSE FGP_DASHBOARD_WH SET RESOURCE_MONITOR = FGP_MONTHLY;
ALTER WAREHOUSE FGP_ROLLUP_WH    SET RESOURCE_MONITOR = FGP_MONTHLY;

CREATE ROLE IF NOT EXISTS FGP_LOADER;
CREATE ROLE IF NOT EXISTS FGP_READER;
CREATE ROLE IF NOT EXISTS FGP_ROLLUP;

GRANT USAGE ON DATABASE ${database} TO ROLE FGP_LOADER;
GRANT USAGE ON DATABASE ${database} TO ROLE FGP_READER;
GRANT USAGE ON DATABASE ${database} TO ROLE FGP_ROLLUP;
GRANT USAGE ON SCHEMA ${database}.${schema} TO ROLE FGP_LOADER;
GRANT USAGE ON SCHEMA ${database}.${schema} TO ROLE FGP_READER;
GRANT USAGE ON SCHEMA ${database}.${schema} TO ROLE FGP_ROLLUP;

GRANT USAGE ON WAREHOUSE FGP_DASHBOARD_WH TO ROLE FGP_READER;
GRANT USAGE ON WAREHOUSE FGP_ROLLUP_WH    TO ROLE FGP_ROLLUP;
GRANT EXECUTE TASK ON ACCOUNT TO ROLE FGP_ROLLUP;

-- Service users: key-pair auth only (no passwords). Private keys live in AWS
-- Secrets Manager; only the public keys are registered here.
CREATE USER IF NOT EXISTS FGP_FIREHOSE
  TYPE = SERVICE DEFAULT_ROLE = FGP_LOADER
  RSA_PUBLIC_KEY = '${loader_public_key}';
CREATE USER IF NOT EXISTS FGP_DASHBOARD
  TYPE = SERVICE DEFAULT_ROLE = FGP_READER DEFAULT_WAREHOUSE = FGP_DASHBOARD_WH
  RSA_PUBLIC_KEY = '${dashboard_public_key}';
GRANT ROLE FGP_LOADER TO USER FGP_FIREHOSE;
GRANT ROLE FGP_READER TO USER FGP_DASHBOARD;

-- Table/view-level grants are in each object's file (02_grants.sql).
