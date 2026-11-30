import { randomUUID } from "node:crypto";
import { truncateIp } from "./validation.js";
import { extractLeadFields } from "./leadfields.js";

/**
 * The flat message envelope published to Pub/Sub. Its top-level keys map 1:1
 * onto the `raw_pixel_events` BigQuery columns (see
 * infra/terraform/schemas/raw_pixel_events.json) because the BigQuery
 * subscription uses `use_table_schema=true` + `drop_unknown_fields=true`.
 *
 * REQUIRED columns (`event_id`, `received_at`, `raw_payload`) must ALWAYS be
 * populated — a missing REQUIRED column dead-letters the row.
 */
export interface Envelope {
  /** Dedupe key — gateway-assigned UUID v4. REQUIRED. */
  event_id: string;
  /** Gateway ingestion time (RFC 3339 / ISO 8601). REQUIRED, partition column. */
  received_at: string;
  /** Client-reported event time, when present. */
  event_timestamp: string | null;
  /** Event name / type, when present. */
  event_name: string | null;
  /** Tenant pixel identifier, when present. */
  pixel_id: string | null;
  /** Tenant account identifier, when present. */
  account_id: string | null;
  /** First hop of X-Forwarded-For (service sits behind the LB). */
  source_ip: string | null;
  /** User-Agent header. */
  user_agent: string | null;
  /** Untransformed request body, as a JSON value. REQUIRED. */
  raw_payload: unknown;
  /** Captured request headers, as a JSON value. */
  http_headers: Record<string, unknown>;
  /** Name/version of the ingesting pipeline. */
  ingest_pipeline: string;
  /** Schema version of the envelope. */
  schema_version: number;
  /** Durable per-browser user id (`ti_uid` cookie), when resolved. */
  ti_uid: string | null;
  /** Durable cross-property/global id (`ti_global` cookie), when resolved. */
  ti_global: string | null;
  /** Session id (`ti_sess` cookie), when resolved. */
  ti_sess: string | null;
  /** Peppered HMAC-SHA256 of the normalized lead email; null when absent/un-peppered. */
  email_sha256: string | null;
  /** Peppered HMAC-SHA256 of the normalized lead phone; null when absent/un-peppered. */
  phone_sha256: string | null;
  /** Peppered HMAC-SHA256 of the canonical device-fingerprint signals; a weak
   *  fallback join key, null when absent/un-peppered. */
  device_fp: string | null;
  /** Derived confidence [0,1] of the fingerprint's discriminating power (see
   *  `scoreFingerprint`); the cookieless re-link gate. Null exactly when
   *  `device_fp` is null (no score exists without a print). */
  device_fp_confidence: number | null;
  /** The Apple/Safari anti-fingerprinting guard fired: confidence was capped and
   *  re-link disabled so distinct Apple devices don't false-merge. Null exactly
   *  when `device_fp` is null. */
  device_fp_ios_guarded: boolean | null;
  /** Whether tracking was permitted for this event (the consent gate). When
   *  false the identity/PII/`device_fp` columns are null and the identity-
   *  resolution view excludes the row. Defaults true (backward-compatible). */
  tracking_allowed: boolean;
  /** Resolved consent state (`"granted"`/`"denied"`), when a decision was made;
   *  null when unresolved. */
  consent_state: string | null;
  /** Which signal decided consent (`"optout"|"gpc"|"dnt"|"payload"|"default"`) —
   *  audit-only provenance for DSAR ("prove *why* tracking was denied"). Never a
   *  gate: `tracking_allowed` stays the enforcement boolean. Null when unresolved
   *  (pre-v8 rows). */
  consent_reason: string | null;
  /** Previous intra-session page URL, reconstructed server-side from the
   *  `ti_page` first-party cookie (see `resolvePrevPage`); null when unknown. */
  prev_page_url: string | null;
  /** Observe-only bot/abuse flag stamped at ingest (see `classifyBot`).
   *  OPERATIONAL METADATA, not identity/PII — computed and stored regardless of
   *  consent and never nulled on a denied hit. Defaults false. Enforcement (row
   *  exclusion) happens downstream in `identity_map`, never in the hot path. */
  bot_flag: boolean;
  /** Categorical provenance token for why `bot_flag` was set
   *  (`ua:crawler|ua:automation|ua:empty|fp:headless`); null when not a bot or
   *  the classifier is disabled. A BOUNDED enum — never the raw User-Agent. */
  bot_reason: string | null;
  /** Standardized numeric value/score of the event (FGP-33) — the SUM/AVG rollup
   *  input. Commerce/intent metadata, NOT identity/PII, so it is stamped even on
   *  a denied hit. Null when absent/malformed and on pre-v10 rows. */
  lead_value: number | null;
  /** Structured listing object as sent (id/price/url/…), a JSON-typed column
   *  like `raw_payload` (FGP-33). Null unless a plain object; null on pre-v10
   *  rows. Not consent-gated (describes the product, not the person). */
  listing: unknown | null;
  /** Structured vehicle attributes as sent (make/model/year/vin/…), a JSON-typed
   *  column like `raw_payload` (FGP-33). Null unless a plain object; null on
   *  pre-v10 rows. Not consent-gated (describes the product, not the person). */
  vehicle: unknown | null;
}

/** Inputs for {@link buildEnvelope}, decoupled from any HTTP framework. */
export interface EnvelopeInput {
  /** Parsed JSON request body. Callers hashing lead PII pass the redacted copy
   *  (see `hashLeadPii`) so raw email/phone never reach `raw_payload`. */
  body: unknown;
  /** Parsed query string parameters. */
  query?: Record<string, unknown>;
  /** Request headers (lower-cased keys, Node style). */
  headers?: Record<string, string | string[] | undefined>;
  /** Ingestion time; injectable for deterministic tests. */
  now?: Date;
  /** Event id; the route resolves it (client-honored UUID v4 or minted, see
   *  `resolveEventId`), and tests inject a fixed value. */
  eventId?: string;
  /** Server-reconstructed previous page URL (see `resolvePrevPage`); the route
   *  passes it in so `buildEnvelope` stays pure. */
  prevPageUrl?: string | null;
  /** Resolved first-party identity cookie ids (see `resolveIdentity`). */
  identity?: {
    ti_uid?: string | null;
    ti_global?: string | null;
    ti_sess?: string | null;
  };
  /** Pre-computed lead-PII hashes (see `hashLeadPii`). `buildEnvelope` stays
   *  pepper-free and pure — hashing happens in the route, symmetric with the
   *  identity design where the route resolves cookies. */
  hashedPii?: {
    email_sha256?: string | null;
    phone_sha256?: string | null;
  };
  /** Pre-computed device fingerprint (see `hashFingerprint`). Like `hashedPii`,
   *  it is computed in the route so `buildEnvelope` stays pepper-free/pure. */
  deviceFp?: string | null;
  /** Pre-computed fingerprint score (see `scoreFingerprint`). The route MUST
   *  pass this iff `deviceFp` is non-null, preserving the "a score exists iff
   *  `device_fp` exists" consent invariant; only `confidence`/`iosGuarded` are
   *  read. Absent/null ⇒ both score columns default null. */
  deviceFpScore?: {
    confidence: number;
    iosGuarded: boolean;
  } | null;
  /** Resolved consent decision (see `resolveConsent`). Absent ⇒ tracking is
   *  allowed and the state is unrecorded (backward-compatible default). */
  consent?: {
    trackingAllowed?: boolean;
    state?: string | null;
    /** Which signal decided the outcome (`ConsentDecision.reason`); audit-only
     *  provenance. Absent/null ⇒ the `consent_reason` column defaults null. */
    reason?: string | null;
  };
  /** Privacy-truncate `source_ip` (IPv4 `/24`, IPv6 `/48`; see `truncateIp`).
   *  Defaults ON — truncation is unconditional privacy-by-design; pass `false`
   *  only to test the raw first-hop extraction. */
  truncateSourceIp?: boolean;
  /** Observe-only bot verdict (see `classifyBot`). OPERATIONAL METADATA, not
   *  identity — computed regardless of consent and NOT nulled on a denied hit
   *  (mirrors `consent`). Absent ⇒ `bot_flag` defaults false, `bot_reason` null. */
  bot?: {
    /** Whether the request looks like a bot / automation client. */
    flag?: boolean;
    /** Categorical provenance token (never the raw UA). Absent/null ⇒ column
     *  defaults null. */
    reason?: string | null;
  };
}

export const INGEST_PIPELINE = "fgp-collector/skeleton";
export const SCHEMA_VERSION = 10;

/** Collapse a possibly-array header value to its first string. */
function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** First non-empty scalar coerced to a string, else null. */
function pickString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
  }
  return null;
}

/**
 * Pure request -> envelope mapping. No network, no side effects, no clock or
 * randomness unless the caller omits `now`/`eventId` (defaults let the real
 * request path stay terse while tests inject fixed values).
 */
export function buildEnvelope(input: EnvelopeInput): Envelope {
  const headers = input.headers ?? {};
  const query = input.query ?? {};
  const body = input.body;

  // Only object bodies contribute named fields; arrays/scalars still flow
  // through verbatim as raw_payload.
  const bodyObj =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};

  const forwardedFor = firstHeader(headers["x-forwarded-for"]);
  const firstHop = forwardedFor ? forwardedFor.split(",")[0].trim() : null;
  // Unconditional privacy: truncate the derived IP by default (IPv4 /24, IPv6
  // /48). Toggle off only for tests exercising the raw first-hop extraction.
  const sourceIp =
    (input.truncateSourceIp ?? true)
      ? truncateIp(firstHop)
      : firstHop && firstHop.length > 0
        ? firstHop
        : null;

  // Commerce/intent fields (FGP-33). Body first, GET query as the fallback.
  // NOT consent-gated — they describe the page/product, not the person.
  const leadFields = extractLeadFields(body, query);

  return {
    event_id: input.eventId ?? randomUUID(),
    received_at: (input.now ?? new Date()).toISOString(),
    event_timestamp: pickString(bodyObj.event_timestamp, query.event_timestamp),
    event_name: pickString(bodyObj.event_name, query.event_name),
    pixel_id: pickString(bodyObj.pixel_id, query.pixel_id),
    account_id: pickString(bodyObj.account_id, query.account_id),
    source_ip: sourceIp,
    user_agent: firstHeader(headers["user-agent"]) ?? null,
    // raw_payload is REQUIRED and JSON-typed: never null. An empty/absent body
    // degrades to {} rather than dead-lettering the row.
    raw_payload: body ?? {},
    http_headers: headers,
    ingest_pipeline: INGEST_PIPELINE,
    schema_version: SCHEMA_VERSION,
    ti_uid: input.identity?.ti_uid ?? null,
    ti_global: input.identity?.ti_global ?? null,
    ti_sess: input.identity?.ti_sess ?? null,
    email_sha256: input.hashedPii?.email_sha256 ?? null,
    phone_sha256: input.hashedPii?.phone_sha256 ?? null,
    device_fp: input.deviceFp ?? null,
    device_fp_confidence: input.deviceFpScore?.confidence ?? null,
    device_fp_ios_guarded: input.deviceFpScore?.iosGuarded ?? null,
    tracking_allowed: input.consent?.trackingAllowed ?? true,
    consent_state: input.consent?.state ?? null,
    consent_reason: input.consent?.reason ?? null,
    prev_page_url: input.prevPageUrl ?? null,
    // Operational metadata — NOT consent-gated (stamped even on a denied hit).
    bot_flag: input.bot?.flag ?? false,
    // `none` is the classifier's not-a-bot token; the column is null when not a
    // bot (see warehouse/ddl/raw_pixel_events.sql), so never persist "none".
    bot_reason:
      input.bot?.reason && input.bot.reason !== "none" ? input.bot.reason : null,
    // Commerce/intent metadata — NOT consent-gated (product context, not PII).
    lead_value: leadFields.lead_value,
    listing: leadFields.listing,
    vehicle: leadFields.vehicle,
  };
}
