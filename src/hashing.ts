import { createHmac } from "node:crypto";

/**
 * Lead-PII hashing core for the collector. Pure and framework-agnostic
 * (mirrors `identity.ts` / `envelope.ts`): no env, no clock, no randomness.
 *
 * The raw request body flows into `raw_payload` verbatim, so any lead PII in
 * it (email, phone) would otherwise land in the warehouse unhashed. This module
 * (a) produces keyed HMAC-SHA256 digests for the canonical email/phone fields
 * and (b) returns a redacted deep copy of the body with every PII value removed
 * so the raw value never reaches `raw_payload`.
 *
 * Keyed hash = HMAC-SHA256 with a server-side pepper as the key. An unpeppered
 * hash of an email/phone is trivially reversible via precomputed tables, so the
 * policy is FAIL-CLOSED: with no pepper we still redact the raw PII but emit
 * `null` for the `*_sha256` columns rather than a reversible digest.
 */

/**
 * Case-insensitive key names treated as lead PII. The first entry in each list
 * is the canonical name. This is the documented, extensible contract: PII under
 * a non-standard key still lands raw, so add new aliases here as they appear.
 */
export const PII_KEYS = {
  email: ["email", "email_address"],
  phone: ["phone", "phone_number", "tel"],
} as const;

type PiiKind = keyof typeof PII_KEYS;

/** Lowercased key name -> PII kind, built once from {@link PII_KEYS}. */
const PII_KIND_BY_KEY: Record<string, PiiKind> = {};
for (const kind of Object.keys(PII_KEYS) as PiiKind[]) {
  for (const key of PII_KEYS[kind]) {
    PII_KIND_BY_KEY[key.toLowerCase()] = kind;
  }
}

/**
 * Normalize an email for a stable, deterministic join key: coerce to string,
 * trim, lower-case. No gmail dot/plus-tag stripping (opinionated, omitted for
 * v1). Returns null for an empty/absent value.
 */
export function normalizeEmail(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toLowerCase();
  return s.length > 0 ? s : null;
}

/**
 * Normalize a phone number: coerce to string, strip every non-digit character
 * but preserve a single leading `+` (E.164-ish). Returns null when no digits
 * remain. A numeric phone value is coerced via `String()` first.
 */
export function normalizePhone(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  const hasPlus = s.startsWith("+");
  const digits = s.replace(/\D/g, "");
  if (digits.length === 0) return null;
  return hasPlus ? `+${digits}` : digits;
}

/** HMAC-SHA256 of a normalized value keyed by the pepper, hex-encoded. */
export function hmacHex(normalized: string, pepper: string): string {
  return createHmac("sha256", pepper).update(normalized, "utf8").digest("hex");
}

/** The two dedicated hashed-PII columns; null when absent or un-peppered. */
export interface HashedPii {
  email_sha256: string | null;
  phone_sha256: string | null;
}

/**
 * Hash the canonical lead PII and return a redacted deep copy of the body.
 *
 * Recursively walks `body`; any key matching {@link PII_KEYS} (case-insensitive,
 * at any depth — PII can be nested) is dropped from the returned copy so the raw
 * value never reaches `raw_payload`. The first top-level email/phone occurrence
 * additionally feeds the dedicated `email_sha256` / `phone_sha256` columns.
 *
 * The original `body` is never mutated — the redacted payload is a fresh copy.
 * Fail-closed: with an absent/empty `pepper` the redaction still happens but the
 * hashes are `null` (an unpeppered hash would be reversible).
 */
export function hashLeadPii(
  body: unknown,
  pepper: string | undefined,
): { hashes: HashedPii; redactedPayload: unknown } {
  let emailRaw: unknown;
  let phoneRaw: unknown;
  let emailSeen = false;
  let phoneSeen = false;

  const redact = (value: unknown, topLevel: boolean): unknown => {
    if (Array.isArray(value)) {
      return value.map((item) => redact(item, false));
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        const kind = PII_KIND_BY_KEY[key.toLowerCase()];
        if (kind) {
          // Capture the first top-level occurrence per kind for the dedicated
          // hash columns, then drop the key entirely from the returned copy.
          if (topLevel) {
            if (kind === "email" && !emailSeen) {
              emailRaw = val;
              emailSeen = true;
            } else if (kind === "phone" && !phoneSeen) {
              phoneRaw = val;
              phoneSeen = true;
            }
          }
          continue;
        }
        out[key] = redact(val, false);
      }
      return out;
    }
    return value;
  };

  const redactedPayload = redact(body, true);

  const hasPepper = typeof pepper === "string" && pepper.length > 0;
  const email = normalizeEmail(emailRaw);
  const phone = normalizePhone(phoneRaw);

  const hashes: HashedPii = {
    email_sha256: hasPepper && email ? hmacHex(email, pepper) : null,
    phone_sha256: hasPepper && phone ? hmacHex(phone, pepper) : null,
  };

  return { hashes, redactedPayload };
}
