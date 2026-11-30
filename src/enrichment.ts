/**
 * Server-side event enrichment for the collector (FGP-12 / B5). Pure and
 * framework-agnostic (mirrors `validation.ts` / `identity.ts`): no env, no
 * network, and — like `validation.ts` — **nothing here ever throws**. A
 * malformed value fails safe to a minted id / a null `prev_page_url` rather
 * than surfacing a 500 on the host page.
 *
 * Two enrichments live here:
 *   - {@link resolveEventId} — honor a well-formed client-supplied `event_id`
 *     (making it a real idempotency/dedupe key), else mint server-side.
 *   - {@link resolvePrevPage} — reconstruct the intra-session navigation chain
 *     via a first-party `ti_page` cookie, even when the browser strips
 *     `Referer`. Consent-gated exactly like the identity cookies.
 *
 * `received_at` (the trusted server ingestion clock) is enforced entirely in
 * `buildEnvelope`, which never reads it from the request body — no code here.
 */
import { randomUUID } from "node:crypto";
import { isValidId, serializeCookie, type CookieOptions } from "./identity.js";
import { sanitizeUrl, type SanitizeUrlOptions } from "./validation.js";

/** First-party "last page" cookie backing the `prev_page_url` enrichment. */
export const PREV_PAGE_COOKIE = "ti_page";
/** `ti_page` lifetime: 30 minutes — session-scoped, matching `ti_sess`. */
export const PREV_PAGE_MAX_AGE = 1_800;
/**
 * Hard cap on the stored page-URL length. A URL longer than this is DROPPED
 * (never truncated — a truncated URL is invalid/misleading) so a runaway query
 * string cannot blow the cookie budget or the warehouse column.
 */
export const PREV_PAGE_MAX_LENGTH = 2_048;

/**
 * `ti_page` cookie attributes. Identical to the identity cookies' shared opts
 * (`Path=/`, `SameSite=None`, `Secure`, `HttpOnly`): the pixel is embedded
 * cross-site so the cookie must ride a third-party context, and only the server
 * reads it. Kept local rather than imported so identity/enrichment stay
 * decoupled — the values are asserted identical in tests.
 */
const PREV_PAGE_COOKIE_OPTS: Omit<CookieOptions, "maxAge"> = {
  path: "/",
  sameSite: "None",
  secure: true,
  httpOnly: true,
};

/**
 * Sanitize a candidate URL (deny-by-default scheme allowlist, credential-strip)
 * and enforce the length cap. Returns the cleaned URL, or null when it is
 * unparseable, uses a disallowed scheme, or exceeds {@link PREV_PAGE_MAX_LENGTH}.
 */
function cleanPageUrl(
  value: unknown,
  opts?: SanitizeUrlOptions,
): string | null {
  const safe = sanitizeUrl(value, opts ?? {});
  if (safe === null) return null;
  return safe.length > PREV_PAGE_MAX_LENGTH ? null : safe;
}

/** Read a named string field from an unknown (only object bodies contribute). */
function readField(source: unknown, key: string): unknown {
  if (source !== null && typeof source === "object" && !Array.isArray(source)) {
    return (source as Record<string, unknown>)[key];
  }
  return undefined;
}

/**
 * Resolve the event's dedupe key. Honors a client-supplied `event_id` (body
 * first, then query) when it is a well-formed UUID v4 — the intended
 * idempotency semantic for the beacon->fetch->img transport ladder, which can
 * double-deliver. Anything else (absent, non-string, junk) is discarded and a
 * fresh id is minted server-side, so a spoofed/arbitrary string can never
 * become the dedupe / dead-letter `errorId` key (reuses `isValidId`, the same
 * UUID v4 guard the identity cookies use).
 */
export function resolveEventId(
  body: unknown,
  query: Record<string, unknown> = {},
  idFactory: () => string = randomUUID,
): string {
  const candidate = readField(body, "event_id") ?? query.event_id;
  if (isValidId(candidate)) return candidate;
  return idFactory();
}

/** Inputs for {@link resolvePrevPage}. */
export interface ResolvePrevPageInput {
  /** Parsed request cookies (see `parseCookies`). */
  cookies?: Record<string, string>;
  /** Current page URL from the redacted payload (`page_url`/`url`/`href`). */
  currentPageUrl?: unknown;
  /** Fallback when no `ti_page` cookie is present (first hit): the referrer. */
  referrer?: unknown;
  /** Whether to mint/refresh the cookie (the consent gate: `allowIdentity`). */
  mint: boolean;
  /** Opted-out: expire the cookie (`Max-Age=0`) and null the value. */
  optedOut?: boolean;
  /** URL-sanitization policy (scheme/host allowlist) threaded from config. */
  sanitizeOpts?: SanitizeUrlOptions;
}

/** Result of {@link resolvePrevPage}. */
export interface ResolvePrevPageResult {
  /** The previous page URL for the envelope column (null when unknown). */
  prevPageUrl: string | null;
  /** `Set-Cookie` lines to emit — merge with the identity ones (array form). */
  setCookies: string[];
}

/**
 * Reconstruct `prev_page_url` from a first-party `ti_page` cookie, mirroring the
 * identity mint/read pattern:
 *   - Surface the previously stored cookie value as `prev_page_url` (re-sanitized
 *     defensively, since a client could tamper with the cookie); on the first
 *     hit of a session (no cookie) fall back to the sanitized `referrer`.
 *   - Then overwrite `ti_page` with the current (sanitized, length-capped) page
 *     URL for the NEXT request.
 *
 * Consent-gated exactly like identity:
 *   - `mint:true`  (granted)  → surface prev value AND refresh the cookie.
 *   - `mint:false` (denied)   → surface prev value for continuity, emit NO
 *     `Set-Cookie` (read-only reuse — never advances the tracking state).
 *   - `optedOut:true`         → expire the cookie (`Max-Age=0`), null the value.
 *
 * Never throws.
 */
export function resolvePrevPage(
  input: ResolvePrevPageInput,
): ResolvePrevPageResult {
  const cookies = input.cookies ?? {};
  const opts = input.sanitizeOpts;

  // Opt-out: actively clear any lingering cookie and emit no navigation signal.
  if (input.optedOut) {
    return {
      prevPageUrl: null,
      setCookies: [
        serializeCookie(PREV_PAGE_COOKIE, "", {
          ...PREV_PAGE_COOKIE_OPTS,
          maxAge: 0,
        }),
      ],
    };
  }

  // Prior page: the stored cookie value (re-sanitized so a tampered cookie can't
  // propagate junk), else the referrer fallback on the first hit of a session.
  const stored = cookies[PREV_PAGE_COOKIE];
  const prevPageUrl =
    cleanPageUrl(stored, opts) ?? cleanPageUrl(input.referrer, opts);

  // Overwrite the cookie with the current page for the next request — only when
  // minting (granted) and we actually have a usable current page URL. A denied
  // hit reuses the value for continuity but never advances the cookie.
  const setCookies: string[] = [];
  if (input.mint) {
    const current = cleanPageUrl(input.currentPageUrl, opts);
    if (current) {
      setCookies.push(
        serializeCookie(PREV_PAGE_COOKIE, current, {
          ...PREV_PAGE_COOKIE_OPTS,
          maxAge: PREV_PAGE_MAX_AGE,
        }),
      );
    }
  }

  return { prevPageUrl, setCookies };
}
