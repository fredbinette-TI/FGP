import { describe, expect, it } from "vitest";
import request from "supertest";
import { buildApp } from "../src/app.js";
import type { QueryClient, QueryParams, QueryRunOptions, Row } from "../src/bigquery.js";

/** Records every query and returns canned rows — no GCP, no network. */
class FakeQueryClient implements QueryClient {
  public calls: { sql: string; params?: QueryParams; opts?: QueryRunOptions }[] =
    [];
  constructor(private readonly rows: Row[] = []) {}
  async query(
    sql: string,
    params?: QueryParams,
    opts?: QueryRunOptions,
  ): Promise<Row[]> {
    this.calls.push({ sql, params, opts });
    return this.rows;
  }
}

/** A client whose query always rejects (simulates an unreachable BigQuery). */
class ThrowingQueryClient implements QueryClient {
  async query(): Promise<Row[]> {
    throw new Error("bigquery unreachable");
  }
}

// Fixed clock so the default window is deterministic.
const NOW = new Date("2026-07-16T00:00:00.000Z");

describe("GET /healthz", () => {
  it("returns 200 without touching BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get("/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
    expect(bq.calls).toHaveLength(0);
  });
});

describe("GET /readyz", () => {
  it("returns 200 when the cheap BigQuery probe resolves", async () => {
    const res = await request(
      buildApp({ bq: new FakeQueryClient(), now: () => NOW }),
    ).get("/readyz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready" });
  });

  it("returns 503 when BigQuery is unreachable", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/readyz");
    expect(res.status).toBe(503);
  });
});

describe("GET /api/identities/summary", () => {
  it("builds a parameterized, partition-filtered query over the identity_map view", async () => {
    const bq = new FakeQueryClient([
      { day: { value: "2026-07-15" }, resolved_identities: 3, identity_edges: 5 },
    ]);
    const res = await request(
      buildApp({ bq, projectId: "proj", dataset: "fgp_raw", now: () => NOW }),
    ).get("/api/identities/summary?since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z");

    expect(res.status).toBe(200);
    expect(bq.calls).toHaveLength(1);
    const { sql, params, opts } = bq.calls[0];

    // Reads the VIEW (inherits consent + bot exclusion), not the base table.
    expect(sql).toContain("`proj.fgp_raw.identity_map`");
    expect(sql).not.toContain("raw_pixel_events");
    // Partition filter is ALWAYS present.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    // Parameterized — no interpolated user input.
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
    });
    expect(opts?.types).toEqual({ since: "TIMESTAMP", until: "TIMESTAMP" });

    // Fake rows map to the response shape.
    expect(res.body.rows).toEqual([
      { day: "2026-07-15", resolvedIdentities: 3, identityEdges: 5 },
    ]);
    expect(res.body.window).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
    });
  });

  it("defaults to a bounded window when since/until are omitted", async () => {
    const bq = new FakeQueryClient();
    const res = await request(
      buildApp({ bq, defaultWindowDays: 7, now: () => NOW }),
    ).get("/api/identities/summary");

    expect(res.status).toBe(200);
    expect(res.body.window).toEqual({
      since: "2026-07-09T00:00:00.000Z",
      until: "2026-07-16T00:00:00.000Z",
    });
    // Still a bounded, parameterized query.
    expect(bq.calls[0].params).toEqual({
      since: "2026-07-09T00:00:00.000Z",
      until: "2026-07-16T00:00:00.000Z",
    });
  });

  it("rejects an over-wide (near-unbounded) window BEFORE hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(
      buildApp({ bq, maxWindowDays: 92, now: () => NOW }),
    ).get("/api/identities/summary?since=2000-01-01T00:00:00Z&until=2026-07-16T00:00:00Z");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/exceeds the maximum/);
    // No query was ever issued.
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects a malformed timestamp with 400 (never an unhandled 500)", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/identities/summary?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/valid ISO-8601/);
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects since >= until with 400", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/identities/summary?since=2026-07-15T00:00:00Z&until=2026-07-10T00:00:00Z",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });
});

describe("GET /api/identities/id-type-breakdown", () => {
  it("reads the identity_map view, shapes id-type counts, and binds a clamped LIMIT", async () => {
    const bq = new FakeQueryClient([
      { id_type: "email_sha256", resolved_ids: 120 },
      { id_type: "device_fp", resolved_ids: 8 },
    ]);
    const res = await request(
      buildApp({
        bq,
        projectId: "proj",
        dataset: "fgp_raw",
        maxResultRows: 500,
        now: () => NOW,
      }),
    ).get(
      "/api/identities/id-type-breakdown?since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z&limit=10",
    );

    expect(res.status).toBe(200);
    expect(bq.calls).toHaveLength(1);
    const { sql, params, opts } = bq.calls[0];
    // Reads the consent+bot-gated VIEW (not the base table); partition-filtered.
    expect(sql).toContain("`proj.fgp_raw.identity_map`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    // The id_value (a hash) is aggregated away, never projected.
    expect(sql).toContain("COUNT(DISTINCT id.id_value) AS resolved_ids");
    expect(sql).not.toContain("id_value AS");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      limit: 10,
    });
    expect(opts?.types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
    // Response carries counts + the id-type label only — never a hash/id_value.
    expect(res.body.rows).toEqual([
      { idType: "email_sha256", resolvedIds: 120 },
      { idType: "device_fp", resolvedIds: 8 },
    ]);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("id_value");
    expect(serialized).not.toMatch(/hash/i);
  });

  it("clamps a limit above the operator max", async () => {
    const bq = new FakeQueryClient();
    await request(buildApp({ bq, maxResultRows: 500, now: () => NOW })).get(
      "/api/identities/id-type-breakdown?limit=9000",
    );
    expect(bq.calls[0].params?.limit).toBe(500);
  });

  it("rejects a bad window with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/identities/id-type-breakdown?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects a bad limit with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/identities/id-type-breakdown?limit=0",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors (e.g. view unavailable)", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/identities/id-type-breakdown");
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "upstream query failed" });
  });
});

describe("GET /api/cross-site/summary", () => {
  it("reads the rollup TABLE with a day-partition filter and shapes the rows", async () => {
    const bq = new FakeQueryClient([
      {
        day: { value: "2026-07-14" },
        distinct_persons: 12,
        cross_site_persons: 3,
        distinct_sites: 5,
        event_count: 40,
      },
    ]);
    const res = await request(
      buildApp({ bq, projectId: "proj", dataset: "fgp_raw", now: () => NOW }),
    ).get(
      "/api/cross-site/summary?since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z",
    );

    expect(res.status).toBe(200);
    expect(bq.calls).toHaveLength(1);
    const { sql, params, opts } = bq.calls[0];

    // Reads the materialized rollup, NOT the view / base table.
    expect(sql).toContain("`proj.fgp_raw.rollup_cross_site_daily`");
    expect(sql).not.toContain("cross_site_value");
    expect(sql).not.toContain("raw_pixel_events");
    // day-partition filter is ALWAYS present, DATE-typed, parameterized.
    expect(sql).toContain("WHERE day >= @since AND day < @until");
    expect(params).toEqual({ since: "2026-07-10", until: "2026-07-15" });
    expect(opts?.types).toEqual({ since: "DATE", until: "DATE" });

    expect(res.body.rows).toEqual([
      {
        day: "2026-07-14",
        distinctPersons: 12,
        crossSitePersons: 3,
        distinctSites: 5,
        eventCount: 40,
      },
    ]);
    expect(res.body.window).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
    });
  });

  it("honours a custom rollup table name", async () => {
    const bq = new FakeQueryClient();
    await request(
      buildApp({
        bq,
        dataset: "fgp_raw",
        rollupCrossSiteTable: "custom_rollup",
        now: () => NOW,
      }),
    ).get("/api/cross-site/summary");
    expect(bq.calls[0].sql).toContain("`fgp_raw.custom_rollup`");
  });

  it("rejects a bad window with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/cross-site/summary?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 (not a hang) when the rollup query errors (e.g. enable_rollups off ⇒ table missing)", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/cross-site/summary");
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "upstream query failed" });
  });
});

describe("GET /api/cross-site/co-visitation", () => {
  it("reads the view, shapes site-pair rows, and binds a clamped LIMIT", async () => {
    const bq = new FakeQueryClient([
      { site_a: "siteX", site_b: "siteY", shared_persons: 9 },
    ]);
    const res = await request(
      buildApp({
        bq,
        projectId: "proj",
        dataset: "fgp_raw",
        maxResultRows: 500,
        now: () => NOW,
      }),
    ).get(
      "/api/cross-site/co-visitation?since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z&limit=10",
    );

    expect(res.status).toBe(200);
    expect(bq.calls).toHaveLength(1);
    const { sql, params, opts } = bq.calls[0];
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      limit: 10,
    });
    expect(opts?.types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
    expect(res.body.rows).toEqual([
      { siteA: "siteX", siteB: "siteY", sharedPersons: 9 },
    ]);
  });

  it("clamps a limit above the operator max", async () => {
    const bq = new FakeQueryClient();
    await request(buildApp({ bq, maxResultRows: 500, now: () => NOW })).get(
      "/api/cross-site/co-visitation?limit=9000",
    );
    expect(bq.calls[0].params?.limit).toBe(500);
  });

  it("rejects a bad window with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/cross-site/co-visitation?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects a bad limit with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/cross-site/co-visitation?limit=0",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/cross-site/co-visitation");
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "upstream query failed" });
  });
});

describe("GET /api/cross-site/site-breakdown", () => {
  it("reads the view, shapes per-domain rows, and binds a clamped LIMIT", async () => {
    const bq = new FakeQueryClient([
      { site: "shop", visitors: 120, events: 900 },
      { site: "blog", visitors: 40, events: 210 },
    ]);
    const res = await request(
      buildApp({
        bq,
        projectId: "proj",
        dataset: "fgp_raw",
        maxResultRows: 500,
        now: () => NOW,
      }),
    ).get(
      "/api/cross-site/site-breakdown?since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z&limit=10",
    );

    expect(res.status).toBe(200);
    expect(bq.calls).toHaveLength(1);
    const { sql, params, opts } = bq.calls[0];
    // Reads the view (not the base table / rollup); partition-filtered.
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    // No person hash is ever projected.
    expect(sql).not.toContain("master_person_id AS");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      limit: 10,
    });
    expect(opts?.types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
    expect(res.body.rows).toEqual([
      { site: "shop", visitors: 120, events: 900 },
      { site: "blog", visitors: 40, events: 210 },
    ]);
  });

  it("clamps a limit above the operator max", async () => {
    const bq = new FakeQueryClient();
    await request(buildApp({ bq, maxResultRows: 500, now: () => NOW })).get(
      "/api/cross-site/site-breakdown?limit=9000",
    );
    expect(bq.calls[0].params?.limit).toBe(500);
  });

  it("rejects a bad window with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/cross-site/site-breakdown?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors (e.g. view unavailable)", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/cross-site/site-breakdown");
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "upstream query failed" });
  });
});

describe("GET /api/cross-site/shared-users", () => {
  it("shapes the site-count distribution rows", async () => {
    const bq = new FakeQueryClient([
      { site_count: 3, persons: 12 },
      { site_count: 2, persons: 40 },
    ]);
    const res = await request(
      buildApp({ bq, projectId: "proj", dataset: "fgp_raw", now: () => NOW }),
    ).get("/api/cross-site/shared-users");

    expect(res.status).toBe(200);
    expect(bq.calls[0].sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(bq.calls[0].sql).toContain("WHERE site_count > 1");
    expect(res.body.rows).toEqual([
      { siteCount: 3, persons: 12 },
      { siteCount: 2, persons: 40 },
    ]);
  });

  it("rejects a bad window with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/cross-site/shared-users?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/cross-site/shared-users");
    expect(res.status).toBe(502);
  });
});

describe("GET /api/cross-site/assisted-leads", () => {
  it("shapes rows and binds the required conversion event as a param", async () => {
    const bq = new FakeQueryClient([
      {
        converting_site: "shop",
        assisting_site: "blog",
        assisted_conversions: 7,
      },
    ]);
    const res = await request(
      buildApp({ bq, projectId: "proj", dataset: "fgp_raw", now: () => NOW }),
    ).get(
      "/api/cross-site/assisted-leads?event=purchase&since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z",
    );

    expect(res.status).toBe(200);
    const { sql, params, opts } = bq.calls[0];
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).toContain("event_name = @conversion_event");
    expect(sql).not.toContain("purchase");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      conversion_event: "purchase",
      limit: 500,
    });
    expect(opts?.types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      conversion_event: "STRING",
      limit: "INT64",
    });
    expect(res.body.rows).toEqual([
      { convertingSite: "shop", assistingSite: "blog", assistedConversions: 7 },
    ]);
  });

  it("returns 400 when the required event param is missing", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/cross-site/assisted-leads",
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/event/);
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects a bad window with 400 (even with a valid event)", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/cross-site/assisted-leads?event=purchase&since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/cross-site/assisted-leads?event=purchase");
    expect(res.status).toBe(502);
  });
});

describe("GET /api/leads/summary", () => {
  it("shapes daily lead rows and binds the required event as a param", async () => {
    const bq = new FakeQueryClient([
      { day: { value: "2026-07-14" }, leads: 12, lead_persons: 9 },
    ]);
    const res = await request(
      buildApp({ bq, projectId: "proj", dataset: "fgp_raw", now: () => NOW }),
    ).get(
      "/api/leads/summary?event=signup&since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z",
    );

    expect(res.status).toBe(200);
    const { sql, params, opts } = bq.calls[0];
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).toContain("event_name = @event");
    expect(sql).not.toContain("signup");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      event: "signup",
    });
    expect(opts?.types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      event: "STRING",
    });
    expect(res.body.rows).toEqual([{ day: "2026-07-14", leads: 12, leadPersons: 9 }]);
    // Never leaks the person hash into the response body.
    expect(JSON.stringify(res.body)).not.toContain("master_person_id");
  });

  it("returns 400 when the required event param is missing", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/leads/summary",
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/event/);
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects a bad window with 400 (even with a valid event)", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/leads/summary?event=signup&since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/leads/summary?event=signup");
    expect(res.status).toBe(502);
  });
});

describe("GET /api/leads/by-site", () => {
  it("shapes per-domain lead rows and binds a clamped LIMIT", async () => {
    const bq = new FakeQueryClient([
      { site: "shop", leads: 20, lead_persons: 15 },
      { site: "blog", leads: 4, lead_persons: 4 },
    ]);
    const res = await request(
      buildApp({
        bq,
        projectId: "proj",
        dataset: "fgp_raw",
        maxResultRows: 500,
        now: () => NOW,
      }),
    ).get("/api/leads/by-site?event=signup&limit=10");

    expect(res.status).toBe(200);
    const { sql, params } = bq.calls[0];
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).toContain("pixel_id AS site");
    expect(params?.limit).toBe(10);
    expect(res.body.rows).toEqual([
      { site: "shop", leads: 20, leadPersons: 15 },
      { site: "blog", leads: 4, leadPersons: 4 },
    ]);
  });

  it("returns 400 when the required event param is missing", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/leads/by-site",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects a bad limit with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/leads/by-site?event=signup&limit=0",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });
});

describe("GET /api/pixel-health/summary", () => {
  it("reads the raw_pixel_events base table, aggregate-only, and shapes rows", async () => {
    const bq = new FakeQueryClient([
      {
        pixel_id: "px-1",
        events: 900,
        active_days: 6,
        first_seen: { value: "2026-07-10T01:00:00.000Z" },
        last_seen: { value: "2026-07-15T22:00:00.000Z" },
      },
    ]);
    const res = await request(
      buildApp({ bq, projectId: "proj", dataset: "fgp_raw", now: () => NOW }),
    ).get(
      "/api/pixel-health/summary?since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z",
    );

    expect(res.status).toBe(200);
    const { sql, opts } = bq.calls[0];
    // The one non-view read surface — but aggregate-only + partition-filtered.
    expect(sql).toContain("`proj.fgp_raw.raw_pixel_events`");
    expect(sql).not.toContain("cross_site_value");
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).toContain("pixel_id IS NOT NULL");
    // No identity/PII column is projected off the base table.
    expect(sql).not.toContain("master_person_id");
    expect(sql).not.toContain("email_sha256");
    expect(sql).not.toContain("device_fp");
    expect(opts?.types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
    expect(res.body.rows).toEqual([
      {
        pixelId: "px-1",
        events: 900,
        activeDays: 6,
        firstSeen: "2026-07-10T01:00:00.000Z",
        lastSeen: "2026-07-15T22:00:00.000Z",
      },
    ]);
    // Privacy contract: nothing identity-shaped in the response body.
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("master_person_id");
    expect(serialized).not.toMatch(/sha256/i);
  });

  it("clamps a limit above the operator max", async () => {
    const bq = new FakeQueryClient();
    await request(buildApp({ bq, maxResultRows: 500, now: () => NOW })).get(
      "/api/pixel-health/summary?limit=9000",
    );
    expect(bq.calls[0].params?.limit).toBe(500);
  });

  it("rejects a bad window with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/pixel-health/summary?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/pixel-health/summary");
    expect(res.status).toBe(502);
  });
});

describe("GET /api/pixel-health/silent-domains", () => {
  it("shapes the silent-domain list with baseline/recent params from config", async () => {
    const bq = new FakeQueryClient([
      {
        pixel_id: "px-dead",
        baseline_events: 400,
        last_seen: { value: "2026-07-12T09:00:00.000Z" },
      },
    ]);
    const res = await request(
      buildApp({
        bq,
        projectId: "proj",
        dataset: "fgp_raw",
        silentRecentDays: 1,
        silentMinEvents: 1,
        now: () => NOW,
      }),
    ).get(
      "/api/pixel-health/silent-domains?since=2026-07-10T00:00:00Z&until=2026-07-15T00:00:00Z",
    );

    expect(res.status).toBe(200);
    const { sql, params, opts } = bq.calls[0];
    expect(sql).toContain("`proj.fgp_raw.raw_pixel_events`");
    expect(sql).toContain("WHERE r.pixel_id IS NULL");
    // recent_since = until − 1 day → 2026-07-14; min_events default 1.
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      recent_since: "2026-07-14T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      min_events: 1,
      limit: 500,
    });
    expect(opts?.types).toEqual({
      since: "TIMESTAMP",
      recent_since: "TIMESTAMP",
      until: "TIMESTAMP",
      min_events: "INT64",
      limit: "INT64",
    });
    expect(res.body.rows).toEqual([
      {
        pixelId: "px-dead",
        baselineEvents: 400,
        lastSeen: "2026-07-12T09:00:00.000Z",
      },
    ]);
  });

  it("honours request-level recentDays / minEvents overrides", async () => {
    const bq = new FakeQueryClient();
    await request(
      buildApp({ bq, silentRecentDays: 1, silentMinEvents: 1, now: () => NOW }),
    ).get(
      "/api/pixel-health/silent-domains?since=2026-07-05T00:00:00Z&until=2026-07-15T00:00:00Z&recentDays=3&minEvents=25",
    );
    expect(bq.calls[0].params).toMatchObject({
      recent_since: "2026-07-12T00:00:00.000Z",
      min_events: 25,
    });
  });

  it("rejects a bad recentDays with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/pixel-health/silent-domains?recentDays=0",
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/recentDays/);
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects a bad minEvents with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/pixel-health/silent-domains?minEvents=-4",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/pixel-health/silent-domains");
    expect(res.status).toBe(502);
  });
});

describe("GET /api/realtime/pulse", () => {
  it("reads the view live and shapes the one-row counters", async () => {
    const bq = new FakeQueryClient([
      { events: 120, active_sites: 4, persons: 30, cross_site_persons: 6 },
    ]);
    const res = await request(
      buildApp({ bq, projectId: "proj", dataset: "fgp_raw", now: () => NOW }),
    ).get(
      "/api/realtime/pulse?since=2026-07-15T23:55:00Z&until=2026-07-16T00:00:00Z",
    );

    expect(res.status).toBe(200);
    expect(bq.calls).toHaveLength(1);
    const { sql, params, opts } = bq.calls[0];
    // Reads the view LIVE (not the day-grained rollup); partition-filtered.
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("rollup_cross_site_daily");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    // Person hash is aggregated to a count, never projected.
    expect(sql).not.toContain("master_person_id AS");
    expect(params).toEqual({
      since: "2026-07-15T23:55:00.000Z",
      until: "2026-07-16T00:00:00.000Z",
    });
    expect(opts?.types).toEqual({ since: "TIMESTAMP", until: "TIMESTAMP" });
    expect(res.body.rows).toEqual([
      { events: 120, activeSites: 4, persons: 30, crossSitePersons: 6 },
    ]);
    expect(res.body.window).toEqual({
      since: "2026-07-15T23:55:00.000Z",
      until: "2026-07-16T00:00:00.000Z",
    });
    // Privacy contract: nothing identity-shaped leaks into the response body.
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("master_person_id");
    expect(serialized).not.toMatch(/sha256/i);
  });

  it("defaults to a bounded window when since/until are omitted", async () => {
    const bq = new FakeQueryClient();
    const res = await request(
      buildApp({ bq, defaultWindowDays: 7, now: () => NOW }),
    ).get("/api/realtime/pulse");
    expect(res.status).toBe(200);
    expect(bq.calls[0].params).toEqual({
      since: "2026-07-09T00:00:00.000Z",
      until: "2026-07-16T00:00:00.000Z",
    });
  });

  it("rejects a bad window with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/realtime/pulse?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/realtime/pulse");
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "upstream query failed" });
  });
});

describe("GET /api/realtime/feed", () => {
  it("shapes minute-bucketed ticker rows and binds a clamped LIMIT", async () => {
    const bq = new FakeQueryClient([
      {
        bucket: { value: "2026-07-15T23:59:00.000Z" },
        pixel_id: "px-1",
        event_name: "page_view",
        events: 12,
      },
    ]);
    const res = await request(
      buildApp({
        bq,
        projectId: "proj",
        dataset: "fgp_raw",
        maxResultRows: 500,
        now: () => NOW,
      }),
    ).get(
      "/api/realtime/feed?since=2026-07-15T23:55:00Z&until=2026-07-16T00:00:00Z&limit=10",
    );

    expect(res.status).toBe(200);
    const { sql, params, opts } = bq.calls[0];
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).toContain("TIMESTAMP_TRUNC(received_at, MINUTE) AS bucket");
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    // Aggregate ticker — never selects an identity column.
    expect(sql).not.toContain("master_person_id");
    expect(params).toEqual({
      since: "2026-07-15T23:55:00.000Z",
      until: "2026-07-16T00:00:00.000Z",
      limit: 10,
    });
    expect(opts?.types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
    expect(res.body.rows).toEqual([
      {
        bucket: "2026-07-15T23:59:00.000Z",
        pixelId: "px-1",
        eventName: "page_view",
        events: 12,
      },
    ]);
    expect(JSON.stringify(res.body)).not.toContain("master_person_id");
  });

  it("clamps a limit above the operator max", async () => {
    const bq = new FakeQueryClient();
    await request(buildApp({ bq, maxResultRows: 500, now: () => NOW })).get(
      "/api/realtime/feed?limit=9000",
    );
    expect(bq.calls[0].params?.limit).toBe(500);
  });

  it("rejects a bad window with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/realtime/feed?since=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("rejects a bad limit with 400 before hitting BigQuery", async () => {
    const bq = new FakeQueryClient();
    const res = await request(buildApp({ bq, now: () => NOW })).get(
      "/api/realtime/feed?limit=0",
    );
    expect(res.status).toBe(400);
    expect(bq.calls).toHaveLength(0);
  });

  it("degrades to 502 when the query errors", async () => {
    const res = await request(
      buildApp({ bq: new ThrowingQueryClient(), now: () => NOW }),
    ).get("/api/realtime/feed");
    expect(res.status).toBe(502);
  });
});

describe("CORS", () => {
  it("denies cross-origin by default (empty allowlist) but always sets Vary", async () => {
    const res = await request(buildApp({ bq: new FakeQueryClient(), now: () => NOW }))
      .get("/healthz")
      .set("Origin", "https://evil.example");
    expect(res.headers["vary"]).toBe("Origin");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("reflects an allowlisted origin", async () => {
    const res = await request(
      buildApp({
        bq: new FakeQueryClient(),
        allowedOrigins: ["https://dash.example"],
        now: () => NOW,
      }),
    )
      .get("/healthz")
      .set("Origin", "https://dash.example");
    expect(res.headers["access-control-allow-origin"]).toBe("https://dash.example");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("short-circuits OPTIONS preflight with 204", async () => {
    const res = await request(buildApp({ bq: new FakeQueryClient(), now: () => NOW }))
      .options("/api/identities/summary")
      .set("Origin", "https://dash.example");
    expect(res.status).toBe(204);
  });
});

describe("unknown routes", () => {
  it("returns a JSON 404", async () => {
    const res = await request(buildApp({ bq: new FakeQueryClient(), now: () => NOW })).get(
      "/nope",
    );
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not found" });
  });
});
