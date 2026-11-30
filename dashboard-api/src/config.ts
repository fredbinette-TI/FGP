/**
 * Centralized environment parsing for the Dashboard API. Kept pure and
 * injectable (the `env` argument defaults to `process.env`) so it can be
 * exercised without mutating the real environment — mirroring the collector's
 * `src/config.ts`.
 *
 * Fail-closed on bad numeric/boolean values (like the collector's pepper
 * check): a typo in a cost cap or window bound refuses to boot rather than
 * silently running an unbounded or unbilled-capped query in prod.
 */

export interface Config {
  /** HTTP listen port. Cloud Run injects `$PORT`; defaults to 8080 locally. */
  port: number;
  /**
   * GCP project that owns the dataset. Empty ⇒ resolve via ADC / the metadata
   * server on Cloud Run (the usual case), matching how `@google-cloud/bigquery`
   * resolves the project when none is passed.
   */
  projectId: string;
  /** BigQuery dataset the read endpoints query. Defaults to `fgp_raw`. */
  dataset: string;
  /**
   * BigQuery job location — MUST match the dataset's location or every job
   * errors with "Not found: Dataset ... was not found in location ...".
   * Defaults to `US`.
   */
  location: string;
  /**
   * Hard `maximumBytesBilled` cap (bytes) applied to EVERY query job, so a
   * runaway scan is killed by BigQuery rather than billed. Stored as a string
   * because that is what the client option expects. Defaults to 1 GiB.
   */
  maxBytesBilled: string;
  /**
   * CORS allowlist for the dashboard frontend. Unlike the public pixel, an
   * empty allowlist here DENIES all cross-origin browser reads (this is not a
   * public endpoint) — set `FGP_CORS_ALLOWED_ORIGINS` (comma list) to permit
   * the dashboard origin(s).
   */
  corsAllowedOrigins: string[];
  /**
   * Whether to use the real BigQuery client. `FGP_BQ_ENABLED` defaults ON; set
   * to a falsey value to select the `NoopQueryClient` degrade (network-free,
   * returns no rows) for local runs without ADC — the read-path analog of the
   * collector's empty-topic Noop publisher.
   */
  bqEnabled: boolean;
  /**
   * Default read window (days) injected when a request omits `since`. Keeps
   * every query partition-bounded even with no client-supplied window.
   */
  defaultWindowDays: number;
  /**
   * Maximum permitted read window (days). A request whose `since`/`until` span
   * exceeds this is rejected (4xx) BEFORE hitting BigQuery, so an operator can
   * never trigger an unbounded/expensive scan through the API.
   */
  maxWindowDays: number;
  /**
   * Name of the daily identity-activity rollup table (FGP-22). Operator config
   * (never user input); interpolated only inside a backticked reference. Kept in
   * config so the IaC table-name var and the API stay in one place even though
   * no endpoint reads it yet.
   */
  rollupIdentityTable: string;
  /**
   * Name of the daily cross-site rollup table backing `/api/cross-site/summary`
   * (FGP-22). Operator config; interpolated only inside a backticked reference.
   */
  rollupCrossSiteTable: string;
  /**
   * Hard ceiling on the number of rows any cross-site attribution query (E5) may
   * return, bound as the `@limit` param so the `LIMIT` cap is operator config,
   * not a magic constant. A request may ask for fewer (via `?limit=`) but never
   * more (`resolveLimit` clamps). Fail-closed positive int. Defaults to 500.
   */
  maxResultRows: number;
  /**
   * Default trailing "recent" sub-window (days) for the silent-domain detector
   * (E9) when a request omits `recentDays`. A pixel active in the baseline but
   * silent across this trailing window is flagged. Bound as a param, not
   * interpolated. Fail-closed positive int. Defaults to 1.
   */
  silentRecentDays: number;
  /**
   * Default minimum baseline-events floor for the silent-domain detector (E9)
   * when a request omits `minEvents`, so a very-low-traffic pixel is not flagged
   * as "silent" on noise. Bound as a param. Fail-closed positive int. Defaults
   * to 1.
   */
  silentMinEvents: number;
  /**
   * Which warehouse the read path queries: `bigquery` (GCP, default) or
   * `snowflake` (the AWS migration target). `FGP_WAREHOUSE`.
   */
  warehouse: WarehouseEngine;
  /** Snowflake connection settings; present iff `warehouse === "snowflake"`. */
  snowflake?: SnowflakeConfig;
}

export type WarehouseEngine = "bigquery" | "snowflake";

/** Snowflake settings, all from env (`SNOWFLAKE_*`). Key-pair auth only. */
export interface SnowflakeConfig {
  account: string;
  username: string;
  /** PEM private key (injected from AWS Secrets Manager). */
  privateKey: string;
  role: string;
  warehouse: string;
  database: string;
  schema: string;
  statementTimeoutSeconds: number;
  poolMax: number;
}

/** Parse the Dashboard API config from the environment. Fail-closed on bad
 *  numeric/boolean values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config: Config = {
    port: Number(env.PORT) || 8080,
    projectId: (env.GCP_PROJECT_ID ?? "").trim(),
    dataset: parseNonEmpty(env.FGP_DATASET, "fgp_raw"),
    location: parseNonEmpty(env.FGP_BQ_LOCATION, "US"),
    maxBytesBilled: String(
      parsePositiveInt(env.FGP_MAX_BYTES_BILLED, 1024 * 1024 * 1024, "FGP_MAX_BYTES_BILLED"),
    ),
    corsAllowedOrigins: parseOrigins(env.FGP_CORS_ALLOWED_ORIGINS),
    bqEnabled: parseBool(env.FGP_BQ_ENABLED, true),
    defaultWindowDays: parsePositiveInt(
      env.FGP_DEFAULT_WINDOW_DAYS,
      7,
      "FGP_DEFAULT_WINDOW_DAYS",
    ),
    maxWindowDays: parsePositiveInt(
      env.FGP_MAX_WINDOW_DAYS,
      92,
      "FGP_MAX_WINDOW_DAYS",
    ),
    rollupIdentityTable: parseNonEmpty(
      env.FGP_ROLLUP_IDENTITY_TABLE,
      "rollup_identity_daily",
    ),
    rollupCrossSiteTable: parseNonEmpty(
      env.FGP_ROLLUP_CROSS_SITE_TABLE,
      "rollup_cross_site_daily",
    ),
    maxResultRows: parsePositiveInt(
      env.FGP_MAX_RESULT_ROWS,
      500,
      "FGP_MAX_RESULT_ROWS",
    ),
    silentRecentDays: parsePositiveInt(
      env.FGP_SILENT_RECENT_DAYS,
      1,
      "FGP_SILENT_RECENT_DAYS",
    ),
    silentMinEvents: parsePositiveInt(
      env.FGP_SILENT_MIN_EVENTS,
      1,
      "FGP_SILENT_MIN_EVENTS",
    ),
    ...loadWarehouse(env),
  };
  // On Snowflake the query builders' (projectId, dataset) pair addresses
  // (database, schema), so relation refs resolve as DATABASE.SCHEMA.RELATION.
  if (config.snowflake) {
    config.projectId = config.snowflake.database;
    config.dataset = config.snowflake.schema;
  }
  return config;
}

/**
 * Resolve the warehouse engine and, for Snowflake, its connection settings.
 * Fail-closed: selecting Snowflake without its required settings refuses to
 * boot rather than silently serving empty dashboards.
 */
export function loadWarehouse(
  env: NodeJS.ProcessEnv,
): { warehouse: WarehouseEngine; snowflake?: SnowflakeConfig } {
  const raw = (env.FGP_WAREHOUSE ?? "").trim().toLowerCase();
  if (raw === "" || raw === "bigquery") return { warehouse: "bigquery" };
  if (raw !== "snowflake") {
    throw new Error(`FGP_WAREHOUSE must be "bigquery" or "snowflake", got "${raw}"`);
  }
  const required = (key: string): string => {
    const value = (env[key] ?? "").trim();
    if (!value) throw new Error(`${key} is required when FGP_WAREHOUSE=snowflake`);
    return value;
  };
  return {
    warehouse: "snowflake",
    snowflake: {
      account: required("SNOWFLAKE_ACCOUNT"),
      username: required("SNOWFLAKE_USER"),
      // Env-injected PEMs often arrive with literal "\n"; restore real newlines.
      privateKey: required("SNOWFLAKE_PRIVATE_KEY").replace(/\\n/g, "\n"),
      role: required("SNOWFLAKE_ROLE"),
      warehouse: required("SNOWFLAKE_WAREHOUSE"),
      database: required("SNOWFLAKE_DATABASE"),
      schema: parseNonEmpty(env.SNOWFLAKE_SCHEMA, "FGP_RAW"),
      statementTimeoutSeconds: parsePositiveInt(
        env.FGP_SF_STATEMENT_TIMEOUT_SECONDS,
        60,
        "FGP_SF_STATEMENT_TIMEOUT_SECONDS",
      ),
      poolMax: parsePositiveInt(env.FGP_SF_POOL_MAX, 5, "FGP_SF_POOL_MAX"),
    },
  };
}

/** Return a trimmed non-empty value, or the fallback when unset/blank. */
export function parseNonEmpty(raw: string | undefined, fallback: string): string {
  if (raw === undefined || raw.trim() === "") return fallback;
  return raw.trim();
}

/** Split a comma-separated origin list, trimming and dropping empties. */
export function parseOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
}

/**
 * Parse a strictly-positive integer env var; unset/blank ⇒ `fallback`. Throws
 * (fail-closed) on a non-integer or non-positive value so a typo can't silently
 * disable the cost cap or window bound (mirrors the collector's pepper check).
 */
export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(
      `${name} must be a positive integer (got ${JSON.stringify(raw)})`,
    );
  }
  return n;
}

/** Parse a boolean env var; unset ⇒ `fallback`. Only explicit falsey spellings
 *  (`false`/`0`/`no`/`off`, case-insensitive) turn it off. */
export function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return !["false", "0", "no", "off"].includes(raw.trim().toLowerCase());
}
