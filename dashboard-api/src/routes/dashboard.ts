import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { QueryClient, Row } from "../bigquery.js";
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
  WindowError,
  type ReadWindow,
} from "../queries.js";

export interface DashboardRouterOptions {
  /** Injected read-only query client — tests pass a fake so no GCP is touched. */
  bq: QueryClient;
  /** GCP project owning the dataset. Empty ⇒ the job's default project. */
  projectId: string;
  /** Dataset the views/rollups live in (operator config, never user input). */
  dataset: string;
  /** Rollup table backing `/api/cross-site/summary` (operator config). */
  rollupCrossSiteTable: string;
  /** Window (days) injected when a request omits `since`. */
  defaultWindowDays: number;
  /** Max permitted window (days); larger spans are rejected before BigQuery. */
  maxWindowDays: number;
  /** Hard `LIMIT` ceiling (rows) for the cross-site attribution endpoints; also
   *  the default when a request omits `limit` (operator config, bound as a param). */
  maxResultRows: number;
  /** Default trailing "recent" sub-window (days) for the silent-domain detector
   *  when a request omits `recentDays` (operator config, bound as a param). */
  silentRecentDays: number;
  /** Default minimum baseline-events floor for the silent-domain detector when a
   *  request omits `minEvents` (operator config, bound as a param). */
  silentMinEvents: number;
  /** Injectable clock so window resolution is deterministic in tests. */
  now?: () => Date;
}

/** Shape a raw identity-summary row into the response body. */
function toIdentityRow(row: Row): {
  day: unknown;
  resolvedIdentities: number;
  identityEdges: number;
} {
  return {
    day: scalar(row.day),
    resolvedIdentities: Number(scalar(row.resolved_identities) ?? 0),
    identityEdges: Number(scalar(row.identity_edges) ?? 0),
  };
}

/** Shape a raw id-type-breakdown row: an identifier type + its resolved-id
 *  count. Deliberately never carries `id_value` (a hash) — counts + the id-type
 *  label only. */
function toIdTypeRow(row: Row): { idType: unknown; resolvedIds: number } {
  return {
    idType: scalar(row.id_type),
    resolvedIds: Number(scalar(row.resolved_ids) ?? 0),
  };
}

/** Shape a raw cross-site-summary row into the response body. */
function toCrossSiteRow(row: Row): {
  day: unknown;
  distinctPersons: number;
  crossSitePersons: number;
  distinctSites: number;
  eventCount: number;
} {
  return {
    day: scalar(row.day),
    distinctPersons: Number(scalar(row.distinct_persons) ?? 0),
    crossSitePersons: Number(scalar(row.cross_site_persons) ?? 0),
    distinctSites: Number(scalar(row.distinct_sites) ?? 0),
    eventCount: Number(scalar(row.event_count) ?? 0),
  };
}

/** Shape a raw co-visitation row: a site pair and the count of shared persons. */
function toCoVisitationRow(row: Row): {
  siteA: unknown;
  siteB: unknown;
  sharedPersons: number;
} {
  return {
    siteA: scalar(row.site_a),
    siteB: scalar(row.site_b),
    sharedPersons: Number(scalar(row.shared_persons) ?? 0),
  };
}

/** Shape a raw shared-users row: a site-count bucket and how many persons hit it. */
function toSharedUsersRow(row: Row): { siteCount: number; persons: number } {
  return {
    siteCount: Number(scalar(row.site_count) ?? 0),
    persons: Number(scalar(row.persons) ?? 0),
  };
}

/** Shape a raw site-breakdown row: a domain + its resolved-visitor / event counts. */
function toSiteBreakdownRow(row: Row): {
  site: unknown;
  visitors: number;
  events: number;
} {
  return {
    site: scalar(row.site),
    visitors: Number(scalar(row.visitors) ?? 0),
    events: Number(scalar(row.events) ?? 0),
  };
}

/** Shape a raw assisted-leads row: converting/assisting sites + assisted count. */
function toAssistedLeadsRow(row: Row): {
  convertingSite: unknown;
  assistingSite: unknown;
  assistedConversions: number;
} {
  return {
    convertingSite: scalar(row.converting_site),
    assistingSite: scalar(row.assisting_site),
    assistedConversions: Number(scalar(row.assisted_conversions) ?? 0),
  };
}

/** Shape a raw leads-summary row: a day + its lead / lead-person counts. The
 *  person hash is aggregated away upstream — this carries counts + the day only. */
function toLeadsSummaryRow(row: Row): {
  day: unknown;
  leads: number;
  leadPersons: number;
} {
  return {
    day: scalar(row.day),
    leads: Number(scalar(row.leads) ?? 0),
    leadPersons: Number(scalar(row.lead_persons) ?? 0),
  };
}

/** Shape a raw leads-by-site row: a domain + its lead / lead-person counts. */
function toLeadsBySiteRow(row: Row): {
  site: unknown;
  leads: number;
  leadPersons: number;
} {
  return {
    site: scalar(row.site),
    leads: Number(scalar(row.leads) ?? 0),
    leadPersons: Number(scalar(row.lead_persons) ?? 0),
  };
}

/** Shape a raw pixel-health row: a pixel + its delivery aggregates. Counts +
 *  timestamps + the tenant label only — never an identity/PII column. */
function toPixelHealthRow(row: Row): {
  pixelId: unknown;
  events: number;
  activeDays: number;
  firstSeen: unknown;
  lastSeen: unknown;
} {
  return {
    pixelId: scalar(row.pixel_id),
    events: Number(scalar(row.events) ?? 0),
    activeDays: Number(scalar(row.active_days) ?? 0),
    firstSeen: scalar(row.first_seen),
    lastSeen: scalar(row.last_seen),
  };
}

/** Shape a raw silent-domain row: a pixel that went silent, its baseline volume,
 *  and when it was last seen. Counts + timestamps + the tenant label only. */
function toSilentDomainRow(row: Row): {
  pixelId: unknown;
  baselineEvents: number;
  lastSeen: unknown;
} {
  return {
    pixelId: scalar(row.pixel_id),
    baselineEvents: Number(scalar(row.baseline_events) ?? 0),
    lastSeen: scalar(row.last_seen),
  };
}

/** Shape a raw realtime-pulse row: the "now" counters. Every value is a COUNT
 *  aggregated inside the warehouse — no identity/PII column is ever carried. */
function toPulseRow(row: Row): {
  events: number;
  activeSites: number;
  persons: number;
  crossSitePersons: number;
} {
  return {
    events: Number(scalar(row.events) ?? 0),
    activeSites: Number(scalar(row.active_sites) ?? 0),
    persons: Number(scalar(row.persons) ?? 0),
    crossSitePersons: Number(scalar(row.cross_site_persons) ?? 0),
  };
}

/** Shape a raw realtime-feed row: a minute bucket + pixel + event + count. An
 *  aggregate ticker line — counts + labels + a timestamp only, never a person. */
function toFeedRow(row: Row): {
  bucket: unknown;
  pixelId: unknown;
  eventName: unknown;
  events: number;
} {
  return {
    bucket: scalar(row.bucket),
    pixelId: scalar(row.pixel_id),
    eventName: scalar(row.event_name),
    events: Number(scalar(row.events) ?? 0),
  };
}

/**
 * Dashboard read routes. `/healthz` never touches BigQuery; `/readyz` runs a
 * cheap capped dry-check; the read endpoints prove the partition-filtered,
 * parameterized, config-only-interpolated read path. All query plumbing lives in
 * `../queries.ts` (the single audited safe-read builder); this module is thin
 * wiring: resolve the window (400 on a bad one), build, run, shape, and hand any
 * BigQuery error to the 502 handler so a request never hangs or 500s.
 */
export function dashboardRouter(opts: DashboardRouterOptions): Router {
  const router = Router();
  const now = opts.now ?? (() => new Date());

  // Liveness: no dependencies, so it stays green even if BigQuery is unreachable.
  router.get("/healthz", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok" });
  });

  // Readiness: a cheap, capped query proving BigQuery is reachable. Kept trivial
  // (no table scan) so it costs ~nothing against the maximumBytesBilled cap.
  router.get("/readyz", async (_req: Request, res: Response) => {
    try {
      await opts.bq.query("SELECT 1 AS ok");
      res.status(200).json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  });

  // Resolve the bounded window or answer 400 in place. Returns null after
  // responding, so the caller stops. A non-WindowError is re-thrown to next().
  const windowOr400 = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): ReadWindow | null => {
    try {
      return resolveWindow(req.query.since, req.query.until, {
        now: now(),
        defaultWindowDays: opts.defaultWindowDays,
        maxWindowDays: opts.maxWindowDays,
      });
    } catch (err) {
      if (err instanceof WindowError) {
        res.status(400).json({ error: err.message });
        return null;
      }
      next(err);
      return null;
    }
  };

  // Representative read: daily resolved-identity activity over a bounded window,
  // straight off the consent+bot-gated identity_map VIEW.
  //
  // Express 4 does NOT forward a rejected promise from an async handler to the
  // error middleware, so we catch explicitly: a bad window is a 400 here, and
  // any BigQuery error (incl. a missing partition filter or byte-cap breach) is
  // handed to next() → the app's 502 handler.
  router.get(
    "/api/identities/summary",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;

      try {
        const { sql, params, types } = buildIdentitySummaryQuery(
          opts.projectId,
          opts.dataset,
          window,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toIdentityRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Identifier composition of the resolved population as a COUNT DISTRIBUTION by
  // id_type, over the consent+bot-gated identity_map VIEW. Returns counts + the
  // id-type label only — the id_value (a hash) is aggregated away and never
  // leaves the warehouse. Window-bounded + LIMIT-capped like the siblings.
  router.get(
    "/api/identities/id-type-breakdown",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildIdTypeBreakdownQuery(
          opts.projectId,
          opts.dataset,
          window,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toIdTypeRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Rollup-backed read: daily cross-site footprint metrics off the materialized
  // rollup_cross_site_daily TABLE (FGP-22), so the dashboard never re-scans the
  // views. If enable_rollups is off in the IaC the table does not exist, so the
  // BigQuery error lands in the 502 handler — an explicit degrade, not a hang.
  router.get(
    "/api/cross-site/summary",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;

      try {
        const { sql, params, types } = buildCrossSiteSummaryQuery(
          opts.projectId,
          opts.dataset,
          opts.rollupCrossSiteTable,
          window,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toCrossSiteRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Resolve a request-scoped value that may throw a WindowError → answer 400 in
  // place (returns the sentinel so the caller stops). A non-WindowError is
  // re-thrown to next(). Mirrors windowOr400 for the limit / conversion-event
  // validators, keeping every bad request a 400 (never an unhandled 500/502).
  function resolveOr400<T>(
    res: Response,
    next: NextFunction,
    fn: () => T,
  ): T | undefined {
    try {
      return fn();
    } catch (err) {
      if (err instanceof WindowError) {
        res.status(400).json({ error: err.message });
        return undefined;
      }
      next(err);
      return undefined;
    }
  }

  // Cross-site attribution engine (E5). All three read the always-created,
  // consent+bot-gated `cross_site_value` VIEW live (like /api/identities/summary
  // over identity_map), bounded by the window + the per-job maximumBytesBilled
  // cap. They return COUNTS + tenant site labels only — never the person hash
  // (master_person_id). These are heavier than the rollup-backed /summary (they
  // self-join / re-scan the view); a materialized rollup is a future option.

  // Co-visitation: site pairs that share resolved persons.
  router.get(
    "/api/cross-site/co-visitation",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildCoVisitationQuery(
          opts.projectId,
          opts.dataset,
          window,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toCoVisitationRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Site breakdown: per-domain (per pixel_id) resolved-visitor + event counts.
  // Powers BOTH Visitors-by-domain and the client-derived volume-tier table
  // (one endpoint, not two). Counts + tenant pixel_id label only — never the
  // person hash. Counts only anchored/resolved persons (D1 single-hop limit).
  router.get(
    "/api/cross-site/site-breakdown",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildSiteBreakdownQuery(
          opts.projectId,
          opts.dataset,
          window,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toSiteBreakdownRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Shared users: cross-site reach as a site-count distribution (how many
  // persons touched N sites) — a distribution, NOT a person list, so no hash
  // ever leaves the warehouse.
  router.get(
    "/api/cross-site/shared-users",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildSharedUsersQuery(
          opts.projectId,
          opts.dataset,
          window,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toSharedUsersRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Assisted leads: a conversion on one site preceded by the same person's touch
  // on a different site. The conversion event name is a REQUIRED `event` param
  // (event_name is a free STRING with no canonical "conversion" value) — 400
  // when missing/blank, never hardcoded.
  router.get(
    "/api/cross-site/assisted-leads",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const conversionEvent = resolveOr400(res, next, () =>
        resolveConversionEvent(req.query.event),
      );
      if (conversionEvent === undefined) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildAssistedLeadsQuery(
          opts.projectId,
          opts.dataset,
          window,
          conversionEvent,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toAssistedLeadsRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Leads (E9) — identity/value view over the consent+bot-gated
  // `cross_site_value` VIEW. The conversion event is a REQUIRED `event` param
  // (event_name is a free STRING with no canonical "lead" value) — 400 when
  // missing, never hardcoded. Counts + labels only; the person hash is
  // aggregated away, never projected. Resolved-only (D1 single-hop limit).

  // Leads summary: daily lead counts for a conversion event.
  router.get(
    "/api/leads/summary",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const conversionEvent = resolveOr400(res, next, () =>
        resolveConversionEvent(req.query.event),
      );
      if (conversionEvent === undefined) return;

      try {
        const { sql, params, types } = buildLeadsSummaryQuery(
          opts.projectId,
          opts.dataset,
          window,
          conversionEvent,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toLeadsSummaryRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Leads by site: per-domain (per pixel_id) lead counts for a conversion event.
  router.get(
    "/api/leads/by-site",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const conversionEvent = resolveOr400(res, next, () =>
        resolveConversionEvent(req.query.event),
      );
      if (conversionEvent === undefined) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildLeadsBySiteQuery(
          opts.projectId,
          opts.dataset,
          window,
          conversionEvent,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toLeadsBySiteRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Pixel Health (E9) — delivery/operational signal over the base
  // `raw_pixel_events` TABLE (the one non-view read surface). AGGREGATE-ONLY:
  // counts + timestamps + the tenant pixel_id label, NEVER an identity/PII
  // column. Deliberately NOT consent/bot-gated (a denied/bot hit still proves
  // the pixel is firing); privacy-safe because it is counts-only. Window-bounded
  // (partition filter satisfied) + LIMIT-capped + the global byte cap.

  // Pixel health: per-pixel events / active-days / first-seen / last-seen.
  router.get(
    "/api/pixel-health/summary",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildPixelHealthQuery(
          opts.projectId,
          opts.dataset,
          window,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toPixelHealthRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Silent domains: pixels active in the baseline sub-window but silent in the
  // trailing recent sub-window. `recentDays` / `minEvents` are optional
  // fail-closed params over the operator defaults; the recent sub-window is
  // derived from the bounded window so the partition filter always holds.
  router.get(
    "/api/pixel-health/silent-domains",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const recentDays = resolveOr400(res, next, () =>
        resolveRecentDays(req.query.recentDays, {
          default: opts.silentRecentDays,
        }),
      );
      if (recentDays === undefined) return;
      const minEvents = resolveOr400(res, next, () =>
        resolveMinEvents(req.query.minEvents, { default: opts.silentMinEvents }),
      );
      if (minEvents === undefined) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildSilentDomainsQuery(
          opts.projectId,
          opts.dataset,
          window,
          recentDays,
          minEvents,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toSilentDomainRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Realtime activity (E10) — a "now" view backed by POLLING a SHORT trailing
  // window over the `cross_site_value` VIEW live (never the day-grained rollup,
  // which drops the current partial day). Aggregate-only, like the E5 endpoints:
  // counts + tenant labels (+ a minute timestamp for the feed), never the person
  // hash. Meant for a minutes-scale window so the polled partition scan stays
  // tiny; the global maximumBytesBilled cap still kills any runaway job.

  // Realtime pulse: the "now" counters (events / active sites / persons /
  // cross-site persons) as ONE aggregated row over the short window.
  router.get(
    "/api/realtime/pulse",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;

      try {
        const { sql, params, types } = buildRealtimePulseQuery(
          opts.projectId,
          opts.dataset,
          window,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toPulseRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Realtime feed: the aggregate activity ticker — minute-bucketed
  // (time · pixel · event · count) rows, newest first. NOT a per-person stream.
  router.get(
    "/api/realtime/feed",
    async (req: Request, res: Response, next: NextFunction) => {
      const window = windowOr400(req, res, next);
      if (!window) return;
      const limit = resolveOr400(res, next, () =>
        resolveLimit(req.query.limit, {
          default: opts.maxResultRows,
          max: opts.maxResultRows,
        }),
      );
      if (limit === undefined) return;

      try {
        const { sql, params, types } = buildRealtimeFeedQuery(
          opts.projectId,
          opts.dataset,
          window,
          limit,
        );
        const rows = await opts.bq.query(sql, params, { types });
        res.status(200).json({
          window: {
            since: window.since.toISOString(),
            until: window.until.toISOString(),
          },
          rows: rows.map(toFeedRow),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
