import { randomUUID } from "node:crypto";

/**
 * First-party identity core for the collector. Pure and framework-agnostic:
 * given the request's parsed cookies it resolves the three identity ids and
 * returns any `Set-Cookie` lines to emit. No HTTP, no clock, no randomness
 * unless the caller omits `now`/`idFactory` (mirrors `buildEnvelope`).
 *
 * Cookie names:
 *   - `ti_uid`    — durable per-browser user id (long TTL, ~2 years).
 *   - `ti_global` — durable cross-property/global id (long TTL, ~2 years).
 *   - `ti_sess`   — session id (short sliding TTL, ~30 min).
 *
 * Core invariant — NEVER OVERWRITE: if a valid cookie is present, its value is
 * reused verbatim and no `Set-Cookie` is emitted for it. A fresh id is minted
 * (and a `Set-Cookie` emitted) only when the cookie is absent or malformed.
 * `ti_sess` is the one exception where an existing valid value is kept but its
 * expiry is refreshed each hit (sliding window) — its *value* is never changed.
 */

export const COOKIE_TI_UID = "ti_uid";
export const COOKIE_TI_GLOBAL = "ti_global";
export const COOKIE_TI_SESS = "ti_sess";
/** Durable opt-out marker — its presence denies tracking (see `consent.ts`). */
export const COOKIE_TI_OPTOUT = "ti_optout";

/** Durable id lifetime: ~2 years (in seconds). */
export const DURABLE_MAX_AGE = 63_072_000;
/** Session id lifetime: 30 minutes (in seconds), refreshed on each hit. */
export const SESSION_MAX_AGE = 1_800;

/**
 * Attributes shared by every identity cookie. The pixel is embedded cross-site
 * on tenant pages, so cookies must be sent in a third-party context:
 * `SameSite=None` (which requires `Secure`). `HttpOnly` is safe because only
 * the server reads these ids. `Domain` is intentionally unset (host-only on the
 * gateway domain) until a config var is introduced.
 */
export interface CookieOptions {
  maxAge: number;
  path?: string;
  sameSite?: "None" | "Lax" | "Strict";
  secure?: boolean;
  httpOnly?: boolean;
}

const SHARED_COOKIE_OPTS: Omit<CookieOptions, "maxAge"> = {
  path: "/",
  sameSite: "None",
  secure: true,
  httpOnly: true,
};

/**
 * The three resolved id values. Each is a UUID v4 string when minted or reused,
 * or `null` in read-only mode (`mint:false`) when no valid cookie was present —
 * the consent gate reuses existing ids for continuity but never mints new ones.
 */
export interface Identity {
  ti_uid: string | null;
  ti_global: string | null;
  ti_sess: string | null;
}

export interface ResolveIdentityInput {
  /** Parsed request cookies (see {@link parseCookies}). */
  cookies?: Record<string, string>;
  /** Current time; injectable for deterministic tests. Unused today but kept
   *  symmetrical with `buildEnvelope` and reserved for absolute-expiry logic. */
  now?: Date;
  /** UUID v4 factory; injectable for deterministic tests. */
  idFactory?: () => string;
  /**
   * Whether to mint fresh ids (and emit `Set-Cookie`) for absent/malformed
   * cookies. Default `true` (today's path). When `false` (tracking denied) a
   * valid existing cookie is reused verbatim for continuity, but nothing is
   * minted and NO `Set-Cookie` is emitted — including the `ti_sess` slide, so a
   * denied hit never refreshes the session window. Preserves never-overwrite.
   */
  mint?: boolean;
}

export interface ResolveIdentityResult {
  ids: Identity;
  /** One entry per cookie to emit — durable ids only when minted, `ti_sess`
   *  always (sliding refresh). Never comma-joined; pass as an array header. */
  setCookies: string[];
}

/** UUID v4 shape, used both to validate incoming cookies and mint fresh ids. */
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Reject junk/spoofed cookie values. Only well-formed UUID v4 strings are
 * trusted; anything else is treated as absent so a fresh id is minted rather
 * than letting arbitrary client input propagate into the warehouse as an id.
 */
export function isValidId(value: unknown): value is string {
  return typeof value === "string" && UUID_V4_RE.test(value);
}

/**
 * Minimal `Cookie:` header parser. Splits on `;` then the first `=`, trims
 * whitespace, URL-decodes the value, and is last-wins on duplicate keys.
 * Returns an empty object for an absent/empty header.
 */
export function parseCookies(
  header: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;

  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    let value = part.slice(eq + 1).trim();
    // Strip a single layer of surrounding double quotes, per RFC 6265.
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // Leave malformed percent-encoding verbatim rather than throwing.
    }
    out[name] = value; // last-wins
  }
  return out;
}

/** Serialize a single `Set-Cookie` header line. */
export function serializeCookie(
  name: string,
  value: string,
  opts: CookieOptions,
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (opts.path) parts.push(`Path=${opts.path}`);
  if (typeof opts.maxAge === "number") {
    parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  }
  if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
  if (opts.secure) parts.push("Secure");
  if (opts.httpOnly) parts.push("HttpOnly");
  return parts.join("; ");
}

/**
 * Resolve the three identity cookies. For each durable id: reuse if the
 * incoming cookie is a valid UUID v4, else mint a fresh id and queue a
 * `Set-Cookie`. `ti_sess` is reused-if-valid too, but always gets a
 * `Set-Cookie` to slide its expiry window forward.
 */
export function resolveIdentity(
  input: ResolveIdentityInput = {},
): ResolveIdentityResult {
  const cookies = input.cookies ?? {};
  const mintId = input.idFactory ?? randomUUID;
  const doMint = input.mint ?? true;
  const setCookies: string[] = [];

  // Durable id: reuse verbatim if valid; otherwise mint + Set-Cookie. Never
  // re-issue a Set-Cookie for an id that was already valid (never-overwrite).
  // In read-only mode (doMint=false) an absent/malformed cookie yields null and
  // NO Set-Cookie — tracking is denied so no new id is created.
  const resolveDurable = (name: string): string | null => {
    const existing = cookies[name];
    if (isValidId(existing)) return existing;
    if (!doMint) return null;
    const minted = mintId();
    setCookies.push(
      serializeCookie(name, minted, {
        ...SHARED_COOKIE_OPTS,
        maxAge: DURABLE_MAX_AGE,
      }),
    );
    return minted;
  };

  const ti_uid = resolveDurable(COOKIE_TI_UID);
  const ti_global = resolveDurable(COOKIE_TI_GLOBAL);

  // Session id: keep an existing valid value but always refresh its expiry
  // (sliding window). The value is preserved — only the Max-Age slides. In
  // read-only mode a valid value is reused but never minted or slid, so a denied
  // hit cannot accidentally push the session window forward.
  const existingSess = cookies[COOKIE_TI_SESS];
  let ti_sess: string | null;
  if (doMint) {
    ti_sess = isValidId(existingSess) ? existingSess : mintId();
    setCookies.push(
      serializeCookie(COOKIE_TI_SESS, ti_sess, {
        ...SHARED_COOKIE_OPTS,
        maxAge: SESSION_MAX_AGE,
      }),
    );
  } else {
    ti_sess = isValidId(existingSess) ? existingSess : null;
  }

  return { ids: { ti_uid, ti_global, ti_sess }, setCookies };
}

/**
 * `Set-Cookie` lines that expire all three identity cookies (`Max-Age=0`),
 * clearing any first-party ids the browser holds. Shares the cookie attributes
 * (`Path`, `SameSite=None`, `Secure`, `HttpOnly`) so the browser matches and
 * removes them. Used by the opt-out flow.
 */
export function expireIdentityCookies(): string[] {
  return [COOKIE_TI_UID, COOKIE_TI_GLOBAL, COOKIE_TI_SESS].map((name) =>
    serializeCookie(name, "", { ...SHARED_COOKIE_OPTS, maxAge: 0 }),
  );
}

/**
 * `Set-Cookie` lines for the opt-out flow: set the durable `ti_optout` marker
 * and expire the three identity cookies. A later request carrying `ti_optout`
 * resolves to `optedOut` in {@link resolveConsent}, so identity/PII/`device_fp`
 * stay suppressed for the lifetime of the marker.
 */
export function optOutCookies(): string[] {
  return [
    serializeCookie(COOKIE_TI_OPTOUT, "1", {
      ...SHARED_COOKIE_OPTS,
      maxAge: DURABLE_MAX_AGE,
    }),
    ...expireIdentityCookies(),
  ];
}
