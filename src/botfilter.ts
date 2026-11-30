/**
 * Bot / abuse classification core for the collector (FGP-19). Pure and
 * framework-agnostic (mirrors `scoring.ts` / `consent.ts` / `fingerprint.ts`):
 * no env, no clock, no network, and it NEVER throws — any malformed input fails
 * closed to a benign "not a bot" verdict rather than a 500.
 *
 * The verdict is OBSERVE-ONLY at ingest: `classifyBot` stamps every event with a
 * `bot_flag` boolean and a categorical `bot_reason` provenance token (exactly as
 * `resolveConsent` records `tracking_allowed`/`consent_reason`). Enforcement —
 * actually excluding flagged traffic — happens DOWNSTREAM in the warehouse
 * `identity_map` view, never in the hot path, so the collector never drops a
 * request or breaks the host page over a heuristic guess. An optional edge
 * defense (Cloud Armor rate-limiting) is provisioned separately in the IaC.
 *
 * `bot_reason` is a BOUNDED categorical token (e.g. `ua:crawler`,
 * `ua:automation`, `ua:empty`, `fp:headless`, `none`) — the raw User-Agent is
 * NEVER copied into it. The UA already rides the `user_agent` / `http_headers`
 * columns; the reason must stay an enum, not free text, so no unbounded/PII-ish
 * string is re-introduced into a typed column.
 *
 * The heuristics are an explicit, evadable HEURISTIC — treat the flag as a
 * *hint*, consistent with the "weak / fallback" framing in `scoring.ts`, never a
 * hard truth. They are deliberately conservative (favouring false negatives over
 * false positives) because the flag can exclude a row downstream.
 */

/**
 * Case-insensitive User-Agent substrings that mark a declared crawler / search
 * bot. Matching any yields the `ua:crawler` reason. This list is deliberately
 * short and high-precision — well-behaved crawlers self-identify, so a substring
 * match here is low false-positive.
 */
export const UA_CRAWLER_PATTERNS: readonly string[] = [
  "bot",
  "crawl",
  "spider",
  "slurp",
  "mediapartners",
  "adsbot",
  "bingpreview",
  "feedfetcher",
  "facebookexternalhit",
];

/**
 * Case-insensitive User-Agent substrings that mark an automation / scripting
 * client (headless browsers, HTTP libraries, CLI fetchers). Matching any yields
 * the `ua:automation` reason. These almost never originate a real human page
 * view of a tracked site.
 */
export const UA_AUTOMATION_PATTERNS: readonly string[] = [
  "headless",
  "phantom",
  "puppeteer",
  "playwright",
  "selenium",
  "webdriver",
  "python-requests",
  "python-urllib",
  "curl",
  "wget",
  "libwww",
  "httpclient",
  "http-client",
  "go-http-client",
  "java/",
  "okhttp",
  "axios",
  "node-fetch",
  "scrapy",
];

/** The categorical bot-reason tokens. A BOUNDED enum — never free text, never
 *  the raw UA. `none` is the fail-closed / not-a-bot default. */
export type BotReason =
  | "none"
  | "ua:empty"
  | "ua:crawler"
  | "ua:automation"
  | "fp:headless";

/** The observe-only bot verdict for a single request. */
export interface BotVerdict {
  /** Whether the request looks like a bot / automation client. */
  isBot: boolean;
  /** Categorical provenance token for WHY (or `none`). Never the raw UA. */
  reason: BotReason;
}

/** A fully fail-closed verdict: not a bot, no reason. */
const NOT_A_BOT: BotVerdict = { isBot: false, reason: "none" };

/** Inputs for {@link classifyBot}, decoupled from any HTTP framework. */
export interface BotFilterInput {
  /** Request User-Agent header. Non-string ⇒ treated as absent (fail-closed). */
  userAgent?: unknown;
  /** Request headers (lower-cased keys, Node style). Reserved for future
   *  header heuristics; currently unused beyond fail-closed narrowing. */
  headers?: unknown;
  /** The already-read fingerprint component bag (see `readFingerprintComponents`).
   *  Corroborates the UA verdict; non-object ⇒ ignored. */
  fpComponents?: unknown;
  /** Operator-supplied extra UA substrings (see `FGP_BOT_UA_PATTERNS`), matched
   *  case-insensitively and reported as `ua:automation`. */
  extraUaPatterns?: readonly string[];
}

/** Narrow an unknown bag to a plain object, else null (fail-closed). Mirrors the
 *  helper in `scoring.ts`. */
function asObject(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** Coerce a component to a finite number, else NaN (for numeric bag hints). */
function toNumber(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.trim().length > 0) return Number(raw);
  return NaN;
}

/** True when `haystack` contains any of `needles` (all lower-cased already). */
function containsAny(haystack: string, needles: readonly string[]): boolean {
  for (const needle of needles) {
    if (needle.length > 0 && haystack.includes(needle)) return true;
  }
  return false;
}

/**
 * Classify a request as bot / not-bot from its User-Agent, headers and the
 * already-read fingerprint bag. Pure, deterministic, and fail-closed: a
 * non-string UA, non-object bag, or any other malformed input yields
 * {@link NOT_A_BOT} rather than throwing.
 *
 * Precedence (first match wins, most-specific first):
 *   1. `ua:empty`      — missing / blank User-Agent.
 *   2. `ua:automation` — headless browser / HTTP client / CLI, or an
 *                        operator-supplied `extraUaPatterns` substring.
 *   3. `ua:crawler`    — a declared search/crawler bot.
 *   4. `fp:headless`   — UA looks human but the fingerprint bag corroborates
 *                        automation (`webdriver` truthy, or an implausible bag
 *                        such as `hardwareConcurrency` 0).
 *   5. `none`          — not a bot.
 *
 * The returned `reason` is always a bounded {@link BotReason} token — the raw UA
 * is never embedded, so nothing PII-ish leaks into the typed `bot_reason` column.
 */
export function classifyBot(input: BotFilterInput): BotVerdict {
  const ua = typeof input?.userAgent === "string" ? input.userAgent : "";

  // 1. Missing / blank UA. Real browsers always send one; automation often omits
  //    it. Conservative and unambiguous, so it goes first.
  if (ua.trim().length === 0) {
    return { isBot: true, reason: "ua:empty" };
  }

  const uaLower = ua.toLowerCase();

  // Operator extensions are treated as automation markers. Lower-case + drop
  // blanks so a sloppy comma list can't smuggle an always-true empty match.
  const extra = Array.isArray(input?.extraUaPatterns)
    ? input.extraUaPatterns
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim().toLowerCase())
        .filter((p) => p.length > 0)
    : [];

  // 2. Automation clients (+ operator extensions). Checked before crawlers so a
  //    UA containing both an automation and a crawler token reports the more
  //    specific `ua:automation`.
  if (
    containsAny(uaLower, UA_AUTOMATION_PATTERNS) ||
    containsAny(uaLower, extra)
  ) {
    return { isBot: true, reason: "ua:automation" };
  }

  // 3. Declared crawlers / search bots.
  if (containsAny(uaLower, UA_CRAWLER_PATTERNS)) {
    return { isBot: true, reason: "ua:crawler" };
  }

  // 4. Fingerprint corroboration for a UA that otherwise looks human. Kept
  //    minimal to avoid false positives: only unambiguous automation tells.
  const bag = asObject(input?.fpComponents);
  if (bag !== null) {
    // `navigator.webdriver` is set true by every major automation framework.
    if (bag.webdriver === true || bag.webdriver === "true") {
      return { isBot: true, reason: "fp:headless" };
    }
    // A real browser reports at least one logical core; an explicit 0 is an
    // implausible, automation-shaped signal. `undefined`/absent stays human.
    if (bag.hardwareConcurrency !== undefined) {
      const cores = toNumber(bag.hardwareConcurrency);
      if (cores === 0) return { isBot: true, reason: "fp:headless" };
    }
  }

  return NOT_A_BOT;
}
