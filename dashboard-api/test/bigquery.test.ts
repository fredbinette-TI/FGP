import { describe, expect, it, vi } from "vitest";
import {
  BigQueryClient,
  NoopQueryClient,
  createQueryClient,
} from "../src/bigquery.js";
import type { Config } from "../src/config.js";

const baseConfig: Config = {
  port: 8080,
  projectId: "",
  dataset: "fgp_raw",
  location: "US",
  maxBytesBilled: "1073741824",
  corsAllowedOrigins: [],
  bqEnabled: true,
  defaultWindowDays: 7,
  maxWindowDays: 92,
};

describe("createQueryClient", () => {
  it("returns a NoopQueryClient when bqEnabled is false", () => {
    expect(createQueryClient({ ...baseConfig, bqEnabled: false })).toBeInstanceOf(
      NoopQueryClient,
    );
  });

  it("returns a BigQueryClient when bqEnabled is true", () => {
    expect(createQueryClient(baseConfig)).toBeInstanceOf(BigQueryClient);
  });
});

describe("NoopQueryClient", () => {
  it("returns no rows without touching the network", async () => {
    await expect(new NoopQueryClient().query("SELECT 1")).resolves.toEqual([]);
  });
});

describe("BigQueryClient", () => {
  it("passes the cost cap, location, params and types to the job", async () => {
    const query = vi.fn().mockResolvedValue([[{ ok: 1 }]]);
    const fakeClient = { query } as unknown as import("@google-cloud/bigquery").BigQuery;

    const client = new BigQueryClient(
      { projectId: "p", location: "EU", maximumBytesBilled: "500" },
      () => fakeClient,
    );
    const rows = await client.query(
      "SELECT @x AS x",
      { x: "v" },
      { types: { x: "STRING" } },
    );

    expect(rows).toEqual([{ ok: 1 }]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({
      query: "SELECT @x AS x",
      params: { x: "v" },
      types: { x: "STRING" },
      location: "EU",
      maximumBytesBilled: "500",
    });
  });

  it("constructs the client lazily (not before the first query)", async () => {
    const factory = vi.fn().mockReturnValue({
      query: vi.fn().mockResolvedValue([[]]),
    } as unknown as import("@google-cloud/bigquery").BigQuery);

    const client = new BigQueryClient(
      { projectId: "", location: "US", maximumBytesBilled: "1" },
      factory,
    );
    expect(factory).not.toHaveBeenCalled();

    await client.query("SELECT 1");
    await client.query("SELECT 1");
    // Singleton: built once, reused across queries.
    expect(factory).toHaveBeenCalledTimes(1);
  });
});
