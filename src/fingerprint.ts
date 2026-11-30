import { hmacHex } from "./hashing.js";

/**
 * Device-fingerprint core for the collector. Pure and framework-agnostic
 * (mirrors `hashing.ts` / `identity.ts`): no env, no clock, no network.
 *
 * The browser pixel gathers a bag of stable, permission-free device signals
 * (language, timezone, screen geometry, …) and sends them under a dedicated
 * `fp` key. This module turns that bag into a single **peppered, non-reversible**
 * join key (`device_fp`) and never stores the raw signals as an identity string.
 *
 * Policy mirrors lead-PII hashing exactly:
 *   - Keyed HMAC-SHA256 with the server-side pepper — an unpeppered hash of a
 *     low-entropy signal bag would be trivially reversible, so it is FAIL-CLOSED:
 *     with no pepper we emit `null` rather than a reversible digest.
 *   - The `device_fp` is a WEAK / FALLBACK key (for cookie-blocked browsers),
 *     never a hard identity — the signals drift as browsers upgrade and monitors
 *     move, so treat collisions/misses as expected.
 */

/** The request key carrying the fingerprint component block (body or query). */
export const FP_PAYLOAD_KEY = "fp";

/**
 * Whitelisted fingerprint component keys. Anything outside this set is ignored,
 * so a tenant cannot smuggle arbitrary high-entropy data into the join key. The
 * client emits exactly these keys (see `client/src/fingerprint.ts`).
 */
export const FP_COMPONENT_KEYS = [
  // coarse signals (mirrors the client catalog's "coarse" tier)
  "language",
  "languages",
  "platform",
  "timezone",
  "screenWidth",
  "screenHeight",
  "screenAvailWidth",
  "screenAvailHeight",
  "colorDepth",
  "pixelRatio",
  "hardwareConcurrency",
  "deviceMemory",
  "maxTouchPoints",
  "cookieEnabled",
  "vendor",
  "colorScheme",
  "reducedMotion",
  "screenOrientation",
  // advanced, high-entropy signals (mirrors the client catalog's "advanced" tier)
  "canvas",
  "webglVendor",
  "webglRenderer",
  "audio",
  "fonts",
] as const;

/**
 * High-entropy, privacy-sensitive components. They contribute to `device_fp`
 * (when opted in) but are stripped from `raw_payload` — a canvas/webgl/audio/font
 * dump is large and the most fragile/sensitive signal, so only the peppered HMAC
 * keeps it (bounding row size and avoiding a raw fingerprint dump in the
 * warehouse). Mirrors the client catalog's advanced tier (`ADVANCED_SIGNAL_KEYS`).
 */
export const FP_ADVANCED_KEYS: readonly string[] = [
  "canvas",
  "webglVendor",
  "webglRenderer",
  "audio",
  "fonts",
];

/** Whitelist as a set, sorted once for a stable, key-order-independent canon. */
const FP_KEYS_SORTED = [...FP_COMPONENT_KEYS].sort();

/** Coerce a single component to a stable string. Arrays join deterministically
 *  (already-ordered by the client), everything else via `String()`. */
function coerceComponent(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => String(v)).join(",");
  return String(value);
}

/**
 * Build a canonical, **key-order-independent** string from a component bag.
 *
 * Only whitelisted keys are considered, in sorted order, so `{b,a}` and `{a,b}`
 * hash identically. Each present, non-empty value is trimmed and coerced to a
 * string and rendered as `key=value`, joined by `&`. Returns `null` for an
 * absent/empty/non-object bag so the caller can fail-closed.
 */
export function canonicalizeFingerprint(components: unknown): string | null {
  if (
    components === null ||
    typeof components !== "object" ||
    Array.isArray(components)
  ) {
    return null;
  }
  const obj = components as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of FP_KEYS_SORTED) {
    const raw = obj[key];
    if (raw === null || raw === undefined) continue;
    const value = coerceComponent(raw).trim();
    if (value.length === 0) continue;
    parts.push(`${key}=${value}`);
  }
  return parts.length > 0 ? parts.join("&") : null;
}

/**
 * HMAC-SHA256 (hex) of the canonical component string keyed by the pepper.
 * Fail-closed: `null` when the bag canonicalizes to empty OR the pepper is
 * absent/empty (an unpeppered digest of low-entropy signals is reversible).
 */
export function hashFingerprint(
  components: unknown,
  pepper: string | undefined,
): string | null {
  const canonical = canonicalizeFingerprint(components);
  if (canonical === null) return null;
  const hasPepper = typeof pepper === "string" && pepper.length > 0;
  return hasPepper ? hmacHex(canonical, pepper) : null;
}

/**
 * Read the fingerprint component bag from a request. The POST body carries it
 * under {@link FP_PAYLOAD_KEY}; the GET `<img>` beacon rides it in the query
 * (express's `qs` parser turns `fp[language]=en` back into a nested object).
 * The body wins when both are present. Returns `undefined` when neither has it.
 */
export function readFingerprintComponents(
  body: unknown,
  query?: Record<string, unknown>,
): unknown {
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    const fromBody = (body as Record<string, unknown>)[FP_PAYLOAD_KEY];
    if (fromBody !== undefined) return fromBody;
  }
  return query ? query[FP_PAYLOAD_KEY] : undefined;
}

/**
 * Return a copy of `body` with the {@link FP_ADVANCED_KEYS} removed from its
 * `fp` block, so the high-entropy canvas/webgl signals never reach
 * `raw_payload` (only the peppered `device_fp` retains them). Coarse signals
 * are kept — they are individually non-identifying and useful for debugging.
 * The original `body` is never mutated; non-object bodies pass through as-is.
 */
export function stripAdvancedFingerprint(body: unknown): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return body;
  }
  const obj = body as Record<string, unknown>;
  const fp = obj[FP_PAYLOAD_KEY];
  if (fp === null || typeof fp !== "object" || Array.isArray(fp)) {
    return body;
  }
  const fpObj = fp as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fpObj)) {
    if (FP_ADVANCED_KEYS.includes(key)) continue;
    cleaned[key] = value;
  }
  return { ...obj, [FP_PAYLOAD_KEY]: cleaned };
}
