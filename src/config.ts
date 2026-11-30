/**
 * Centralized environment parsing for the collector. Previously `FGP_PEPPER`
 * (index.ts) and `FGP_PUBSUB_TOPIC` (publisher.ts) were read ad hoc; a new CORS
 * origin var made a small config seam worthwhile. Kept pure and injectable (the
 * `env` argument defaults to `process.env`) so it can be exercised without
 * mutating the real environment.
 *
 * Fail-closed on the pepper matches the prior policy: without it every lead-PII
 * hash would be absent or reversible, so the process refuses to boot rather than
 * silently drop hashes in prod.
 */
import type { ConsentState } from "./consent.js";

export interface Config {
  /** HTTP listen port. Cloud Run injects `$PORT`; defaults to 8080 locally. */
  port: number;
  /** Server-side pepper keying the lead-PII HMAC. Guaranteed non-empty. */
  pepper: string;
  /** Pub/Sub topic short name; empty ⇒ the Noop degrade in `createPublisher`. */
  pubsubTopic: string;
  /**
   * CORS allowlist. An empty array is the documented "reflect any origin"
   * default — a tracking pixel is embedded on arbitrary opted-in tenant
   * domains, so reflect-any is the conscious, overridable default rather than an
   * accident. Set `FGP_CORS_ALLOWED_ORIGINS` (comma list) to restrict it.
   */
  corsAllowedOrigins: string[];
  /**
   * Default consent policy when no opt-out/GPC/DNT/payload signal decides.
   * `FGP_DEFAULT_CONSENT=granted|denied`; defaults to `"granted"` (today's
   * unconditional behavior). Fail-closed: an unrecognized value refuses to boot.
   */
  defaultConsent: ConsentState;
  /**
   * Honor the browser `Sec-GPC` / `DNT` request headers. `FGP_HONOR_DNT_GPC`
   * defaults ON; set to a falsey value (`false`/`0`/`no`/`off`) to ignore them.
   */
  honorDntGpc: boolean;
  /**
   * Strict `event_name` allowlist (`FGP_ALLOWED_EVENT_NAMES`, comma list). Empty
   * (the default) ⇒ sanitize-but-accept-any (soft slug only). A non-empty list
   * hard-fails (dead-letters) any event whose name is not in the set.
   */
  allowedEventNames: string[];
  /**
   * Permitted URL schemes for sanitized URL fields (`FGP_URL_ALLOWED_SCHEMES`,
   * comma list). Defaults to `http,https` (deny-by-default; blocks
   * `javascript:`/`data:`/`file:`).
   */
  urlAllowedSchemes: string[];
  /**
   * Optional URL host allowlist (`FGP_URL_HOST_ALLOWLIST`, comma list). Empty
   * (the default) ⇒ any host is accepted.
   */
  urlAllowedHosts: string[];
  /**
   * Privacy-truncate `source_ip` (IPv4 `/24`, IPv6 `/48`). `FGP_TRUNCATE_IP`
   * defaults ON; set to a falsey value to store the full first-hop IP.
   */
  truncateIp: boolean;
  /**
   * Validate-stage dead-letter Pub/Sub topic short name (`FGP_DEADLETTER_TOPIC`).
   * Empty ⇒ dead-letters no-op in `createPublisher` (warehouse-only degrade).
   */
  deadLetterTopic: string;
  /**
   * Reconstruct `prev_page_url` from the `ti_page` first-party cookie (FGP-12).
   * `FGP_ENABLE_PREV_PAGE` defaults ON; set to a falsey value to disable the
   * navigation cookie entirely. Always consent-gated regardless of this toggle.
   */
  enablePrevPage: boolean;
  /**
   * Stamp the observe-only `bot_flag`/`bot_reason` classifier at ingest (FGP-19).
   * `FGP_ENABLE_BOT_FILTER` defaults ON; set to a falsey value to disable it
   * (flag false, reason null). Never a drop/500 — enforcement is downstream.
   */
  enableBotFilter: boolean;
  /**
   * Extra User-Agent substrings (`FGP_BOT_UA_PATTERNS`, comma list) that extend
   * the built-in bot heuristics, reported as `ua:automation`. Empty (default) ⇒
   * built-ins only.
   */
  botUaPatterns: string[];
}

/**
 * Parse the collector config from the environment. Throws (fail-closed) when
 * `FGP_PEPPER` is unset/blank, mirroring the original boot check.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const pepper = env.FGP_PEPPER;
  if (!pepper || pepper.trim() === "") {
    throw new Error(
      "FGP_PEPPER is unset — refusing to start without the lead-PII hashing pepper",
    );
  }

  return {
    port: Number(env.PORT) || 8080,
    pepper,
    pubsubTopic: env.FGP_PUBSUB_TOPIC ?? "",
    corsAllowedOrigins: parseOrigins(env.FGP_CORS_ALLOWED_ORIGINS),
    defaultConsent: parseConsentState(env.FGP_DEFAULT_CONSENT),
    honorDntGpc: parseBool(env.FGP_HONOR_DNT_GPC, true),
    allowedEventNames: parseOrigins(env.FGP_ALLOWED_EVENT_NAMES),
    urlAllowedSchemes: parseSchemes(env.FGP_URL_ALLOWED_SCHEMES),
    urlAllowedHosts: parseOrigins(env.FGP_URL_HOST_ALLOWLIST),
    truncateIp: parseBool(env.FGP_TRUNCATE_IP, true),
    deadLetterTopic: env.FGP_DEADLETTER_TOPIC ?? "",
    enablePrevPage: parseBool(env.FGP_ENABLE_PREV_PAGE, true),
    enableBotFilter: parseBool(env.FGP_ENABLE_BOT_FILTER, true),
    botUaPatterns: parseOrigins(env.FGP_BOT_UA_PATTERNS),
  };
}

/**
 * Parse the URL scheme allowlist: a comma list (trimmed, lower-cased, empties
 * dropped), defaulting to `["http", "https"]` when unset/blank — deny-by-default
 * for URL sanitization.
 */
export function parseSchemes(raw: string | undefined): string[] {
  const parsed = parseOrigins(raw).map((s) => s.toLowerCase());
  return parsed.length > 0 ? parsed : ["http", "https"];
}

/** Split a comma-separated origin list, trimming and dropping empties. */
export function parseOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
}

/**
 * Parse the default consent policy. Unset ⇒ `"granted"` (today's behavior);
 * `granted`/`denied` (case-insensitive) map through; anything else throws so a
 * typo can't silently flip the collection policy (fail-closed, like the pepper).
 */
export function parseConsentState(raw: string | undefined): ConsentState {
  if (raw === undefined || raw.trim() === "") return "granted";
  const v = raw.trim().toLowerCase();
  if (v === "granted" || v === "denied") return v;
  throw new Error(
    `FGP_DEFAULT_CONSENT must be "granted" or "denied" (got ${JSON.stringify(raw)})`,
  );
}

/** Parse a boolean env var; unset ⇒ `fallback`. Only explicit falsey spellings
 *  (`false`/`0`/`no`/`off`, case-insensitive) turn it off. */
export function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return !["false", "0", "no", "off"].includes(raw.trim().toLowerCase());
}
