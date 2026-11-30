import { describe, expect, it } from "vitest";
import {
  buildAssistedLeadsQuery,
  buildCoVisitationQuery,
  buildCrossSiteSummaryQuery,
  buildIdTypeBreakdownQuery,
  buildIdentitySummaryQuery,
  buildLeadsBySiteQuery,
  buildLeadsSummaryQuery,
  buildPixelHealthQuery,
  buildRealtimeFeedQuery,
  buildRealtimePulseQuery,
  buildSharedUsersQuery,
  buildSilentDomainsQuery,
  buildSiteBreakdownQuery,
  resolveConversionEvent,
  resolveLimit,
  resolveMinEvents,
  resolveRecentDays,
  resolveWindow,
  scalar,
  viewRef,
  WindowError,
} from "../src/queries.js";

const NOW = new Date("2026-07-16T00:00:00.000Z");

describe("resolveWindow", () => {
  it("defaults until to now and since to now - defaultWindowDays", () => {
    const w = resolveWindow(undefined, undefined, {
      now: NOW,
      defaultWindowDays: 7,
      maxWindowDays: 92,
    });
    expect(w.until.toISOString()).toBe("2026-07-16T00:00:00.000Z");
    expect(w.since.toISOString()).toBe("2026-07-09T00:00:00.000Z");
  });

  it("parses explicit ISO-8601 since/until", () => {
    const w = resolveWindow("2026-07-10T00:00:00Z", "2026-07-15T00:00:00Z", {
      now: NOW,
      defaultWindowDays: 7,
      maxWindowDays: 92,
    });
    expect(w.since.toISOString()).toBe("2026-07-10T00:00:00.000Z");
    expect(w.until.toISOString()).toBe("2026-07-15T00:00:00.000Z");
  });

  it("rejects a malformed timestamp", () => {
    expect(() =>
      resolveWindow("not-a-date", undefined, {
        now: NOW,
        defaultWindowDays: 7,
        maxWindowDays: 92,
      }),
    ).toThrow(WindowError);
  });

  it("rejects a non-string since (e.g. a repeated query param array)", () => {
    expect(() =>
      resolveWindow(["a", "b"], undefined, {
        now: NOW,
        defaultWindowDays: 7,
        maxWindowDays: 92,
      }),
    ).toThrow(/single ISO-8601/);
  });

  it("rejects since >= until", () => {
    expect(() =>
      resolveWindow("2026-07-15T00:00:00Z", "2026-07-10T00:00:00Z", {
        now: NOW,
        defaultWindowDays: 7,
        maxWindowDays: 92,
      }),
    ).toThrow(/strictly before/);
  });

  it("rejects a span wider than maxWindowDays", () => {
    expect(() =>
      resolveWindow("2000-01-01T00:00:00Z", "2026-07-16T00:00:00Z", {
        now: NOW,
        defaultWindowDays: 7,
        maxWindowDays: 92,
      }),
    ).toThrow(/exceeds the maximum/);
  });
});

describe("viewRef", () => {
  it("qualifies with the project when present", () => {
    expect(viewRef("proj", "fgp_raw", "identity_map")).toBe(
      "`proj.fgp_raw.identity_map`",
    );
  });

  it("omits the project when empty (job default project)", () => {
    expect(viewRef("", "fgp_raw", "identity_map")).toBe(
      "`fgp_raw.identity_map`",
    );
  });
});

describe("buildIdentitySummaryQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the identity_map VIEW, never the base table", () => {
    const { sql } = buildIdentitySummaryQuery("proj", "fgp_raw", window);
    expect(sql).toContain("`proj.fgp_raw.identity_map`");
    expect(sql).not.toContain("raw_pixel_events");
  });

  it("is always partition-filtered and fully parameterized (no interpolation)", () => {
    const { sql, params, types } = buildIdentitySummaryQuery(
      "proj",
      "fgp_raw",
      window,
    );
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    // No user value is ever interpolated into the SQL text.
    expect(sql).not.toContain("2026-07-10");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
    });
    expect(types).toEqual({ since: "TIMESTAMP", until: "TIMESTAMP" });
  });
});

describe("buildIdTypeBreakdownQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the identity_map VIEW, never the base table", () => {
    const { sql } = buildIdTypeBreakdownQuery("proj", "fgp_raw", window, 50);
    expect(sql).toContain("`proj.fgp_raw.identity_map`");
    expect(sql).not.toContain("raw_pixel_events");
  });

  it("unnests both edge sides and counts distinct id_value per type (no hash projected)", () => {
    const { sql, params, types } = buildIdTypeBreakdownQuery(
      "proj",
      "fgp_raw",
      window,
      50,
    );
    // Both sides of the co-occurrence edge are unnested into one (type, value) set.
    expect(sql).toContain("SELECT id_type_a AS id_type, id_value_a AS id_value");
    expect(sql).toContain("SELECT id_type_b AS id_type, id_value_b AS id_value");
    expect(sql).toContain("UNION ALL");
    // Counts distinct id_value per type — the hash is aggregated away.
    expect(sql).toContain("COUNT(DISTINCT id.id_value) AS resolved_ids");
    expect(sql).toContain("GROUP BY id.id_type");
    // Never projects id_value out of the warehouse.
    expect(sql).not.toContain("id_value AS");
    // Always partition-filtered; bound LIMIT; no interpolated user literal.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).toContain("LIMIT @limit");
    expect(sql).not.toContain("2026-07-10");
    expect(sql).not.toContain("50");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      limit: 50,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
  });
});

describe("buildCrossSiteSummaryQuery", () => {
  const window = {
    since: new Date("2026-07-10T12:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the rollup TABLE (config name), never the view or base table", () => {
    const { sql } = buildCrossSiteSummaryQuery(
      "proj",
      "fgp_raw",
      "rollup_cross_site_daily",
      window,
    );
    expect(sql).toContain("`proj.fgp_raw.rollup_cross_site_daily`");
    expect(sql).not.toContain("cross_site_value");
    expect(sql).not.toContain("raw_pixel_events");
  });

  it("filters on the day partition column with bound DATE params (no interpolation)", () => {
    const { sql, params, types } = buildCrossSiteSummaryQuery(
      "proj",
      "fgp_raw",
      "rollup_cross_site_daily",
      window,
    );
    expect(sql).toContain("WHERE day >= @since AND day < @until");
    expect(sql).not.toContain("2026-07-10");
    // Timestamps truncate to their UTC calendar day for the DATE-keyed rollup.
    expect(params).toEqual({ since: "2026-07-10", until: "2026-07-15" });
    expect(types).toEqual({ since: "DATE", until: "DATE" });
  });

  it("honours a custom rollup table name from config", () => {
    const { sql } = buildCrossSiteSummaryQuery(
      "proj",
      "fgp_raw",
      "custom_rollup",
      window,
    );
    expect(sql).toContain("`proj.fgp_raw.custom_rollup`");
  });
});

describe("resolveLimit", () => {
  it("falls back to the (max-clamped) default when omitted", () => {
    expect(resolveLimit(undefined, { default: 100, max: 500 })).toBe(100);
    expect(resolveLimit(undefined, { default: 900, max: 500 })).toBe(500);
  });

  it("parses a valid positive integer", () => {
    expect(resolveLimit("42", { default: 100, max: 500 })).toBe(42);
  });

  it("clamps a request above the operator max (never widens the ceiling)", () => {
    expect(resolveLimit("9000", { default: 100, max: 500 })).toBe(500);
  });

  it("rejects a non-integer, non-positive, or non-string value (fail-closed)", () => {
    const opts = { default: 100, max: 500 };
    expect(() => resolveLimit("0", opts)).toThrow(WindowError);
    expect(() => resolveLimit("-5", opts)).toThrow(WindowError);
    expect(() => resolveLimit("1.5", opts)).toThrow(WindowError);
    expect(() => resolveLimit("abc", opts)).toThrow(WindowError);
    expect(() => resolveLimit(["1", "2"], opts)).toThrow(WindowError);
    expect(() => resolveLimit("", opts)).toThrow(WindowError);
  });
});

describe("resolveConversionEvent", () => {
  it("returns a trimmed non-empty event name", () => {
    expect(resolveConversionEvent("  purchase  ")).toBe("purchase");
  });

  it("rejects a missing, blank, or non-string value", () => {
    expect(() => resolveConversionEvent(undefined)).toThrow(WindowError);
    expect(() => resolveConversionEvent("")).toThrow(WindowError);
    expect(() => resolveConversionEvent("   ")).toThrow(WindowError);
    expect(() => resolveConversionEvent(["a", "b"])).toThrow(WindowError);
  });
});

describe("buildCoVisitationQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the cross_site_value VIEW, never the base table", () => {
    const { sql } = buildCoVisitationQuery("proj", "fgp_raw", window, 50);
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
  });

  it("emits each unordered pair once and is fully parameterized", () => {
    const { sql, params, types } = buildCoVisitationQuery(
      "proj",
      "fgp_raw",
      window,
      50,
    );
    // De-dupes / drops self-pairs.
    expect(sql).toContain("a.pixel_id < b.pixel_id");
    // Always partition-filtered; no person hash in the projection.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).not.toContain("master_person_id AS");
    // Bound LIMIT, no interpolated user literal.
    expect(sql).toContain("LIMIT @limit");
    expect(sql).not.toContain("2026-07-10");
    expect(sql).not.toContain("50");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      limit: 50,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
  });
});

describe("buildSharedUsersQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the cross_site_value VIEW and returns a count distribution (no hash)", () => {
    const { sql, params, types } = buildSharedUsersQuery(
      "proj",
      "fgp_raw",
      window,
      25,
    );
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    // Cross-site persons only, bucketed by site-count — a distribution.
    expect(sql).toContain("WHERE site_count > 1");
    expect(sql).toContain("COUNT(*) AS persons");
    // Always partition-filtered; bound LIMIT; no interpolated user value.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).toContain("LIMIT @limit");
    expect(sql).not.toContain("2026-07-10");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      limit: 25,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
  });
});

describe("buildSiteBreakdownQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the cross_site_value VIEW, never the base table or rollup", () => {
    const { sql } = buildSiteBreakdownQuery("proj", "fgp_raw", window, 50);
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).not.toContain("rollup_cross_site_daily");
  });

  it("returns per-domain counts (no person hash) and is fully parameterized", () => {
    const { sql, params, types } = buildSiteBreakdownQuery(
      "proj",
      "fgp_raw",
      window,
      50,
    );
    // Per-domain visitor + event counts, keyed on the pixel_id label only.
    expect(sql).toContain("pixel_id AS site");
    expect(sql).toContain("COUNT(DISTINCT master_person_id) AS visitors");
    expect(sql).toContain("COUNT(DISTINCT event_id) AS events");
    // Never projects the person hash out of the warehouse.
    expect(sql).not.toContain("master_person_id AS");
    // Always partition-filtered; bound LIMIT; no interpolated user literal.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).toContain("LIMIT @limit");
    expect(sql).not.toContain("2026-07-10");
    expect(sql).not.toContain("50");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      limit: 50,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
  });
});

describe("buildAssistedLeadsQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the cross_site_value VIEW on both legs, never the base table", () => {
    const { sql } = buildAssistedLeadsQuery(
      "proj",
      "fgp_raw",
      window,
      "purchase",
      75,
    );
    expect(sql).not.toContain("raw_pixel_events");
    // The view is scanned on both the conv and touches legs.
    const refs = sql.split("`proj.fgp_raw.cross_site_value`").length - 1;
    expect(refs).toBe(2);
  });

  it("orders the assist strictly before the conversion, on a different site", () => {
    const { sql } = buildAssistedLeadsQuery(
      "proj",
      "fgp_raw",
      window,
      "purchase",
      75,
    );
    expect(sql).toContain("t.ts < c.ts");
    expect(sql).toContain("t.pixel_id != c.converting_site");
  });

  it("binds the conversion event + window + limit as params (no interpolation)", () => {
    const { sql, params, types } = buildAssistedLeadsQuery(
      "proj",
      "fgp_raw",
      window,
      "purchase",
      75,
    );
    // Both legs partition-filtered; event is a bound param, not a literal.
    expect(sql).toContain("event_name = @conversion_event");
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).toContain("LIMIT @limit");
    expect(sql).not.toContain("purchase");
    expect(sql).not.toContain("2026-07-10");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      conversion_event: "purchase",
      limit: 75,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      conversion_event: "STRING",
      limit: "INT64",
    });
  });
});

describe("resolveRecentDays / resolveMinEvents", () => {
  it("fall back to the config default when omitted", () => {
    expect(resolveRecentDays(undefined, { default: 1 })).toBe(1);
    expect(resolveMinEvents(undefined, { default: 5 })).toBe(5);
  });

  it("parse a valid positive integer override", () => {
    expect(resolveRecentDays("3", { default: 1 })).toBe(3);
    expect(resolveMinEvents("50", { default: 1 })).toBe(50);
  });

  it("fail closed on a non-integer, non-positive, or non-string value", () => {
    expect(() => resolveRecentDays("0", { default: 1 })).toThrow(WindowError);
    expect(() => resolveRecentDays("-2", { default: 1 })).toThrow(WindowError);
    expect(() => resolveRecentDays("1.5", { default: 1 })).toThrow(WindowError);
    expect(() => resolveRecentDays("abc", { default: 1 })).toThrow(/recentDays/);
    expect(() => resolveMinEvents(["1", "2"], { default: 1 })).toThrow(WindowError);
    expect(() => resolveMinEvents("", { default: 1 })).toThrow(/minEvents/);
  });
});

describe("buildLeadsSummaryQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the cross_site_value VIEW, never the base table", () => {
    const { sql } = buildLeadsSummaryQuery("proj", "fgp_raw", window, "signup");
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
  });

  it("counts daily leads for a bound @event, aggregating the person hash away", () => {
    const { sql, params, types } = buildLeadsSummaryQuery(
      "proj",
      "fgp_raw",
      window,
      "signup",
    );
    expect(sql).toContain("TIMESTAMP_TRUNC(received_at, DAY) AS day");
    expect(sql).toContain("COUNT(DISTINCT event_id) AS leads");
    expect(sql).toContain("COUNT(DISTINCT master_person_id) AS lead_persons");
    // event is a bound param, never interpolated; hash never projected raw.
    expect(sql).toContain("event_name = @event");
    expect(sql).not.toContain("signup");
    expect(sql).not.toContain("master_person_id AS");
    // Always partition-filtered; no interpolated user literal.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).not.toContain("2026-07-10");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      event: "signup",
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      event: "STRING",
    });
  });
});

describe("buildLeadsBySiteQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("groups leads per pixel_id with a bound event + LIMIT (no interpolation)", () => {
    const { sql, params, types } = buildLeadsBySiteQuery(
      "proj",
      "fgp_raw",
      window,
      "signup",
      25,
    );
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).toContain("pixel_id AS site");
    expect(sql).toContain("COUNT(DISTINCT event_id) AS leads");
    expect(sql).toContain("event_name = @event");
    expect(sql).toContain("ORDER BY leads DESC");
    expect(sql).toContain("LIMIT @limit");
    expect(sql).not.toContain("master_person_id AS");
    expect(sql).not.toContain("signup");
    expect(sql).not.toContain("25");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      event: "signup",
      limit: 25,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      event: "STRING",
      limit: "INT64",
    });
  });
});

describe("buildPixelHealthQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the raw_pixel_events base TABLE (the one non-view read surface)", () => {
    const { sql } = buildPixelHealthQuery("proj", "fgp_raw", window, 50);
    expect(sql).toContain("`proj.fgp_raw.raw_pixel_events`");
    expect(sql).not.toContain("cross_site_value");
    expect(sql).not.toContain("identity_map");
  });

  it("projects aggregate-only delivery signal, never an identity/PII column", () => {
    const { sql, params, types } = buildPixelHealthQuery(
      "proj",
      "fgp_raw",
      window,
      50,
    );
    expect(sql).toContain("COUNT(*) AS events");
    expect(sql).toContain(
      "COUNT(DISTINCT TIMESTAMP_TRUNC(received_at, DAY)) AS active_days",
    );
    expect(sql).toContain("MIN(received_at) AS first_seen");
    expect(sql).toContain("MAX(received_at) AS last_seen");
    expect(sql).toContain("GROUP BY pixel_id");
    // No identity/PII column is ever projected off the base table.
    expect(sql).not.toContain("master_person_id");
    expect(sql).not.toContain("email_sha256");
    expect(sql).not.toContain("phone_sha256");
    expect(sql).not.toContain("device_fp");
    expect(sql).not.toContain("raw_payload");
    // Always partition-filtered; non-null label guard; bound LIMIT.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).toContain("pixel_id IS NOT NULL");
    expect(sql).toContain("LIMIT @limit");
    expect(sql).not.toContain("2026-07-10");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      limit: 50,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
  });
});

describe("buildSilentDomainsQuery", () => {
  const window = {
    since: new Date("2026-07-10T00:00:00.000Z"),
    until: new Date("2026-07-15T00:00:00.000Z"),
  };

  it("reads the raw_pixel_events base TABLE on both legs, aggregate-only", () => {
    const { sql } = buildSilentDomainsQuery("proj", "fgp_raw", window, 1, 1, 50);
    expect(sql).not.toContain("cross_site_value");
    expect(sql).not.toContain("master_person_id");
    const refs = sql.split("`proj.fgp_raw.raw_pixel_events`").length - 1;
    expect(refs).toBe(2);
  });

  it("splits the window into baseline/recent and anti-joins the recent set", () => {
    const { sql, params, types } = buildSilentDomainsQuery(
      "proj",
      "fgp_raw",
      window,
      2,
      10,
      50,
    );
    // Baseline sub-window [since, recent_since); recent [recent_since, until).
    expect(sql).toContain("received_at >= @since AND received_at < @recent_since");
    expect(sql).toContain("received_at >= @recent_since AND received_at < @until");
    // Min-baseline floor + the "absent from recent" anti-join.
    expect(sql).toContain("HAVING COUNT(*) >= @min_events");
    expect(sql).toContain("LEFT JOIN recent r ON b.pixel_id = r.pixel_id");
    expect(sql).toContain("WHERE r.pixel_id IS NULL");
    expect(sql).toContain("LIMIT @limit");
    // recent_since = until − recentDays (2 days) → 2026-07-13.
    expect(sql).not.toContain("2026-07-13");
    expect(params).toEqual({
      since: "2026-07-10T00:00:00.000Z",
      recent_since: "2026-07-13T00:00:00.000Z",
      until: "2026-07-15T00:00:00.000Z",
      min_events: 10,
      limit: 50,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      recent_since: "TIMESTAMP",
      until: "TIMESTAMP",
      min_events: "INT64",
      limit: "INT64",
    });
  });
});

describe("buildRealtimePulseQuery", () => {
  const window = {
    since: new Date("2026-07-15T23:55:00.000Z"),
    until: new Date("2026-07-16T00:00:00.000Z"),
  };

  it("reads the cross_site_value VIEW live, never the base table or rollup", () => {
    const { sql } = buildRealtimePulseQuery("proj", "fgp_raw", window);
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
    expect(sql).not.toContain("rollup_cross_site_daily");
  });

  it("aggregates the four counters and never projects the person hash", () => {
    const { sql, params, types } = buildRealtimePulseQuery(
      "proj",
      "fgp_raw",
      window,
    );
    expect(sql).toContain("COUNT(DISTINCT event_id) AS events");
    expect(sql).toContain("COUNT(DISTINCT pixel_id) AS active_sites");
    expect(sql).toContain("COUNT(DISTINCT master_person_id) AS persons");
    // Cross-site persons = per-person COUNT(DISTINCT pixel_id) > 1, counted.
    expect(sql).toContain("HAVING COUNT(DISTINCT pixel_id) > 1");
    expect(sql).toContain(") AS cross_site_persons");
    // The person hash is only counted/grouped, never projected out.
    expect(sql).not.toContain("master_person_id AS");
    // Always partition-filtered (both scans); no interpolated user literal.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).not.toContain("2026-07-15");
    expect(params).toEqual({
      since: "2026-07-15T23:55:00.000Z",
      until: "2026-07-16T00:00:00.000Z",
    });
    expect(types).toEqual({ since: "TIMESTAMP", until: "TIMESTAMP" });
  });
});

describe("buildRealtimeFeedQuery", () => {
  const window = {
    since: new Date("2026-07-15T23:55:00.000Z"),
    until: new Date("2026-07-16T00:00:00.000Z"),
  };

  it("reads the cross_site_value VIEW, never the base table", () => {
    const { sql } = buildRealtimeFeedQuery("proj", "fgp_raw", window, 50);
    expect(sql).toContain("`proj.fgp_raw.cross_site_value`");
    expect(sql).not.toContain("raw_pixel_events");
  });

  it("minute-buckets counts by pixel+event, newest first, with NO identity column", () => {
    const { sql, params, types } = buildRealtimeFeedQuery(
      "proj",
      "fgp_raw",
      window,
      50,
    );
    expect(sql).toContain("TIMESTAMP_TRUNC(received_at, MINUTE) AS bucket");
    expect(sql).toContain("COUNT(*) AS events");
    expect(sql).toContain("GROUP BY bucket, pixel_id, event_name");
    expect(sql).toContain("ORDER BY bucket DESC, events DESC");
    // The aggregate ticker never touches an identity/PII column at all.
    expect(sql).not.toContain("master_person_id");
    expect(sql).not.toContain("email_sha256");
    expect(sql).not.toContain("device_fp");
    // Always partition-filtered; bound LIMIT; no interpolated user literal.
    expect(sql).toContain("received_at >= @since AND received_at < @until");
    expect(sql).toContain("LIMIT @limit");
    expect(sql).not.toContain("2026-07-15");
    expect(sql).not.toContain("50");
    expect(params).toEqual({
      since: "2026-07-15T23:55:00.000Z",
      until: "2026-07-16T00:00:00.000Z",
      limit: 50,
    });
    expect(types).toEqual({
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      limit: "INT64",
    });
  });
});

describe("scalar", () => {
  it("unwraps a { value } BigQuery scalar wrapper", () => {
    expect(scalar({ value: "2026-07-15" })).toBe("2026-07-15");
    expect(scalar({ value: 42 })).toBe(42);
  });

  it("passes a plain value through unchanged", () => {
    expect(scalar(5)).toBe(5);
    expect(scalar(null)).toBe(null);
    expect(scalar("x")).toBe("x");
  });
});
