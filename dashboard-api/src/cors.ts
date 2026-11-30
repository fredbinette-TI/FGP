/**
 * CORS policy core for the Dashboard API. Pure and framework-agnostic (mirrors
 * the collector's `src/cors.ts`): given a request `Origin` and an allowlist it
 * returns the header set to apply. No Express types, no I/O.
 *
 * KEY DIFFERENCE FROM THE PIXEL: the collector reflects ANY origin on an empty
 * allowlist (the pixel embeds on arbitrary opted-in tenant domains). The
 * dashboard is NOT a public endpoint, so here an empty allowlist DENIES all
 * cross-origin reads — the operator must name the dashboard origin(s) via
 * `FGP_CORS_ALLOWED_ORIGINS`. `Vary: Origin` is always emitted so a shared
 * cache never serves one origin's reflected `Access-Control-Allow-Origin` to
 * another.
 */

/** Methods the dashboard API accepts cross-origin (read-only). */
export const CORS_ALLOW_METHODS = "GET, OPTIONS";
/** Request headers the browser may send. */
export const CORS_ALLOW_HEADERS = "Content-Type, Authorization";
/** Preflight cache lifetime (seconds). */
export const CORS_MAX_AGE = 3600;

export interface CorsPolicyInput {
  /** The request `Origin` header (absent for same-origin / non-browser hits). */
  origin: string | undefined;
  /**
   * Allowed origins. Empty ⇒ deny all cross-origin reads (the dashboard is not
   * public); a non-empty list permits exact matches only.
   */
  allowedOrigins: string[];
}

export interface CorsHeaders {
  [header: string]: string;
}

/**
 * Whether an origin is permitted. Empty allowlist ⇒ deny (unlike the pixel);
 * otherwise the origin must match an entry exactly.
 */
export function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins: string[],
): boolean {
  if (origin === undefined) return false;
  if (allowedOrigins.length === 0) return false;
  return allowedOrigins.includes(origin);
}

/**
 * Build the CORS response headers for a request. `Vary: Origin` is always
 * returned; when the origin is allowed, reflect it plus the credentialed header
 * set (the dashboard may call with `credentials: 'include'` behind IAP/session
 * auth). When disallowed/absent, only `Vary: Origin` is returned and the
 * browser blocks the cross-origin read.
 */
export function buildCorsHeaders(input: CorsPolicyInput): CorsHeaders {
  const headers: CorsHeaders = { Vary: "Origin" };

  if (!isOriginAllowed(input.origin, input.allowedOrigins)) {
    return headers;
  }

  headers["Access-Control-Allow-Origin"] = input.origin as string;
  headers["Access-Control-Allow-Credentials"] = "true";
  headers["Access-Control-Allow-Methods"] = CORS_ALLOW_METHODS;
  headers["Access-Control-Allow-Headers"] = CORS_ALLOW_HEADERS;
  headers["Access-Control-Max-Age"] = String(CORS_MAX_AGE);
  return headers;
}
