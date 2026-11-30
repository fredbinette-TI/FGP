import snowflake from "snowflake-sdk";
import type { QueryClient, QueryParams, QueryRunOptions, Row } from "./bigquery.js";

/**
 * The network seam under {@link SnowflakeClient}: run one statement with
 * POSITIONAL binds and return its rows. The real implementation wraps a
 * `snowflake-sdk` connection pool; tests inject a fake, so importing this module
 * never touches credentials or network.
 */
export interface SnowflakeExecutor {
  execute(sql: string, binds: SnowflakeBind[]): Promise<Row[]>;
}

/** A bind value Snowflake accepts. */
export type SnowflakeBind = string | number | boolean | null;

/**
 * BigQuery-style param type hints (the `types` the query builders already
 * emit) → the Snowflake cast applied to the bound placeholder, so a bound ISO
 * string compares as a real timestamp/date rather than by implicit coercion.
 */
const TYPE_CASTS: Record<string, string> = {
  TIMESTAMP: "TIMESTAMP_TZ",
  DATE: "DATE",
  // INT64 is deliberately NOT cast: Snowflake only accepts a bare bind (not an
  // expression like `?::NUMBER`) in LIMIT, and an integer bind is already typed.
  FLOAT64: "FLOAT",
  BOOL: "BOOLEAN",
  STRING: "VARCHAR",
};

/**
 * Rewrite BigQuery-style named params (`@name`) to Snowflake positional binds
 * (`?`), returning the SQL and the ordered bind list. A name used twice is bound
 * twice. `@` inside single-quoted string literals, double-quoted identifiers and
 * `--` / `/* *\/` comments is left untouched. Unknown names throw — a typo must
 * fail loudly, never bind NULL.
 *
 * Exported for tests.
 */
export function toPositionalBinds(
  sql: string,
  params: QueryParams = {},
  types: Record<string, string> = {},
): { sql: string; binds: SnowflakeBind[] } {
  const binds: SnowflakeBind[] = [];
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    // Skip quoted strings / identifiers verbatim ('' and "" are escapes).
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        if (sql[j] === "\\" && ch === "'") j++;
        j++;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    // Skip comments verbatim.
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      const j = end === -1 ? sql.length : end;
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      const j = end === -1 ? sql.length : end + 2;
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "@" && /[A-Za-z_]/.test(next ?? "")) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
      const name = sql.slice(i + 1, j);
      if (!Object.prototype.hasOwnProperty.call(params, name)) {
        throw new Error(`Unbound query parameter @${name}`);
      }
      binds.push(toBind(params[name]));
      const cast = types[name] ? TYPE_CASTS[types[name].toUpperCase()] : undefined;
      out += cast ? `?::${cast}` : "?";
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return { sql: out, binds };
}

/**
 * Translate the (small) BigQuery-specific surface the query builders emit into
 * Snowflake SQL:
 *
 *   - `` `dataset.relation` `` / `` `project.dataset.relation` `` → unquoted
 *     `schema.relation` / `database.schema.relation` (the dashboard is configured
 *     with no project, so refs resolve as `SCHEMA.RELATION` in the session's
 *     database);
 *   - `TIMESTAMP_TRUNC(col, UNIT)` → `DATE_TRUNC('UNIT', col)`.
 *
 * Anything else BigQuery-only fails LOUDLY here rather than at Snowflake with a
 * confusing parse error — new builder SQL must stay portable or extend this.
 *
 * Exported for tests.
 */
export function toSnowflakeSql(sql: string): string {
  let out = sql.replace(/`([A-Za-z0-9_.-]+)`/g, (_m, ref: string) => ref);
  out = out.replace(
    /TIMESTAMP_TRUNC\(\s*([A-Za-z0-9_.]+)\s*,\s*(MICROSECOND|MILLISECOND|SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR)\s*\)/g,
    (_m, col: string, unit: string) => `DATE_TRUNC('${unit}', ${col})`,
  );
  const leftover = /`|\bTIMESTAMP_TRUNC\b|\bUNNEST\b|\bSTRUCT\s*\(|\bSAFE_|\bCOUNTIF\b/.exec(out);
  if (leftover) {
    throw new Error(`BigQuery-only SQL not translatable to Snowflake: "${leftover[0]}"`);
  }
  return out;
}

/** Coerce a param value to a Snowflake bind (Dates → ISO-8601). */
function toBind(value: unknown): SnowflakeBind {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  throw new Error(`Unsupported query parameter type: ${typeof value}`);
}

/**
 * Normalise one Snowflake result row to the shape the routes already expect
 * from BigQuery: lower-case column keys (Snowflake upper-cases unquoted
 * aliases) and ISO-8601 strings for timestamp/date values.
 *
 * Exported for tests.
 */
export function normaliseRow(row: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    out[key.toLowerCase()] = value instanceof Date ? value.toISOString() : value;
  }
  return out;
}

/**
 * Read-only Snowflake implementation of {@link QueryClient} — the drop-in
 * replacement for {@link BigQueryClient}. The query builders keep emitting
 * `@name` params; this client rewrites them to positional binds, so every user
 * value is still BOUND, never string-interpolated.
 *
 * Read-only is enforced by the Snowflake role the service user is granted
 * (SELECT only) and cost by the dedicated warehouse's size, statement timeout
 * and resource monitor — the analogs of BigQuery's `maximumBytesBilled`.
 */
export class SnowflakeClient implements QueryClient {
  private executor?: SnowflakeExecutor;

  constructor(private readonly executorFactory: () => SnowflakeExecutor) {}

  private getExecutor(): SnowflakeExecutor {
    if (!this.executor) this.executor = this.executorFactory();
    return this.executor;
  }

  async query(
    sql: string,
    params: QueryParams = {},
    opts: QueryRunOptions = {},
  ): Promise<Row[]> {
    const { sql: text, binds } = toPositionalBinds(
      toSnowflakeSql(sql),
      params,
      opts.types,
    );
    const rows = await this.getExecutor().execute(text, binds);
    return rows.map(normaliseRow);
  }
}

/** Connection settings for the real Snowflake executor. */
export interface SnowflakeConnectionConfig {
  account: string;
  username: string;
  /** PEM private key for key-pair auth (from AWS Secrets Manager). */
  privateKey: string;
  role: string;
  warehouse: string;
  database: string;
  schema: string;
  /** Per-statement timeout (seconds) — the hard runaway-query ceiling. */
  statementTimeoutSeconds: number;
  /** Max pooled connections. */
  poolMax: number;
}

/**
 * The real executor: a lazily-created `snowflake-sdk` pool using key-pair auth.
 * Every session pins `STATEMENT_TIMEOUT_IN_SECONDS` so a runaway query is killed
 * rather than burning warehouse credits.
 */
export function createSnowflakeExecutor(
  cfg: SnowflakeConnectionConfig,
): SnowflakeExecutor {
  const pool = snowflake.createPool(
    {
      account: cfg.account,
      username: cfg.username,
      authenticator: "SNOWFLAKE_JWT",
      privateKey: cfg.privateKey,
      role: cfg.role,
      warehouse: cfg.warehouse,
      database: cfg.database,
      schema: cfg.schema,
      application: "fgp-dashboard-api",
    },
    { max: cfg.poolMax, min: 0 },
  );
  return {
    execute(sql, binds) {
      return pool.use(
        (conn) =>
          new Promise<Row[]>((resolve, reject) => {
            conn.execute({
              sqlText: sql,
              binds,
              parameters: {
                STATEMENT_TIMEOUT_IN_SECONDS: cfg.statementTimeoutSeconds,
              },
              complete: (err, _stmt, rows) => {
                if (err) reject(err);
                else resolve((rows ?? []) as Row[]);
              },
            });
          }),
      );
    },
  };
}
