import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { collectRouter } from "./routes/collect.js";
import { buildCorsHeaders } from "./cors.js";
import type { ConsentState } from "./consent.js";
import type { Publisher } from "./publisher.js";

export interface BuildAppOptions {
  /** Injected publisher — tests pass a fake so no network is touched. */
  publisher: Publisher;
  /** Max accepted body size. Defaults to 64kb. */
  bodyLimit?: string;
  /** Server-side pepper keying the lead-PII HMAC. Injectable for tests; when
   *  absent/empty, PII is still redacted but hash columns are left null. */
  pepper?: string;
  /** CORS allowlist. Empty (the default) reflects any origin — the pixel is
   *  embedded on arbitrary opted-in tenant domains (see `src/cors.ts`). */
  allowedOrigins?: string[];
  /** Default consent policy when no opt-out/GPC/DNT/payload signal decides.
   *  Defaults to `"granted"` (today's unconditional behavior). */
  defaultConsent?: ConsentState;
  /** Honor the browser `Sec-GPC` / `DNT` headers. Defaults ON. */
  honorDntGpc?: boolean;
  /** Strict `event_name` allowlist. Empty (default) ⇒ sanitize-but-accept-any. */
  allowedEventNames?: string[];
  /** Permitted URL schemes. Defaults to `["http", "https"]`. */
  urlAllowedSchemes?: string[];
  /** Optional URL host allowlist. Empty (default) ⇒ any host. */
  urlAllowedHosts?: string[];
  /** Privacy-truncate `source_ip` (IPv4 `/24`, IPv6 `/48`). Defaults ON. */
  truncateIp?: boolean;
  /** Reconstruct `prev_page_url` from the `ti_page` cookie (FGP-12). Defaults
   *  ON; always consent-gated regardless. */
  enablePrevPage?: boolean;
  /** Stamp the observe-only `bot_flag`/`bot_reason` classifier at ingest
   *  (FGP-19). Defaults ON. NOT consent-gated; never a drop/500. */
  enableBotFilter?: boolean;
  /** Extra UA substrings extending the built-in bot heuristics
   *  (`FGP_BOT_UA_PATTERNS`). Empty (default) ⇒ built-ins only. */
  botUaPatterns?: string[];
}

/**
 * App factory. Takes the publisher as a dependency so the whole HTTP surface
 * is exercisable in-process (supertest) with no Pub/Sub, credentials, or
 * network.
 */
export function buildApp({
  publisher,
  bodyLimit = "64kb",
  pepper,
  allowedOrigins = [],
  defaultConsent = "granted",
  honorDntGpc = true,
  allowedEventNames = [],
  urlAllowedSchemes = ["http", "https"],
  urlAllowedHosts = [],
  truncateIp = true,
  enablePrevPage = true,
  enableBotFilter = true,
  botUaPatterns = [],
}: BuildAppOptions): Express {
  const app = express();
  app.disable("x-powered-by");

  // Behind the global LB; trust the proxy hop so req.ip is meaningful. The
  // envelope reads X-Forwarded-For directly, so this is informational.
  app.set("trust proxy", true);

  // CORS + cache policy — MUST run before the body parser and routes.
  //
  // The identity cookies are minted for a third-party context
  // (SameSite=None; Secure; HttpOnly), so a cross-origin `fetch`/`XHR` with
  // `credentials: 'include'` is only allowed if we reflect the request Origin
  // and set Access-Control-Allow-Credentials. Because the request is
  // credentialed, the wildcard `*` is illegal — `buildCorsHeaders` reflects
  // instead and always emits `Vary: Origin`.
  //
  // `Cache-Control: no-store` on every `/e` response is the highest-severity
  // subtlety: the LB backend runs Cloud CDN with CACHE_ALL_STATIC
  // (infra/terraform/gateway.tf), which would otherwise serve a cached response
  // and skip the origin — silently dropping events and swallowing `Set-Cookie`
  // identity refreshes.
  //
  // Short-circuiting `OPTIONS` here (before `express.json`) also guarantees the
  // preflight is never parsed as a body and never reaches the router/publisher.
  app.use((req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    const corsHeaders = buildCorsHeaders({ origin, allowedOrigins });
    for (const [name, value] of Object.entries(corsHeaders)) {
      res.setHeader(name, value);
    }
    // `/optout` clears cookies via Set-Cookie; like `/e` it must never be
    // cached, or the CDN could swallow the cookie-clearing response.
    if (req.path === "/e" || req.path === "/optout") {
      res.setHeader("Cache-Control", "no-store");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Pixel beacons may send an odd or absent Content-Type; treat every body as
  // JSON and cap the size to guard against abuse.
  app.use(express.json({ limit: bodyLimit, type: () => true }));

  app.use(
    collectRouter(publisher, {
      pepper,
      defaultConsent,
      honorDntGpc,
      truncateIp,
      enablePrevPage,
      enableBotFilter,
      botUaPatterns,
      validation: {
        allowedEventNames,
        urlAllowedSchemes,
        urlAllowedHosts,
      },
    }),
  );

  // Turn body-parse / size errors into 4xx — a malformed or oversized request
  // must never surface as an unhandled 500.
  app.use(
    (err: unknown, _req: Request, res: Response, next: NextFunction): void => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const type = (err as { type?: string } | null)?.type;
      if (type === "entity.too.large") {
        res.status(413).json({ error: "payload too large" });
        return;
      }
      if (type === "entity.parse.failed" || err instanceof SyntaxError) {
        res.status(400).json({ error: "invalid JSON body" });
        return;
      }
      res.status(500).json({ error: "internal error" });
    },
  );

  return app;
}
