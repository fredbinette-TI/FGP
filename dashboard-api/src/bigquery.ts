import { BigQuery } from "@google-cloud/bigquery";
import type { Config } from "./config.js";
import { SnowflakeClient, createSnowflakeExecutor } from "./snowflake.js";

/** A single result row from a query. Untyped by design — each route shapes its
 *  own rows. */
export type Row = Record<string, unknown>;

/** Named BigQuery query parameters (`@name` placeholders in the SQL). */
export type QueryParams = Record<string, unknown>;

export interface QueryRunOptions {
  /**
   * Optional BigQuery param type hints (e.g. `{ since: "TIMESTAMP" }`). Needed
   * when a param could be NULL or is otherwise ambiguous; harmless otherwise.
   */
  types?: Record<string, string>;
}

/**
 * Read-only query surface. Exposes ONLY `query()` — no insert/update/DML — so
 * the dashboard read path cannot mutate the warehouse even if a caller tried
 * (defense-in-depth alongside the read-only IAM and the cost cap). This is the
 * injectable, network-free seam of the collector's `Publisher` interface.
 */
export interface QueryClient {
  query(
    sql: string,
    params?: QueryParams,
    opts?: QueryRunOptions,
  ): Promise<Row[]>;
}

/**
 * Runs read-only query jobs against BigQuery. The `@google-cloud/bigquery`
 * client resolves the project from ADC / the metadata server on Cloud Run when
 * none is passed, so only the dataset/location/cap are needed here. The client
 * is constructed LAZILY so importing this module (e.g. in tests) never touches
 * credentials or network — exactly like the collector's `PubSubPublisher`.
 *
 * Every job carries `maximumBytesBilled` (the cost cap) and the configured
 * `location`, and every user value is passed as a NAMED PARAMETER — never
 * string-interpolated into the SQL.
 */
export class BigQueryClient implements QueryClient {
  private client?: BigQuery;
  private readonly clientFactory: () => BigQuery;

  constructor(
    private readonly opts: {
      projectId: string;
      location: string;
      maximumBytesBilled: string;
    },
    clientFactory?: () => BigQuery,
  ) {
    this.clientFactory =
      clientFactory ??
      (() =>
        new BigQuery(
          opts.projectId ? { projectId: opts.projectId } : undefined,
        ));
  }

  private getClient(): BigQuery {
    if (!this.client) this.client = this.clientFactory();
    return this.client;
  }

  async query(
    sql: string,
    params: QueryParams = {},
    opts: QueryRunOptions = {},
  ): Promise<Row[]> {
    const [rows] = await this.getClient().query({
      query: sql,
      params,
      types: opts.types,
      location: this.opts.location,
      // Hard cost ceiling: BigQuery kills a job that would scan more than this
      // rather than billing it. Applied to EVERY job, not just user endpoints.
      maximumBytesBilled: this.opts.maximumBytesBilled,
    });
    return rows as Row[];
  }
}

/**
 * Network-free degrade selected when `FGP_BQ_ENABLED` is falsey (local/dev
 * without ADC). Returns no rows — the read-path analog of the collector's
 * `NoopPublisher`, so the HTTP surface boots and serves without any GCP.
 */
export class NoopQueryClient implements QueryClient {
  async query(): Promise<Row[]> {
    return [];
  }
}

/**
 * Chooses the query client from config: the {@link NoopQueryClient} degrade
 * when `bqEnabled` (`FGP_BQ_ENABLED`) is false, a lazy `SnowflakeClient` when
 * `FGP_WAREHOUSE=snowflake`, else the real lazy {@link BigQueryClient}.
 */
export function createQueryClient(config: Config): QueryClient {
  if (!config.bqEnabled) return new NoopQueryClient();
  if (config.warehouse === "snowflake" && config.snowflake) {
    const sf = config.snowflake;
    return new SnowflakeClient(() => createSnowflakeExecutor(sf));
  }
  return new BigQueryClient({
    projectId: config.projectId,
    location: config.location,
    maximumBytesBilled: config.maxBytesBilled,
  });
}
