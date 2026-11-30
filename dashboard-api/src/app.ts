import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { buildCorsHeaders } from "./cors.js";
import { dashboardRouter } from "./routes/dashboard.js";
import type { QueryClient } from "./bigquery.js";

export interface BuildAppOptions {
  /** Injected read-only query client — tests pass a fake so no network is
   *  touched, exactly as the collector injects a `Publisher`. */
  bq: QueryClient;
  /** GCP project owning the dataset. Empty ⇒ the job's default project. */
  projectId?: string;
  /** Dataset the views/rollups live in. Defaults to `fgp_raw`. */
  dataset?: string;
  /** Rollup table backing `/api/cross-site/summary`. Defaults to
   *  `rollup_cross_site_daily`. */
  rollupCrossSiteTable?: string;
  /** CORS allowlist. Empty (the default) DENIES cross-origin reads — the
   *  dashboard is not a public endpoint (see `src/cors.ts`). */
  allowedOrigins?: string[];
  /** Window (days) injected when a request omits `since`. Defaults to 7. */
  defaultWindowDays?: number;
  /** Max permitted window (days); larger spans are rejected. Defaults to 92. */
  maxWindowDays?: number;
  /** Hard `LIMIT` ceiling (and default) for the cross-site attribution
   *  endpoints (E5). Defaults to 500. */
  maxResultRows?: number;
  /** Default trailing "recent" sub-window (days) for the silent-domain detector
   *  (E9). Defaults to 1. */
  silentRecentDays?: number;
  /** Default minimum baseline-events floor for the silent-domain detector (E9).
   *  Defaults to 1. */
  silentMinEvents?: number;
  /** Injectable clock for deterministic window resolution in tests. */
  now?: () => Date;
}

/**
 * App factory. Takes the query client as a dependency so the whole HTTP surface
 * is exercisable in-process (supertest) with no BigQuery, credentials, or
 * network — the read-side mirror of the collector's `buildApp({ publisher })`.
 */
export function buildApp({
  bq,
  projectId = "",
  dataset = "fgp_raw",
  rollupCrossSiteTable = "rollup_cross_site_daily",
  allowedOrigins = [],
  defaultWindowDays = 7,
  maxWindowDays = 92,
  maxResultRows = 500,
  silentRecentDays = 1,
  silentMinEvents = 1,
  now,
}: BuildAppOptions): Express {
  const app = express();
  app.disable("x-powered-by");

  // Behind Cloud Run / an optional LB; trust the proxy hop so req.ip is
  // meaningful for any future logging.
  app.set("trust proxy", true);

  // CORS — MUST run before the routes. The dashboard denies cross-origin reads
  // unless an origin is explicitly allowlisted (unlike the public pixel).
  // `OPTIONS` is short-circuited here so a preflight never reaches a route.
  app.use((req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    const corsHeaders = buildCorsHeaders({ origin, allowedOrigins });
    for (const [name, value] of Object.entries(corsHeaders)) {
      res.setHeader(name, value);
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(
    dashboardRouter({
      bq,
      projectId,
      dataset,
      rollupCrossSiteTable,
      defaultWindowDays,
      maxWindowDays,
      maxResultRows,
      silentRecentDays,
      silentMinEvents,
      now,
    }),
  );

  // Unknown routes → 404 JSON (never an HTML stack).
  app.use((_req: Request, res: Response): void => {
    res.status(404).json({ error: "not found" });
  });

  // Final error handler. A route that throws (including an unexpected BigQuery
  // error) surfaces as a JSON 4xx/5xx, never an unhandled crash. BigQuery
  // rejecting a job for a missing partition filter or exceeding the byte cap
  // lands here as a 502 (upstream failure), not a 500 masquerading as our bug.
  app.use(
    (err: unknown, _req: Request, res: Response, next: NextFunction): void => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const type = (err as { type?: string } | null)?.type;
      if (type === "entity.parse.failed" || err instanceof SyntaxError) {
        res.status(400).json({ error: "invalid request" });
        return;
      }
      // eslint-disable-next-line no-console
      console.error("dashboard-api request failed:", err);
      res.status(502).json({ error: "upstream query failed" });
    },
  );

  return app;
}
