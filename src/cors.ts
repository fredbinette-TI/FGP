/**
 * CORS policy core for the collector. Pure and framework-agnostic (mirrors
 * `identity.ts` / `hashing.ts` / `envelope.ts`): given a request `Origin` and an
 * allowlist it returns the header set to apply, or signals "not allowed". No
 * Express types, no I/O.
 *
 * The `/e` endpoint is CREDENTIALED: the browser sends the first-party identity
 * cookies (`SameSite=None; Secure; HttpOnly`) via `fetch`/`XHR` with
 * `credentials: 'include'`. The CORS spec forbids the wildcard
 * `Access-Control-Allow-Origin: *` on credentialed requests, so the server must
 * REFLECT the request `Origin` and set `Access-Control-Allow-Credentials: true`.
 * `Vary: Origin` is mandatory so a shared cache never serves one origin's
 * reflected `ACAO` to another.
 */

/** Methods the pixel accepts cross-origin. */
export const CORS_ALLOW_METHODS = "GET, POST, OPTIONS";
/** Request headers the browser may send (the pixel only needs Content-Type). */
export const CORS_ALLOW_HEADERS = "Content-Type";
/** Preflight cache lifetime (seconds) — one hour is a conservative default. */
export const CORS_MAX_AGE = 3600;

export interface CorsPolicyInput {
  /** The request `Origin` header (absent for same-origin / non-browser hits). */
  origin: string | undefined;
  /**
   * Allowed origins. An empty allowlist is the documented "reflect any origin"
   * default (the pixel is embedded on arbitrary opted-in tenant domains); a
   * non-empty list restricts reflection to exact matches.
   */
  allowedOrigins: string[];
}

export interface CorsHeaders {
  [header: string]: string;
}

/**
 * Whether an origin is permitted. Empty allowlist ⇒ reflect any origin (see
 * {@link CorsPolicyInput}); otherwise the origin must match an entry exactly.
 */
export function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins: string[],
): boolean {
  if (origin === undefined) return false;
  if (allowedOrigins.length === 0) return true;
  return allowedOrigins.includes(origin);
}

/**
 * Build the CORS response headers for a request.
 *
 * - `Vary: Origin` is ALWAYS returned (even when the origin is disallowed or
 *   absent) so caches key on the origin and never cross-pollinate a reflected
 *   `Access-Control-Allow-Origin`.
 * - When the origin is allowed, reflect it plus the credentialed-request header
 *   set. The wildcard is never used because the endpoint is credentialed.
 * - When the origin is disallowed/absent, only `Vary: Origin` is returned — the
 *   browser then blocks the cross-origin read, which is the intended outcome.
 */
export function buildCorsHeaders(input: CorsPolicyInput): CorsHeaders {
  const headers: CorsHeaders = { Vary: "Origin" };

  if (!isOriginAllowed(input.origin, input.allowedOrigins)) {
    return headers;
  }

  // input.origin is defined here (isOriginAllowed rejects undefined).
  headers["Access-Control-Allow-Origin"] = input.origin as string;
  headers["Access-Control-Allow-Credentials"] = "true";
  headers["Access-Control-Allow-Methods"] = CORS_ALLOW_METHODS;
  headers["Access-Control-Allow-Headers"] = CORS_ALLOW_HEADERS;
  headers["Access-Control-Max-Age"] = String(CORS_MAX_AGE);
  return headers;
}
