/**
 * Content validation & sanitization for the collector (FGP-11). Pure and
 * framework-agnostic (mirrors `hashing.ts` / `identity.ts` / `fingerprint.ts`):
 * no env, no clock, no network, and — critically — **nothing here ever throws**.
 * A malformed value fails safe to `null`/dropped rather than surfacing a 500 on
 * the host page.
 *
 * Two tiers, honoring "never lose data silently":
 *   - SOFT (sanitize + keep): a bad URL scheme/host is nulled; an odd/over-long
 *     `event_name` is coerced to a bounded slug. The event still lands in
 *     `raw_pixel_events`.
 *   - HARD (dead-letter): only when a value cannot be salvaged under a
 *     *configured strict policy* (e.g. `event_name` not in a configured
 *     allowlist). The default config (no allowlist) keeps today's accept-and-
 *     sanitize behavior — backward-compatible, opt-in strict.
 *
 * Validation runs on the **already-redacted** payload so no raw PII is ever
 * re-introduced or serialized into a dead-letter record.
 */
import { URL } from "node:url";

/** Default URL schemes permitted by {@link sanitizeUrl} (deny-by-default). */
export const DEFAULT_URL_SCHEMES: readonly string[] = ["http", "https"];

/** Default `event_name` slug length cap — bounds warehouse cardinality. */
export const DEFAULT_EVENT_NAME_MAX_LENGTH = 64;

/**
 * Known URL-bearing keys walked by {@link sanitizeUrlFields}. Kept small and
 * explicit — a tenant cannot smuggle an un-sanitized URL through an arbitrary
 * key, and we never recurse the whole payload.
 */
export const URL_FIELD_KEYS: readonly string[] = [
  "url",
  "page_url",
  "href",
  "referrer",
  "referer",
];

// ---------------------------------------------------------------------------
// IP truncation (unconditional privacy-by-design; see envelope.ts)
// ---------------------------------------------------------------------------

/** Parse a dotted-quad IPv4 into four octets, or null when malformed. */
function parseIpv4Octets(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    // Digits only, 1-3 chars, value 0-255. Rejects "", "0x1", "999", "1.".
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

/**
 * Parse an IPv6 string into its 8 16-bit groups, or null when malformed.
 * Handles `::` zero-compression, an embedded trailing IPv4, and a `%zone` id
 * (stripped). Fails safe to null on anything it cannot fully account for.
 */
function parseIpv6Groups(value: string): number[] | null {
  // Drop a zone id ("fe80::1%eth0") — irrelevant to the network prefix.
  let s = value;
  const pct = s.indexOf("%");
  if (pct !== -1) s = s.slice(0, pct);
  if (!s.includes(":")) return null;

  // An embedded trailing IPv4 ("::ffff:192.0.2.1") maps to two hex groups.
  let ipv4Tail: number[] | null = null;
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    ipv4Tail = [
      (octets[0] << 8) | octets[1],
      (octets[2] << 8) | octets[3],
    ];
    // Substitute two placeholder groups so the structural parse below sees 8.
    s = s.slice(0, lastColon + 1) + "0:0";
  }

  const halves = s.split("::");
  if (halves.length > 2) return null; // at most one "::"

  const parseChunk = (chunk: string): number[] | null => {
    if (chunk === "") return [];
    const groups: number[] = [];
    for (const h of chunk.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(h)) return null;
      groups.push(parseInt(h, 16));
    }
    return groups;
  };

  let groups: number[];
  if (halves.length === 2) {
    const left = parseChunk(halves[0]);
    const right = parseChunk(halves[1]);
    if (left === null || right === null) return null;
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null; // "::" must stand for >= 1 zero group
    groups = [...left, ...new Array<number>(fill).fill(0), ...right];
  } else {
    const all = parseChunk(halves[0]);
    if (all === null) return null;
    groups = all;
  }

  if (groups.length !== 8) return null;

  if (ipv4Tail) {
    groups[6] = ipv4Tail[0];
    groups[7] = ipv4Tail[1];
  }
  return groups;
}

/**
 * Privacy-truncate a source IP so a full address is never stored:
 *   - IPv4 → zero the last octet (`/24`): `198.51.100.9` → `198.51.100.0`.
 *   - IPv6 → keep the first 48 bits (`/48`), zero the rest: `2001:db8:85a3::…`
 *     → `2001:db8:85a3::`.
 *   - malformed / absent → `null`.
 *
 * Never throws. Truncation weakens `source_ip` as a signal — a documented
 * privacy-by-design tradeoff.
 */
export function truncateIp(ip: string | null | undefined): string | null {
  if (typeof ip !== "string") return null;
  const trimmed = ip.trim();
  if (trimmed.length === 0) return null;

  if (!trimmed.includes(":")) {
    const octets = parseIpv4Octets(trimmed);
    if (!octets) return null;
    return `${octets[0]}.${octets[1]}.${octets[2]}.0`;
  }

  const groups = parseIpv6Groups(trimmed);
  if (!groups) return null;
  const hex = (n: number): string => n.toString(16);
  return `${hex(groups[0])}:${hex(groups[1])}:${hex(groups[2])}::`;
}

// ---------------------------------------------------------------------------
// URL sanitization (deny-by-default)
// ---------------------------------------------------------------------------

/** Options for {@link sanitizeUrl} / {@link sanitizeUrlFields}. */
export interface SanitizeUrlOptions {
  /** Permitted schemes (case-insensitive). Defaults to {@link DEFAULT_URL_SCHEMES}. */
  allowedSchemes?: readonly string[];
  /** Optional host allowlist (case-insensitive, exact `hostname` match). Empty
   *  / absent ⇒ any host is allowed. */
  allowedHosts?: readonly string[];
}

/**
 * Parse `value` with the WHATWG `URL` parser and return a cleaned URL string,
 * or `null` when it is not a string, not parseable, uses a disallowed scheme
 * (blocks `javascript:` / `data:` / `file:` by default), or fails the optional
 * host allowlist. Embedded `user:pass@` credentials are always stripped. Never
 * throws.
 */
export function sanitizeUrl(
  value: unknown,
  opts: SanitizeUrlOptions = {},
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  const schemes = (opts.allowedSchemes ?? DEFAULT_URL_SCHEMES).map((s) =>
    s.toLowerCase(),
  );
  // `URL.protocol` carries the trailing ":", e.g. "https:".
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  if (!schemes.includes(scheme)) return null;

  // Strip embedded credentials — never persist `user:pass@host`.
  url.username = "";
  url.password = "";

  if (opts.allowedHosts && opts.allowedHosts.length > 0) {
    const hosts = opts.allowedHosts.map((h) => h.toLowerCase());
    if (!hosts.includes(url.hostname.toLowerCase())) return null;
  }

  return url.toString();
}

/**
 * Return a copy of `payload` with each known {@link URL_FIELD_KEYS} value run
 * through {@link sanitizeUrl}: a value that fails is nulled (dropped), a value
 * that passes is replaced with its cleaned (credential-stripped, normalized)
 * form. The original is never mutated; a non-object payload passes through
 * as-is (mirrors `stripAdvancedFingerprint`).
 */
export function sanitizeUrlFields(
  payload: unknown,
  opts: SanitizeUrlOptions = {},
): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const obj = payload as Record<string, unknown>;
  let changed = false;
  const cleaned: Record<string, unknown> = { ...obj };
  for (const key of URL_FIELD_KEYS) {
    if (!(key in obj)) continue;
    const raw = obj[key];
    if (raw === null || raw === undefined) continue;
    const safe = sanitizeUrl(raw, opts);
    if (safe !== raw) {
      cleaned[key] = safe; // sanitized value, or null when unsalvageable
      changed = true;
    }
  }
  return changed ? cleaned : payload;
}

// ---------------------------------------------------------------------------
// Enum / event-name validation
// ---------------------------------------------------------------------------

/** Result of an enum / event-name check: a sanitized value, or a hard-fail
 *  reason the caller dead-letters on. */
export type EnumResult =
  | { ok: true; value: string | null }
  | { ok: false; reason: string; detail: string };

/** Options for {@link validateEnum}. */
export interface ValidateEnumOptions {
  /** Field name used in the failure reason/detail (e.g. `"event_name"`). */
  field?: string;
}

/**
 * Validate a scalar against an allowlist. Empty `allowed` ⇒ accept-any (returns
 * the trimmed value, or null when absent/blank). A non-empty `allowed` is a
 * strict policy: a value outside the set (including an absent one) hard-fails.
 */
export function validateEnum(
  value: unknown,
  allowed: readonly string[],
  opts: ValidateEnumOptions = {},
): EnumResult {
  const field = opts.field ?? "value";
  const trimmed =
    typeof value === "string" && value.trim().length > 0
      ? value.trim()
      : null;

  if (allowed.length > 0) {
    if (trimmed === null || !allowed.includes(trimmed)) {
      return {
        ok: false,
        reason: `${field}_not_allowed`,
        detail: `${field} ${JSON.stringify(trimmed)} is not in the configured allowlist`,
      };
    }
  }
  return { ok: true, value: trimmed };
}

/** Options for {@link validateEventName}. */
export interface EventNameOptions {
  /** Strict allowlist; when non-empty a value outside it hard-fails. */
  allowed?: readonly string[];
  /** Slug length cap. Defaults to {@link DEFAULT_EVENT_NAME_MAX_LENGTH}. */
  maxLength?: number;
}

// Anything outside a conservative slug charset collapses to a single "_".
const EVENT_NAME_STRIP_RE = /[^a-zA-Z0-9._-]+/g;

/**
 * Coerce `name` to a bounded slug: trim, collapse disallowed characters to
 * `_`, cap the length. Returns null for a non-string or empty result.
 */
export function slugifyEventName(
  name: unknown,
  maxLength = DEFAULT_EVENT_NAME_MAX_LENGTH,
): string | null {
  if (typeof name !== "string") return null;
  const slug = name
    .trim()
    .replace(EVENT_NAME_STRIP_RE, "_")
    .slice(0, maxLength);
  return slug.length > 0 ? slug : null;
}

/**
 * Sanitize `event_name` to a bounded slug (SOFT). When a strict `allowed`
 * allowlist is configured, the resulting slug must be in the set or the event
 * hard-fails (HARD → dead-letter). Empty allowlist ⇒ always ok with the slug.
 */
export function validateEventName(
  name: unknown,
  opts: EventNameOptions = {},
): EnumResult {
  const slug = slugifyEventName(name, opts.maxLength);
  const allowed = opts.allowed ?? [];
  if (allowed.length > 0) {
    if (slug === null || !allowed.includes(slug)) {
      return {
        ok: false,
        reason: "event_name_not_allowed",
        detail: `event_name ${JSON.stringify(slug)} is not in the configured allowlist`,
      };
    }
  }
  return { ok: true, value: slug };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/** Validation policy threaded from config through the route. */
export interface ValidationOptions {
  /** Strict `event_name` allowlist; empty ⇒ sanitize-but-accept-any. */
  allowedEventNames?: readonly string[];
  /** `event_name` slug length cap. */
  eventNameMaxLength?: number;
  /** Permitted URL schemes. */
  urlAllowedSchemes?: readonly string[];
  /** Optional URL host allowlist. */
  urlAllowedHosts?: readonly string[];
}

/** Inputs for {@link validateEvent}. */
export interface ValidateEventInput {
  /** The already-redacted request payload (feeds `raw_payload`). */
  payload: unknown;
  /** The derived event name (see `buildEnvelope`), may be null. */
  eventName: string | null;
  /** Validation policy. Absent ⇒ sanitize-only, no hard failures. */
  options?: ValidationOptions;
}

/** Sanitized fields the route feeds back into the envelope on success. */
export interface CleanedEvent {
  /** URL-sanitized copy of the payload for `raw_payload`. */
  payload: unknown;
  /** Bounded / validated `event_name` for the envelope column. */
  eventName: string | null;
}

/** Result of {@link validateEvent}: cleaned fields, or a dead-letter reason. */
export type ValidateEventResult =
  | { ok: true; cleaned: CleanedEvent }
  | { ok: false; reason: string; detail: string };

/**
 * Orchestrate URL + enum + structural checks on a redacted event. Returns the
 * sanitized fields for the envelope (SOFT tier), or a machine-readable
 * reason/detail the route dead-letters on (HARD tier). Never throws.
 */
export function validateEvent(input: ValidateEventInput): ValidateEventResult {
  const options = input.options ?? {};

  const cleanedPayload = sanitizeUrlFields(input.payload, {
    allowedSchemes: options.urlAllowedSchemes,
    allowedHosts: options.urlAllowedHosts,
  });

  const nameResult = validateEventName(input.eventName, {
    allowed: options.allowedEventNames,
    maxLength: options.eventNameMaxLength,
  });
  if (!nameResult.ok) {
    return { ok: false, reason: nameResult.reason, detail: nameResult.detail };
  }

  return {
    ok: true,
    cleaned: { payload: cleanedPayload, eventName: nameResult.value },
  };
}
