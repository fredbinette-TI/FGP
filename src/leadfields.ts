/**
 * Commerce / intent field extraction for the collector (FGP-33 / E13). Pure and
 * framework-agnostic (mirrors `hashing.ts` / `validation.ts` / `identity.ts`):
 * no env, no clock, no network, and — critically — **nothing here ever throws**.
 * A malformed value fails safe to `null` rather than surfacing a 500 on the host
 * page.
 *
 * Promotes three tenant-reported fields from "buried in `raw_payload` JSON" to
 * first-class `raw_pixel_events` columns:
 *   - `lead_value` — a scalar FLOAT64: the standardized numeric value/score of
 *     the event (the SUM/AVG rollup input the cross_site_value note deferred).
 *   - `listing`    — a JSON object (id, price, url, …) as sent, contract-agnostic
 *     like `raw_payload`.
 *   - `vehicle`    — a JSON object of structured vehicle attributes (make/model/
 *     year/vin/…).
 *
 * These describe the page/product the visitor saw, NOT the person, so they are
 * analogous to `event_name` / page context — **not** identity/PII — and are not
 * consent-gated. Extraction runs on the already-redacted body (post-`hashLeadPii`,
 * post-`stripAdvancedFingerprint`) so no raw PII is ever re-introduced.
 */

/** The three commerce/intent columns extracted from an event. */
export interface LeadFields {
  /** Standardized numeric value/score (finite, >= 0); null when absent/malformed. */
  lead_value: number | null;
  /** Structured listing object (JSON column); null unless a plain object. */
  listing: unknown | null;
  /** Structured vehicle attributes (JSON column); null unless a plain object. */
  vehicle: unknown | null;
}

/**
 * Coerce a lead value to a finite, non-negative number, or null. Accepts a
 * number or a numeric string (`"5000"`, the GET-beacon form); trims strings and
 * rejects the empty string. Anything non-finite, negative, non-coercible, or of
 * another type (boolean / array / object) becomes null. Never throws.
 */
export function coerceLeadValue(v: unknown): number | null {
  let n: number;
  if (typeof v === "number") {
    n = v;
  } else if (typeof v === "string") {
    const trimmed = v.trim();
    if (trimmed.length === 0) return null;
    n = Number(trimmed);
  } else {
    // boolean / array / object / null / undefined — never coerced.
    return null;
  }
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * Pass a value through only when it is a plain object (mirrors the `raw_payload`
 * / `http_headers` JSON columns). Arrays, scalars, null and undefined become
 * null. On the GET beacon the `qs` parser reconstructs `listing[id]=…` into a
 * plain object, so the query fallback is accepted too.
 */
function passObject(v: unknown): unknown | null {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) return v;
  return null;
}

/**
 * Extract the three commerce/intent fields from a request. Reads the body first
 * and falls back to the query string per-field, so the GET beacon can populate
 * them (`lead_value=5000`, `listing[id]=…&vehicle[make]=…`). A non-object body /
 * absent field yields null for that column — all three default null so pre-v10
 * payloads are unaffected. Never throws.
 */
export function extractLeadFields(
  body: unknown,
  query?: Record<string, unknown>,
): LeadFields {
  const bodyObj =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const q = query ?? {};
  // Body wins when it carries the key; else fall back to the query string.
  const pick = (key: string): unknown => {
    const fromBody = bodyObj[key];
    return fromBody !== undefined ? fromBody : q[key];
  };

  return {
    lead_value: coerceLeadValue(pick("lead_value")),
    listing: passObject(pick("listing")),
    vehicle: passObject(pick("vehicle")),
  };
}
