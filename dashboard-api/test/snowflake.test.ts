import { describe, expect, it, vi } from "vitest";
import {
  SnowflakeClient,
  normaliseRow,
  toPositionalBinds,
  type SnowflakeExecutor,
} from "../src/snowflake.js";
import { createQueryClient, NoopQueryClient, BigQueryClient } from "../src/bigquery.js";
import { loadConfig, loadWarehouse } from "../src/config.js";
import * as Q from "../src/queries.js";
import { buildIdentitySummaryQuery, resolveWindow } from "../src/queries.js";
import { toSnowflakeSql } from "../src/snowflake.js";

describe("toPositionalBinds", () => {
  it("rewrites @names to ? in order, binding repeats twice", () => {
    const { sql, binds } = toPositionalBinds(
      "SELECT 1 WHERE a >= @since AND b < @until OR c >= @since LIMIT @limit",
      { since: "s", until: "u", limit: 10 },
    );
    expect(sql).toBe("SELECT 1 WHERE a >= ? AND b < ? OR c >= ? LIMIT ?");
    expect(binds).toEqual(["s", "u", "s", 10]);
  });

  it("applies casts from the BigQuery type hints", () => {
    const { sql } = toPositionalBinds(
      "WHERE ts >= @since AND day < @day LIMIT @limit",
      { since: "s", day: "d", limit: 5 },
      { since: "TIMESTAMP", day: "DATE", limit: "INT64" },
    );
    expect(sql).toBe("WHERE ts >= ?::TIMESTAMP_TZ AND day < ?::DATE LIMIT ?");
  });

  it("leaves @ inside strings, quoted identifiers and comments alone", () => {
    const { sql, binds } = toPositionalBinds(
      `SELECT 'a@b.com', "col@x" -- @nope\n/* @nope */ FROM t WHERE x = @x`,
      { x: 1 },
    );
    expect(sql).toBe(`SELECT 'a@b.com', "col@x" -- @nope\n/* @nope */ FROM t WHERE x = ?`);
    expect(binds).toEqual([1]);
  });

  it("handles escaped quotes inside string literals", () => {
    const { sql } = toPositionalBinds("SELECT 'it''s @x' WHERE y = @y", { y: 2 });
    expect(sql).toBe("SELECT 'it''s @x' WHERE y = ?");
  });

  it("throws on an unbound parameter rather than binding NULL", () => {
    expect(() => toPositionalBinds("WHERE a = @missing", {})).toThrow(
      "Unbound query parameter @missing",
    );
  });

  it("converts Dates to ISO strings and undefined to null", () => {
    const d = new Date("2026-01-02T03:04:05.000Z");
    const { binds } = toPositionalBinds("@a @b", { a: d, b: undefined });
    expect(binds).toEqual(["2026-01-02T03:04:05.000Z", null]);
  });

  it("rejects unsupported param types", () => {
    expect(() => toPositionalBinds("@a", { a: { x: 1 } })).toThrow(/Unsupported/);
  });

  it("rewrites a real query builder's SQL completely", () => {
    const window = resolveWindow(
      "2026-01-01T00:00:00.000Z",
      "2026-01-08T00:00:00.000Z",
      { now: new Date("2026-01-08T00:00:00.000Z"), defaultWindowDays: 7, maxWindowDays: 92 },
    );
    const q = buildIdentitySummaryQuery("proj", "fgp_raw", window);
    const { sql, binds } = toPositionalBinds(q.sql, q.params, q.types);
    expect(sql).not.toMatch(/@[A-Za-z_]/);
    expect(binds.length).toBeGreaterThan(0);
  });
});

describe("normaliseRow", () => {
  it("lower-cases keys and ISO-formats dates", () => {
    expect(
      normaliseRow({
        DAY: new Date("2026-01-01T00:00:00.000Z"),
        PIXEL_ID: "px",
        EVENTS: 3,
      }),
    ).toEqual({ day: "2026-01-01T00:00:00.000Z", pixel_id: "px", events: 3 });
  });
});

describe("SnowflakeClient", () => {
  it("executes rewritten SQL with positional binds and normalises rows", async () => {
    const execute = vi.fn(async () => [{ EVENTS: 7 }]);
    const client = new SnowflakeClient(() => ({ execute }));

    const rows = await client.query(
      "SELECT COUNT(*) AS events FROM t WHERE ts >= @since",
      { since: "2026-01-01T00:00:00.000Z" },
      { types: { since: "TIMESTAMP" } },
    );

    expect(execute).toHaveBeenCalledWith(
      "SELECT COUNT(*) AS events FROM t WHERE ts >= ?::TIMESTAMP_TZ",
      ["2026-01-01T00:00:00.000Z"],
    );
    expect(rows).toEqual([{ events: 7 }]);
  });

  it("creates the executor lazily, once", async () => {
    const executor: SnowflakeExecutor = { execute: vi.fn(async () => []) };
    const factory = vi.fn(() => executor);
    const client = new SnowflakeClient(factory);
    expect(factory).not.toHaveBeenCalled();
    await client.query("SELECT 1");
    await client.query("SELECT 1");
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("propagates executor errors", async () => {
    const client = new SnowflakeClient(() => ({
      execute: vi.fn().mockRejectedValue(new Error("warehouse suspended")),
    }));
    await expect(client.query("SELECT 1")).rejects.toThrow("warehouse suspended");
  });
});

const SF_ENV = {
  FGP_WAREHOUSE: "snowflake",
  SNOWFLAKE_ACCOUNT: "ti-fgp",
  SNOWFLAKE_USER: "FGP_DASHBOARD",
  SNOWFLAKE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----",
  SNOWFLAKE_ROLE: "FGP_READER",
  SNOWFLAKE_WAREHOUSE: "FGP_DASHBOARD_WH",
  SNOWFLAKE_DATABASE: "FGP",
};

describe("warehouse config", () => {
  it("defaults to BigQuery", () => {
    expect(loadWarehouse({})).toEqual({ warehouse: "bigquery" });
    expect(loadConfig({}).warehouse).toBe("bigquery");
  });

  it("loads Snowflake settings with defaults and restores PEM newlines", () => {
    const { warehouse, snowflake } = loadWarehouse(SF_ENV);
    expect(warehouse).toBe("snowflake");
    expect(snowflake).toMatchObject({
      account: "ti-fgp",
      schema: "FGP_RAW",
      statementTimeoutSeconds: 60,
      poolMax: 5,
    });
    expect(snowflake!.privateKey).toBe(
      "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
    );
  });

  it("addresses DATABASE.SCHEMA via the builders' (projectId, dataset) pair", () => {
    const cfg = loadConfig(SF_ENV);
    expect(cfg.projectId).toBe("FGP");
    expect(cfg.dataset).toBe("FGP_RAW");
  });

  it("refuses to boot when a required Snowflake setting is missing", () => {
    const { SNOWFLAKE_ROLE: _omit, ...env } = SF_ENV;
    expect(() => loadWarehouse(env)).toThrow(/SNOWFLAKE_ROLE is required/);
  });

  it("rejects an unknown engine", () => {
    expect(() => loadWarehouse({ FGP_WAREHOUSE: "redshift" })).toThrow(/FGP_WAREHOUSE/);
  });
});

describe("createQueryClient engine selection", () => {
  it("returns a SnowflakeClient for FGP_WAREHOUSE=snowflake", () => {
    expect(createQueryClient(loadConfig(SF_ENV))).toBeInstanceOf(SnowflakeClient);
  });

  it("still honours the FGP_BQ_ENABLED=false Noop degrade", () => {
    expect(
      createQueryClient(loadConfig({ ...SF_ENV, FGP_BQ_ENABLED: "false" })),
    ).toBeInstanceOf(NoopQueryClient);
  });

  it("returns a BigQueryClient by default", () => {
    expect(createQueryClient(loadConfig({}))).toBeInstanceOf(BigQueryClient);
  });
});

describe("toSnowflakeSql", () => {
  it("unquotes backtick relation refs", () => {
    expect(toSnowflakeSql("FROM `FGP_RAW.identity_map`")).toBe("FROM FGP_RAW.identity_map");
  });

  it("rewrites TIMESTAMP_TRUNC to DATE_TRUNC", () => {
    expect(toSnowflakeSql("TIMESTAMP_TRUNC(received_at, MINUTE) AS bucket")).toBe(
      "DATE_TRUNC('MINUTE', received_at) AS bucket",
    );
  });

  it("fails loudly on untranslatable BigQuery syntax", () => {
    expect(() => toSnowflakeSql("FROM t, UNNEST(arr)")).toThrow(/UNNEST/);
    expect(() => toSnowflakeSql("SELECT SAFE_CAST(x AS INT64)")).toThrow(/SAFE_/);
  });

  // Guard: EVERY dashboard query builder must translate cleanly, so adding a
  // BigQuery-only construct to a builder breaks this test, not production.
  it("translates every query builder's output with all params bound", () => {
    const window = {
      since: new Date("2026-07-10T00:00:00.000Z"),
      until: new Date("2026-07-15T00:00:00.000Z"),
    };
    const P = "";
    const D = "FGP_RAW";
    const built = [
      Q.buildIdentitySummaryQuery(P, D, window),
      Q.buildIdTypeBreakdownQuery(P, D, window, 50),
      Q.buildCrossSiteSummaryQuery(P, D, "rollup_cross_site_daily", window),
      Q.buildCoVisitationQuery(P, D, window, 50),
      Q.buildSiteBreakdownQuery(P, D, window, 50),
      Q.buildSharedUsersQuery(P, D, window, 50),
      Q.buildAssistedLeadsQuery(P, D, window, "lead", 50),
      Q.buildLeadsSummaryQuery(P, D, window, "lead"),
      Q.buildLeadsBySiteQuery(P, D, window, "lead", 50),
      Q.buildPixelHealthQuery(P, D, window, 50),
      Q.buildSilentDomainsQuery(P, D, window, 1, 1, 50),
      Q.buildRealtimePulseQuery(P, D, window),
      Q.buildRealtimeFeedQuery(P, D, window, 50),
    ];
    const builderCount = Object.keys(Q).filter((k) => /^build.*Query$/.test(k)).length;
    expect(built).toHaveLength(builderCount);
    for (const q of built) {
      const { sql, binds } = toPositionalBinds(toSnowflakeSql(q.sql), q.params, q.types);
      expect(sql).not.toMatch(/`|TIMESTAMP_TRUNC|@[A-Za-z_]/);
      expect(sql).toContain("FGP_RAW.");
      expect(binds.every((b) => b !== undefined)).toBe(true);
    }
  });
});
