# Warehouse (Snowflake) — AWS migration target

Snowflake port of the BigQuery warehouse in `warehouse/ddl`, `rollups/` and
`dsar/`. The BigQuery files remain the reference for **semantics** (consent
gate, bot exclusion, cookieless re-link gate, person picking); these files only
change the dialect. Until the Snowflake account exists, run them by hand in
order; Terraform (`snowflakedb/snowflake` provider) should take over afterwards.

## Run order

| File | What |
|---|---|
| `infra/snowflake` (Terraform) | Database, schema, warehouses, roles, key-pair service users, grants — **preferred** |
| `ddl/00_account_setup.sql` | Manual alternative to `infra/snowflake` (skip if Terraform was applied) |
| `ddl/01_raw_pixel_events.sql`, `ddl/01_dead_letter_events.sql` | Landing tables (loaded by Amazon Data Firehose) |
| `ddl/02_identity_map.sql` → `03_person_map.sql` → `04_cross_site_value.sql` | Views (dependency order) |
| `ddl/05_rollup_tables.sql` | Daily rollup tables |
| `ddl/06_grants.sql` | Manual alternative to the Terraform future grants (skip if Terraform was applied) |
| `tasks/rollups_and_retention.sql` | Daily rollup rebuilds + retention delete (replaces partition expiry) |
| `dsar/*.sql` | Operator-run DSAR erasure runbooks |

Placeholders (`${database}`, `${schema}`, `${window_months}`, `${retention_days}`,
`${rollup_cron}`, `${loader_public_key}`, `${dashboard_public_key}`,
`${monthly_credit_quota}`) are substituted before running.

## BigQuery → Snowflake mapping

| BigQuery | Snowflake |
|---|---|
| `JSON` / `STRING` / `INT64` / `FLOAT64` / `BOOL` | `VARIANT` / `VARCHAR` / `NUMBER` / `FLOAT` / `BOOLEAN` |
| `TIMESTAMP` | `TIMESTAMP_TZ` (values are UTC ISO-8601) |
| Day partition + clustering, `require_partition_filter` | `CLUSTER BY (TO_DATE(received_at), …)`; cost capped by warehouse size, statement timeout and resource monitor |
| Partition expiry (retention) | `FGP_RETENTION` task |
| `UNNEST([STRUCT(...)])` | `UNION ALL` |
| `ARRAY_AGG(... LIMIT 1)[OFFSET(0)]` | `QUALIFY ROW_NUMBER() OVER (...) = 1` |
| `IF()` | `IFF()` |
| `x IS NOT FALSE` | `x IS DISTINCT FROM FALSE` |
| Scheduled query (WRITE_TRUNCATE) | Task with `INSERT OVERWRITE` |
| Pub/Sub BigQuery subscription | Firehose → Snowflake (Snowpipe Streaming) as `FGP_LOADER` |
| `@param` (DSAR) | Session variables (`SET x = …; $x`) |

## Checks (offline)

```bash
pip install sqlglot duckdb
python3 scripts/validate_snowflake_sql.py   # parses every statement (Snowflake dialect)
python3 scripts/compare_snowflake_views.py  # BigQuery vs Snowflake views return identical rows on a sample
```

Both run in CI. They do **not** replace running the scripts on a real or trial
Snowflake account before go-live.

## To confirm on a real account

- Firehose's Snowflake destination maps each record's JSON keys to these
  column names; verify the case-matching behaviour with a test record.
- Time Travel keeps deleted rows recoverable for `DATA_RETENTION_TIME_IN_DAYS`;
  confirm the setting meets DSAR erasure expectations.
