/**
 * Core query layer for the Dashboard API.
 *
 * The single safe-read builder used by every route. Its invariants are the
 * whole point of the module:
 *   1. Only operator CONFIG (project/dataset/table/view names) is ever
 *      interpolated into SQL — inside backticks and never request data.
 *   2. Every USER value rides as a BOUND NAMED PARAMETER (`@name`), never
 *      string-interpolated.
 *   3. The read window is ALWAYS bounded (`resolveWindow`), so no query can be
 *      built without a partition filter — satisfying `require_partition_filter`
 *      on `raw_pixel_events` (propagated through the views) and on the rollup
 *      tables (`day`).
 *
 * Extracted from `routes/dashboard.ts` (FGP-22) so the identity-summary and the
 * new rollup-backed cross-site endpoint share one audited builder.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** A bounded, half-open `[since, until)` read window. */
export interface ReadWindow {
  since: Date;
  until: Date;
}

/** Thrown when a request's window is missing/invalid/too wide. Carries a 4xx
 *  message; the route turns it into a 400 (never an unhandled 500). */
export class WindowError extends Error {}

/**
 * Resolve the bounded read window from the raw query params. This is THE
 * enforcement point for `require_partition_filter`: the returned window is
 * ALWAYS bounded, so no query can ever be built without a `received_at` / `day`
 * filter.
 *
 * - `until` defaults to now; `since` defaults to `until - defaultWindowDays`.
 * - Both must be valid ISO-8601 timestamps and `since < until`.
 * - A span wider than `maxWindowDays` is REJECTED (would be an unbounded /
 *   expensive scan), before any BigQuery job is created.
 */
export function resolveWindow(
  sinceRaw: unknown,
  untilRaw: unknown,
  opts: { now: Date; defaultWindowDays: number; maxWindowDays: number },
): ReadWindow {
  const parse = (raw: unknown, label: string): Date => {
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new WindowError(`${label} must be a single ISO-8601 timestamp`);
    }
    const d = new Date(raw.trim());
    if (Number.isNaN(d.getTime())) {
      throw new WindowError(`${label} is not a valid ISO-8601 timestamp`);
    }
    return d;
  };

  const until = untilRaw === undefined ? opts.now : parse(untilRaw, "until");
  const since =
    sinceRaw === undefined
      ? new Date(until.getTime() - opts.defaultWindowDays * DAY_MS)
      : parse(sinceRaw, "since");

  if (since.getTime() >= until.getTime()) {
    throw new WindowError("since must be strictly before until");
  }
  const spanDays = (until.getTime() - since.getTime()) / DAY_MS;
  if (spanDays > opts.maxWindowDays) {
    throw new WindowError(
      `requested window (${spanDays.toFixed(1)}d) exceeds the maximum of ${opts.maxWindowDays}d`,
    );
  }
  return { since, until };
}

/** Backtick-quoted, fully-qualified relation reference (view OR table).
 *  `dataset`/`relation` are operator config / constants — never request data —
 *  so interpolation here carries no injection risk (all USER values ride as
 *  bound params). */
export function viewRef(
  projectId: string,
  dataset: string,
  relation: string,
): string {
  const parts = projectId ? [projectId, dataset, relation] : [dataset, relation];
  return "`" + parts.join(".") + "`";
}

export interface SummaryQuery {
  sql: string;
  params: Record<string, unknown>;
  types: Record<string, string>;
}

/**
 * Build the identity-summary query. Reads the `identity_map` VIEW (not the base
 * table) so it inherits the consent gate (`tracking_allowed`) and bot exclusion
 * (`bot_flag`) for free and cannot drift from them. The `received_at` window is
 * ALWAYS present (satisfying `require_partition_filter`) and every user value is
 * a NAMED PARAMETER — never string-interpolated.
 */
export function buildIdentitySummaryQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, "identity_map");
  const sql = [
    "SELECT",
    "  TIMESTAMP_TRUNC(received_at, DAY) AS day,",
    "  COUNT(DISTINCT resolved_id) AS resolved_identities,",
    "  COUNT(*) AS identity_edges",
    `FROM ${ref}`,
    "WHERE received_at >= @since AND received_at < @until",
    "GROUP BY day",
    "ORDER BY day",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP" },
  };
}

/**
 * Build the identifier-type-breakdown query — the resolved population as a
 * COUNT DISTRIBUTION by identifier type (email_sha256 / phone_sha256 /
 * ti_global / ti_uid / device_fp), over the `identity_map` VIEW (never the base
 * table), so it inherits the consent + bot + `device_fp` re-link gates baked in
 * upstream and cannot drift from them.
 *
 * The view emits identity-graph EDGES: each row carries the two identifiers seen
 * together on one event as (`id_type_a`, `id_value_a`) and (`id_type_b`,
 * `id_value_b`). We UNNEST those two sides back into one row per (type, value)
 * and COUNT(DISTINCT id_value) per type. The `id_value` is AGGREGATED AWAY and
 * NEVER leaves the warehouse — this returns COUNTS + the id-type label only, the
 * same privacy contract as the cross-site distribution endpoints (see
 * `warehouse/README.md`). Always partition-filtered; every user value
 * (`@since`, `@until`, `@limit`) rides as a bound named param.
 *
 * UPSTREAM COUPLING: reads `identity_map`'s edge columns (`id_type_a`,
 * `id_value_a`, `id_type_b`, `id_value_b`) by name; a rename upstream silently
 * breaks this builder (see `warehouse/ddl/identity_map.sql`).
 *
 * Grain caveat: a per-window COUNT(DISTINCT) is NON-ADDITIVE across windows —
 * label it a display grain, never sum it across periods.
 */
export function buildIdTypeBreakdownQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, "identity_map");
  const sql = [
    "SELECT",
    "  id.id_type AS id_type,",
    "  COUNT(DISTINCT id.id_value) AS resolved_ids",
    // Both edge sides as one (type, value) set via UNION ALL — portable across
    // BigQuery and Snowflake (no UNNEST/STRUCT), window applied to each side.
    "FROM (",
    "  SELECT id_type_a AS id_type, id_value_a AS id_value",
    `  FROM ${ref}`,
    "  WHERE received_at >= @since AND received_at < @until",
    "  UNION ALL",
    "  SELECT id_type_b AS id_type, id_value_b AS id_value",
    `  FROM ${ref}`,
    "  WHERE received_at >= @since AND received_at < @until",
    ") AS id",
    "GROUP BY id.id_type",
    "ORDER BY resolved_ids DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      limit,
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP", limit: "INT64" },
  };
}

/** Format a `Date` as a UTC `YYYY-MM-DD` calendar day for a BigQuery DATE param. */
function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Build the cross-site summary query over the daily rollup TABLE
 * (`rollup_cross_site_daily`, materialized by the FGP-22 scheduled query) rather
 * than re-scanning the `cross_site_value` view. The rollup is keyed on `day
 * DATE` with `require_partition_filter = true`, so the bounded window is applied
 * as a `day` filter — always present, always a bound param.
 *
 * The window's timestamps are truncated to their UTC calendar day; the half-open
 * `[since, until)` semantics carry over to the daily grain (`day < @until` drops
 * a partial trailing day, matching the rollup's display grain).
 *
 * If `enable_rollups` is off in the IaC the table does not exist, so BigQuery
 * rejects the job and the route surfaces a 502 — a fast, explicit degrade, not a
 * hang.
 */
export function buildCrossSiteSummaryQuery(
  projectId: string,
  dataset: string,
  rollupTable: string,
  window: ReadWindow,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, rollupTable);
  const sql = [
    "SELECT",
    "  day,",
    "  distinct_persons,",
    "  cross_site_persons,",
    "  distinct_sites,",
    "  event_count",
    `FROM ${ref}`,
    "WHERE day >= @since AND day < @until",
    "ORDER BY day",
  ].join("\n");
  return {
    sql,
    params: {
      since: toIsoDate(window.since),
      until: toIsoDate(window.until),
    },
    types: { since: "DATE", until: "DATE" },
  };
}

/**
 * Name of the per-event person×site view backing the cross-site attribution
 * engine (E5). All three attribution builders read THIS view — never
 * `raw_pixel_events` — so they inherit the consent / bot / `device_fp` re-link
 * gates baked in upstream and cannot drift from them (see
 * `warehouse/ddl/cross_site_value.sql`). Its output columns
 * (`master_person_id`, `pixel_id`, `event_name`, `event_id`, `received_at`) are
 * read by name; a rename upstream silently breaks these builders.
 */
export const CROSS_SITE_VALUE_VIEW = "cross_site_value";

/**
 * Name of the base landing TABLE for delivery-health reads (E9 Pixel Health /
 * silent-domain). This is the ONE read surface that is NOT a gated view: pixel
 * delivery health ("is this pixel still POSTing events?") must not be conflated
 * with identity resolution ("did it resolve anyone"), so it deliberately reads
 * raw events. Its builders project AGGREGATES ONLY over `pixel_id` +
 * `received_at` (counts / timestamps / the tenant label) and NEVER an
 * identity/PII column, so no ungated data leaves the warehouse. Always
 * partition-filtered on `received_at` (satisfying `require_partition_filter`),
 * and the global `maximumBytesBilled` cap still applies (see
 * `warehouse/README.md`). A code const (not operator-tunable), like the views.
 */
export const RAW_PIXEL_EVENTS_TABLE = "raw_pixel_events";

/**
 * Resolve a fail-closed, positive-integer row limit from a raw query param,
 * clamped to `[1, max]`. Mirrors `parsePositiveInt`'s fail-closed contract but
 * for a per-request cap: an omitted/blank value falls back to `def`; a
 * non-integer, non-positive, or non-single value is REJECTED (a `WindowError`,
 * surfaced as a 400) rather than silently coerced; a value above `max` is
 * clamped down so a caller can never widen the operator's ceiling.
 */
export function resolveLimit(
  raw: unknown,
  opts: { default: number; max: number },
): number {
  if (raw === undefined) return Math.min(opts.default, opts.max);
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new WindowError("limit must be a single positive integer");
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n <= 0) {
    throw new WindowError("limit must be a positive integer");
  }
  return Math.min(n, opts.max);
}

/**
 * Validate the required conversion-event name for the assisted-leads query and
 * return it for binding as the `@conversion_event` param. `event_name` is a free
 * `STRING` with no canonical "lead"/"conversion" value (same reason "value" was
 * deferred in `cross_site_value`), so it is a REQUIRED request param, never
 * hardcoded. A missing/blank/non-string value is REJECTED (a `WindowError`,
 * surfaced as a 400). The value only ever rides as a bound param — never
 * interpolated into SQL.
 */
export function resolveConversionEvent(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new WindowError("event must be a single non-empty conversion event name");
  }
  return raw.trim();
}

/**
 * Fail-closed positive-integer request param over a config default. Shared by
 * `resolveRecentDays` / `resolveMinEvents`, mirroring `resolveLimit`'s contract:
 * an omitted/blank value falls back to `def`; a non-integer, non-positive, or
 * non-single value is REJECTED (a `WindowError`, surfaced as a 400) rather than
 * silently coerced. Unlike `resolveLimit` there is no operator ceiling — these
 * shape a delivery-health sub-window / floor, not a byte-cost cap.
 */
function resolvePositiveIntParam(raw: unknown, def: number, label: string): number {
  if (raw === undefined) return def;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new WindowError(`${label} must be a single positive integer`);
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n <= 0) {
    throw new WindowError(`${label} must be a positive integer`);
  }
  return n;
}

/**
 * Resolve the trailing "recent" sub-window length (days) for the silent-domain
 * detector. Optional; falls back to the operator default. Fail-closed like
 * `resolveLimit`.
 */
export function resolveRecentDays(raw: unknown, opts: { default: number }): number {
  return resolvePositiveIntParam(raw, opts.default, "recentDays");
}

/**
 * Resolve the minimum baseline-events floor for the silent-domain detector — a
 * pixel must have fired at least this many events in the baseline sub-window to
 * be a candidate, so a low-traffic pixel is not flagged as "silent" on noise.
 * Optional; falls back to the operator default. Fail-closed like `resolveLimit`.
 */
export function resolveMinEvents(raw: unknown, opts: { default: number }): number {
  return resolvePositiveIntParam(raw, opts.default, "minEvents");
}

/**
 * Build the co-visitation query — site PAIRS that share resolved persons, over
 * the `cross_site_value` VIEW (never the base table). Self-joins the distinct
 * (person, site) set on a shared `master_person_id` with `a.pixel_id <
 * b.pixel_id` so each unordered pair appears once (no self-pairs, no
 * duplicates). Returns counts + tenant site labels only — never the person hash
 * (see the privacy note in `warehouse/README.md`). The `received_at` window is
 * ALWAYS present (satisfying `require_partition_filter`) and every user value
 * (`@since`, `@until`, `@limit`) rides as a bound named param.
 */
export function buildCoVisitationQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, CROSS_SITE_VALUE_VIEW);
  const sql = [
    "WITH ps AS (",
    "  SELECT DISTINCT master_person_id, pixel_id",
    `  FROM ${ref}`,
    "  WHERE received_at >= @since AND received_at < @until",
    ")",
    "SELECT",
    "  a.pixel_id AS site_a,",
    "  b.pixel_id AS site_b,",
    "  COUNT(DISTINCT a.master_person_id) AS shared_persons",
    "FROM ps a",
    "JOIN ps b",
    "  ON a.master_person_id = b.master_person_id",
    "  AND a.pixel_id < b.pixel_id",
    "GROUP BY site_a, site_b",
    "ORDER BY shared_persons DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      limit,
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP", limit: "INT64" },
  };
}

/**
 * Build the site-breakdown query — per-domain (per `pixel_id`) resolved-visitor
 * and event counts, over the `cross_site_value` VIEW (never the base table). It
 * powers BOTH the Visitors-by-domain chart and the (client-derived) volume-tier
 * table, so E7 adds ONE endpoint, not two. Returns COUNTS + the tenant
 * `pixel_id` label only — deliberately never the person hash
 * (`master_person_id`), the same privacy contract as co-visitation (see
 * `warehouse/README.md`). Always partition-filtered; every user value
 * (`@since`, `@until`, `@limit`) rides as a bound named param.
 *
 * Attribution boundary: counts only ANCHORED/resolved persons (the D1 single-hop
 * limit baked into the view); purely anonymous UUID-only traffic is excluded.
 */
export function buildSiteBreakdownQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, CROSS_SITE_VALUE_VIEW);
  const sql = [
    "SELECT",
    "  pixel_id AS site,",
    "  COUNT(DISTINCT master_person_id) AS visitors,",
    "  COUNT(DISTINCT event_id) AS events",
    `FROM ${ref}`,
    "WHERE received_at >= @since AND received_at < @until",
    "GROUP BY site",
    "ORDER BY visitors DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      limit,
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP", limit: "INT64" },
  };
}

/**
 * Build the shared-users query — cross-site reach as a COUNT DISTRIBUTION (how
 * many persons touched N sites), NOT a person list. Reading over the
 * `cross_site_value` VIEW, it counts distinct sites per person then buckets by
 * that site-count, keeping only cross-site persons (`site_count > 1`). Returns
 * counts only — deliberately never the person hash (that is why this is a
 * distribution, not a list; see `warehouse/README.md`). Always
 * partition-filtered; every user value is a bound named param.
 */
export function buildSharedUsersQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, CROSS_SITE_VALUE_VIEW);
  const sql = [
    "WITH per_person AS (",
    "  SELECT master_person_id, COUNT(DISTINCT pixel_id) AS site_count",
    `  FROM ${ref}`,
    "  WHERE received_at >= @since AND received_at < @until",
    "  GROUP BY master_person_id",
    ")",
    "SELECT site_count, COUNT(*) AS persons",
    "FROM per_person",
    "WHERE site_count > 1",
    "GROUP BY site_count",
    "ORDER BY site_count DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      limit,
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP", limit: "INT64" },
  };
}

/**
 * Build the assisted-leads query — a conversion on one site preceded by the same
 * person's touch on a DIFFERENT site, over the `cross_site_value` VIEW. Both
 * scans carry the partition filter; the assist is ordered STRICTLY before the
 * conversion (`t.ts < c.ts`) and on a different site (`t.pixel_id !=
 * c.converting_site`). The conversion event name is a REQUIRED bound param
 * (`@conversion_event`) — never hardcoded (see `resolveConversionEvent`).
 * Returns counts + tenant site labels only, never the person hash. Every user
 * value is a bound named param.
 */
export function buildAssistedLeadsQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  conversionEvent: string,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, CROSS_SITE_VALUE_VIEW);
  const sql = [
    "WITH conv AS (",
    "  SELECT master_person_id, pixel_id AS converting_site, event_id, received_at AS ts",
    `  FROM ${ref}`,
    "  WHERE event_name = @conversion_event",
    "    AND received_at >= @since AND received_at < @until",
    "),",
    "touches AS (",
    "  SELECT master_person_id, pixel_id, received_at AS ts",
    `  FROM ${ref}`,
    "  WHERE received_at >= @since AND received_at < @until",
    ")",
    "SELECT",
    "  c.converting_site,",
    "  t.pixel_id AS assisting_site,",
    "  COUNT(DISTINCT c.event_id) AS assisted_conversions",
    "FROM conv c",
    "JOIN touches t",
    "  ON t.master_person_id = c.master_person_id",
    "  AND t.ts < c.ts",
    "  AND t.pixel_id != c.converting_site",
    "GROUP BY converting_site, assisting_site",
    "ORDER BY assisted_conversions DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      conversion_event: conversionEvent,
      limit,
    },
    types: {
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      conversion_event: "STRING",
      limit: "INT64",
    },
  };
}

/**
 * Build the leads-summary query — daily lead counts for a REQUIRED conversion
 * event, over the `cross_site_value` VIEW (never the base table), so it inherits
 * the consent / bot / `device_fp` re-link gates baked in upstream. `event_name`
 * is a bound param (`@event`) — never hardcoded, never interpolated (see
 * `resolveConversionEvent`). Returns COUNTS + the day label only; the person
 * hash is aggregated away (`COUNT(DISTINCT master_person_id)`) and never
 * projected. Always partition-filtered; every user value is a bound named param.
 *
 * Attribution boundary: leads over `cross_site_value` count only ANCHORED /
 * resolved conversions (the D1 single-hop limit baked into the view); purely
 * anonymous (unanchored) conversions are excluded.
 */
export function buildLeadsSummaryQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  conversionEvent: string,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, CROSS_SITE_VALUE_VIEW);
  const sql = [
    "SELECT",
    "  TIMESTAMP_TRUNC(received_at, DAY) AS day,",
    "  COUNT(DISTINCT event_id) AS leads,",
    "  COUNT(DISTINCT master_person_id) AS lead_persons",
    `FROM ${ref}`,
    "WHERE event_name = @event",
    "  AND received_at >= @since AND received_at < @until",
    "GROUP BY day",
    "ORDER BY day",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      event: conversionEvent,
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP", event: "STRING" },
  };
}

/**
 * Build the leads-by-site query — per-domain (per `pixel_id`) lead counts for a
 * REQUIRED conversion event, over the `cross_site_value` VIEW. Same gates,
 * bound-param, and person-hash-aggregated-away contract as
 * `buildLeadsSummaryQuery`; grouped by the tenant `pixel_id` label,
 * `ORDER BY leads DESC LIMIT @limit`. Every user value is a bound named param.
 */
export function buildLeadsBySiteQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  conversionEvent: string,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, CROSS_SITE_VALUE_VIEW);
  const sql = [
    "SELECT",
    "  pixel_id AS site,",
    "  COUNT(DISTINCT event_id) AS leads,",
    "  COUNT(DISTINCT master_person_id) AS lead_persons",
    `FROM ${ref}`,
    "WHERE event_name = @event",
    "  AND received_at >= @since AND received_at < @until",
    "GROUP BY site",
    "ORDER BY leads DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      event: conversionEvent,
      limit,
    },
    types: {
      since: "TIMESTAMP",
      until: "TIMESTAMP",
      event: "STRING",
      limit: "INT64",
    },
  };
}

/**
 * Build the pixel-health query — per-`pixel_id` delivery signal over the base
 * `raw_pixel_events` TABLE (the one non-view read surface; see
 * `RAW_PIXEL_EVENTS_TABLE`). AGGREGATE-ONLY: `events` / `active_days` /
 * `first_seen` / `last_seen` grouped by the tenant `pixel_id` label — NEVER an
 * identity/PII column, so no ungated data leaves the warehouse. Counts raw
 * events on purpose (a denied/bot hit still means "the pixel is firing"), so it
 * deliberately does NOT inherit the consent/bot gates — it stays privacy-safe
 * because it is counts + timestamps + the label only. Always partition-filtered
 * on `received_at`; `pixel_id IS NOT NULL` drops unlabelled rows; every user
 * value is a bound named param.
 */
export function buildPixelHealthQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, RAW_PIXEL_EVENTS_TABLE);
  const sql = [
    "SELECT",
    "  pixel_id,",
    "  COUNT(*) AS events,",
    "  COUNT(DISTINCT TIMESTAMP_TRUNC(received_at, DAY)) AS active_days,",
    "  MIN(received_at) AS first_seen,",
    "  MAX(received_at) AS last_seen",
    `FROM ${ref}`,
    "WHERE received_at >= @since AND received_at < @until",
    "  AND pixel_id IS NOT NULL",
    "GROUP BY pixel_id",
    "ORDER BY events DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      limit,
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP", limit: "INT64" },
  };
}

/**
 * Build the silent-domains query — pixels that were active in a BASELINE
 * sub-window but have gone silent in the trailing RECENT sub-window, over the
 * base `raw_pixel_events` TABLE (aggregate-only, same contract as
 * `buildPixelHealthQuery`). The bounded window is split at
 * `recent_since = until − recentDays` into baseline `[since, recent_since)` and
 * recent `[recent_since, until)`; a pixel present in baseline (with
 * `baseline_events >= @min_events`, the low-traffic floor) but ABSENT from
 * recent (`LEFT JOIN … WHERE recent.pixel_id IS NULL`) is flagged, carrying its
 * `last_seen`. Both scans carry a `received_at` partition filter; every user
 * value (`@since`, `@recent_since`, `@until`, `@min_events`, `@limit`) is a
 * bound named param. Operational signal, not authoritative — a very-low-traffic
 * pixel can look silent on a short recent window (mitigated by `@min_events`).
 */
export function buildSilentDomainsQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  recentDays: number,
  minEvents: number,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, RAW_PIXEL_EVENTS_TABLE);
  const recentSince = new Date(window.until.getTime() - recentDays * DAY_MS);
  const sql = [
    "WITH baseline AS (",
    "  SELECT pixel_id, COUNT(*) AS baseline_events, MAX(received_at) AS last_seen",
    `  FROM ${ref}`,
    "  WHERE received_at >= @since AND received_at < @recent_since",
    "    AND pixel_id IS NOT NULL",
    "  GROUP BY pixel_id",
    "  HAVING COUNT(*) >= @min_events",
    "),",
    "recent AS (",
    "  SELECT DISTINCT pixel_id",
    `  FROM ${ref}`,
    "  WHERE received_at >= @recent_since AND received_at < @until",
    "    AND pixel_id IS NOT NULL",
    ")",
    "SELECT",
    "  b.pixel_id AS pixel_id,",
    "  b.baseline_events AS baseline_events,",
    "  b.last_seen AS last_seen",
    "FROM baseline b",
    "LEFT JOIN recent r ON b.pixel_id = r.pixel_id",
    "WHERE r.pixel_id IS NULL",
    "ORDER BY baseline_events DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      recent_since: recentSince.toISOString(),
      until: window.until.toISOString(),
      min_events: minEvents,
      limit,
    },
    types: {
      since: "TIMESTAMP",
      recent_since: "TIMESTAMP",
      until: "TIMESTAMP",
      min_events: "INT64",
      limit: "INT64",
    },
  };
}

/**
 * Build the realtime-pulse query — the "now" COUNTERS over a SHORT trailing
 * window, read from the `cross_site_value` VIEW live (never the day-grained
 * rollup, which drops the current partial day — see `warehouse/README.md`).
 * Returns ONE row of four aggregates: `events` (`COUNT(DISTINCT event_id)`),
 * `active_sites` (`COUNT(DISTINCT pixel_id)`), `persons` (`COUNT(DISTINCT
 * master_person_id)` — aggregated to a *count*, the hash never leaves), and
 * `cross_site_persons` (a per-person `COUNT(DISTINCT pixel_id) > 1` sub-select,
 * counted). This closes the "total distinct persons right now" gap that the
 * site-breakdown / shared-users distributions cannot answer without
 * double-counting.
 *
 * Aggregate-only: the person hash is only ever COUNTed / grouped on inside the
 * warehouse and is NEVER projected out (no `master_person_id AS ...`), the same
 * privacy contract as the E5 distribution endpoints. Always partition-filtered
 * on `received_at`; every user value rides as a bound named param. Meant for a
 * MINUTES-scale window, so the partition scan (and the byte cost of polling it)
 * stays tiny.
 */
export function buildRealtimePulseQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, CROSS_SITE_VALUE_VIEW);
  const sql = [
    "SELECT",
    "  COUNT(DISTINCT event_id) AS events,",
    "  COUNT(DISTINCT pixel_id) AS active_sites,",
    "  COUNT(DISTINCT master_person_id) AS persons,",
    "  (",
    "    SELECT COUNT(*) FROM (",
    "      SELECT master_person_id",
    `      FROM ${ref}`,
    "      WHERE received_at >= @since AND received_at < @until",
    "      GROUP BY master_person_id",
    "      HAVING COUNT(DISTINCT pixel_id) > 1",
    "    )",
    "  ) AS cross_site_persons",
    `FROM ${ref}`,
    "WHERE received_at >= @since AND received_at < @until",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP" },
  };
}

/**
 * Build the realtime-feed query — the aggregate activity TICKER over a short
 * trailing window, read from the `cross_site_value` VIEW live. Minute-bucketed
 * rows `(bucket = TIMESTAMP_TRUNC(received_at, MINUTE), pixel_id, event_name,
 * events = COUNT(*))`, newest first. This is an AGGREGATE ticker — counts +
 * tenant labels + a timestamp only — deliberately NOT a per-person event stream:
 * `master_person_id` / any identity column is never selected here at all, so no
 * identity/PII can leak through the "feed". Always partition-filtered on
 * `received_at`; every user value (`@since`, `@until`, `@limit`) rides as a bound
 * named param.
 */
export function buildRealtimeFeedQuery(
  projectId: string,
  dataset: string,
  window: ReadWindow,
  limit: number,
): SummaryQuery {
  const ref = viewRef(projectId, dataset, CROSS_SITE_VALUE_VIEW);
  const sql = [
    "SELECT",
    "  TIMESTAMP_TRUNC(received_at, MINUTE) AS bucket,",
    "  pixel_id,",
    "  event_name,",
    "  COUNT(*) AS events",
    `FROM ${ref}`,
    "WHERE received_at >= @since AND received_at < @until",
    "GROUP BY bucket, pixel_id, event_name",
    "ORDER BY bucket DESC, events DESC",
    "LIMIT @limit",
  ].join("\n");
  return {
    sql,
    params: {
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      limit,
    },
    types: { since: "TIMESTAMP", until: "TIMESTAMP", limit: "INT64" },
  };
}

/** Coerce a BigQuery scalar (a number, or a `{ value }` wrapper for
 *  TIMESTAMP/DATE/large ints) to a plain JS value. */
export function scalar(v: unknown): unknown {
  if (v && typeof v === "object" && "value" in v) {
    return (v as { value: unknown }).value;
  }
  return v;
}
