import { COOKIE_TI_OPTOUT } from "./identity.js";

/**
 * Consent resolution core for the collector. Pure and framework-agnostic
 * (mirrors `identity.ts` / `hashing.ts` / `envelope.ts`): no HTTP, no clock,
 * no I/O. Given the request's cookies, headers and an explicit payload signal it
 * decides whether tracking is permitted and which join keys may be emitted.
 *
 * EPIC A–C mint identity cookies, hash lead PII and compute `device_fp`
 * UNCONDITIONALLY — consent was punted to the tenant. This module closes that
 * gap by producing a single {@link ConsentDecision} the collect route gates on.
 *
 * Precedence (most-authoritative first):
 *   1. `ti_optout` cookie      — a durable, user-set right-to-object (ePrivacy).
 *   2. `Sec-GPC: 1`            — Global Privacy Control (legally the weightiest
 *                                browser signal; honored before DNT).
 *   3. `DNT: 1`                — legacy Do-Not-Track.
 *   4. explicit payload signal — the tenant's `consent` field / `fgp('consent')`.
 *   5. configured default      — `FGP_DEFAULT_CONSENT` (policy choice).
 *
 * GPC/DNT honoring is overridable (`honorDntGpc`) so an operator can opt out of
 * silently under-collecting; the default is ON. Redaction of raw PII is handled
 * UNCONDITIONALLY elsewhere (`hashLeadPii`) — denial only nulls the hash columns,
 * it never lets raw PII reach `raw_payload`.
 */

export type ConsentState = "granted" | "denied";

export interface ConsentDecision {
  /** The resolved consent state. */
  state: ConsentState;
  /** Mint/read identity cookies + emit `device_fp`. True only when granted. */
  allowIdentity: boolean;
  /** Emit the email/phone HMAC columns. True only when granted. */
  allowPiiHash: boolean;
  /** The durable `ti_optout` cookie is present — a right-to-object opt-out. */
  optedOut: boolean;
  /** Which signal decided the outcome (audit / debugging). */
  reason: "optout" | "gpc" | "dnt" | "payload" | "default";
}

export interface ResolveConsentInput {
  /** Parsed request cookies (see `parseCookies`). */
  cookies?: Record<string, string>;
  /** Request headers (lower-cased keys, Node style). */
  headers?: Record<string, string | string[] | undefined>;
  /** Explicit consent signal from the body/query `consent` field. */
  signal?: unknown;
  /** Honor `Sec-GPC` / `DNT` headers. Default true. */
  honorDntGpc?: boolean;
  /** Fallback state when nothing else decides. Default `"granted"`. */
  defaultState?: ConsentState;
}

/** GPC / DNT request header names (Node lower-cases header keys). */
const GPC_HEADER = "sec-gpc";
const DNT_HEADER = "dnt";

/** Collapse a possibly-array header value to its first string. */
function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Recognized affirmative / negative spellings for the explicit signal. */
const GRANTED_TOKENS = new Set([
  "granted",
  "grant",
  "allow",
  "allowed",
  "true",
  "1",
  "yes",
  "on",
  "optin",
  "opt-in",
]);
const DENIED_TOKENS = new Set([
  "denied",
  "deny",
  "disallow",
  "false",
  "0",
  "no",
  "off",
  "optout",
  "opt-out",
]);

/**
 * Normalize an arbitrary explicit consent signal to a state, or `null` when it
 * is absent / unrecognized (so the caller falls through to the default). Never
 * throws — malformed input fails safe to `null`. Accepts booleans, the common
 * string spellings, and an object carrying `state`/`consent` or browser
 * `gpc`/`dnt` fields (the shape the client pixel sends).
 */
export function normalizeSignal(signal: unknown): ConsentState | null {
  if (signal === null || signal === undefined) return null;
  if (typeof signal === "boolean") return signal ? "granted" : "denied";
  if (typeof signal === "string") {
    const s = signal.trim().toLowerCase();
    if (GRANTED_TOKENS.has(s)) return "granted";
    if (DENIED_TOKENS.has(s)) return "denied";
    return null;
  }
  if (typeof signal === "object" && !Array.isArray(signal)) {
    const o = signal as Record<string, unknown>;
    const explicit = normalizeSignal(o.state ?? o.consent ?? o.status);
    if (explicit) return explicit;
    // A browser objection nested in the object (client pixel fallback) denies.
    if (o.gpc === true || o.gpc === "true" || o.gpc === "1") return "denied";
    if (o.dnt === "1" || o.dnt === true) return "denied";
    return null;
  }
  return null;
}

/**
 * Resolve the consent decision for a request. Pure — deterministic for a fixed
 * input and side-effect free. See the module doc for the precedence order.
 */
export function resolveConsent(input: ResolveConsentInput = {}): ConsentDecision {
  const cookies = input.cookies ?? {};
  const headers = input.headers ?? {};
  const honorDntGpc = input.honorDntGpc ?? true;
  const defaultState: ConsentState = input.defaultState ?? "granted";

  const decide = (
    state: ConsentState,
    reason: ConsentDecision["reason"],
    optedOut = false,
  ): ConsentDecision => ({
    state,
    allowIdentity: state === "granted",
    allowPiiHash: state === "granted",
    optedOut,
    reason,
  });

  // 1. Durable opt-out cookie — most authoritative, a persisted right-to-object.
  const optout = cookies[COOKIE_TI_OPTOUT];
  if (optout !== undefined && optout !== "") {
    return decide("denied", "optout", true);
  }

  // 2/3. Browser privacy signals. GPC is honored before DNT (legally weightier).
  //      Only an explicit "1" objects; "0"/absent is not affirmative consent, so
  //      it falls through rather than granting.
  if (honorDntGpc) {
    if (firstHeader(headers[GPC_HEADER]) === "1") return decide("denied", "gpc");
    if (firstHeader(headers[DNT_HEADER]) === "1") return decide("denied", "dnt");
  }

  // 4. Explicit payload/query consent signal.
  const signal = normalizeSignal(input.signal);
  if (signal) return decide(signal, "payload");

  // 5. Configured default policy.
  return decide(defaultState, "default");
}

/**
 * Pull the explicit consent signal from a request. The POST body carries it
 * under `consent`; the GET beacon rides it in the query. The body wins when
 * both are present. Returns `undefined` when neither has it.
 */
export function readConsentSignal(
  body: unknown,
  query?: Record<string, unknown>,
): unknown {
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    const fromBody = (body as Record<string, unknown>).consent;
    if (fromBody !== undefined) return fromBody;
  }
  return query ? query.consent : undefined;
}
