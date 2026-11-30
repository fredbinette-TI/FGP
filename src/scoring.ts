import { FP_COMPONENT_KEYS } from "./fingerprint.js";

/**
 * Fingerprint SCORING core for the collector. Pure and framework-agnostic
 * (mirrors `fingerprint.ts` / `consent.ts` / `hashing.ts`): no env, no clock,
 * no network, and it NEVER throws — any malformed input fails closed to a
 * zero-confidence, not-eligible score.
 *
 * `fingerprint.ts` turns the device-signal bag into a single opaque, peppered
 * `device_fp`. That join key is all-or-nothing and untyped by strength. This
 * module derives — from the SAME bag plus the User-Agent — a *confidence score*:
 * how much entropy the present signals carry, i.e. how safe it is to stitch two
 * identities on that print.
 *
 * The score is a DERIVED SCALAR, never a new identifier: it sums per-signal
 * entropy weights and never re-emits any raw signal, so it is privacy-safe to
 * store next to the opaque `device_fp`.
 *
 * Two guards keep it conservative:
 *   - a saturating curve maps summed bits to `confidence` in [0,1], so a coarse
 *     bag can never look as strong as a bag with real high-entropy signals;
 *   - an Apple/Safari guard caps confidence and disables re-link where Apple
 *     anti-fingerprinting makes the print low-entropy and unstable, so distinct
 *     Apple devices don't false-merge.
 *
 * The weight table is an explicit HEURISTIC (approximate entropy in bits) and
 * drifts as browsers change — treat the score as a *hint*, consistent with the
 * "weak / fallback key" framing in `fingerprint.ts`, never a hard identity.
 */

/**
 * Approximate entropy contribution (in bits) per whitelisted component key.
 * Advanced, high-entropy signals (canvas/webgl/audio/fonts) dominate; coarse
 * signals contribute little. Keys are a subset of {@link FP_COMPONENT_KEYS} —
 * `fingerprint.ts` remains the source of truth for *which* keys exist; this
 * table owns only the *weights*. A present key WITHOUT an entry contributes
 * {@link DEFAULT_WEIGHT}, so adding a new coarse signal upstream degrades
 * gracefully rather than being silently ignored.
 *
 * These are rough, literature-informed estimates (order-of-magnitude only) and
 * are deliberately tunable — do not read them as measured population entropy.
 */
export const SIGNAL_WEIGHTS: Record<string, number> = {
  // coarse signals — individually weak
  language: 1.5,
  languages: 2,
  platform: 2,
  timezone: 3,
  screenWidth: 2,
  screenHeight: 2,
  screenAvailWidth: 1,
  screenAvailHeight: 1,
  colorDepth: 0.5,
  pixelRatio: 1,
  hardwareConcurrency: 1.5,
  deviceMemory: 1,
  maxTouchPoints: 0.5,
  cookieEnabled: 0.2,
  vendor: 1,
  colorScheme: 0.5,
  reducedMotion: 0.3,
  screenOrientation: 0.5,
  // advanced, high-entropy signals — the real discriminators
  canvas: 8,
  webglVendor: 3,
  webglRenderer: 5,
  audio: 5,
  fonts: 6,
};

/** Entropy (bits) credited to a present, whitelisted signal with no explicit
 *  weight — small but non-zero so unknown coarse signals still count a little. */
export const DEFAULT_WEIGHT = 0.5;

/**
 * Bits at which the saturating curve reaches confidence 0.5. Chosen so a
 * coarse-only bag lands just below {@link FP_RELINK_THRESHOLD} and at least one
 * strong advanced signal is needed to clear it. Tunable heuristic.
 */
export const FULL_BITS = 25;

/**
 * Minimum `confidence` for a print to be re-link eligible (used both here and,
 * mirrored as a literal, in the warehouse `identity_map` re-link gate). Keep the
 * two in sync when tuning.
 */
export const FP_RELINK_THRESHOLD = 0.5;

/**
 * Confidence ceiling applied when the Apple/Safari guard fires. Below
 * {@link FP_RELINK_THRESHOLD} by design, so a guarded print is never re-link
 * eligible even before the explicit `relinkEligible=false` override — we CAP
 * rather than ZERO so an ambiguous Apple detection still yields a usable (but
 * unstitchable) confidence, i.e. we under-link rather than false-merge.
 */
export const IOS_CONFIDENCE_CEIL = 0.4;

/** Apple platforms reported by `navigator.platform` (bag corroboration). */
const APPLE_PLATFORMS = new Set(["iPhone", "iPad", "iPod", "MacIntel"]);

/** The derived, privacy-safe strength summary for a fingerprint bag. */
export interface FingerprintScore {
  /** Saturating map of summed entropy bits to [0,1]. 0 for an empty/absent bag. */
  confidence: number;
  /** Summed approximate entropy (bits) of the present, whitelisted signals. */
  bits: number;
  /** Count of present, whitelisted, non-empty signals. */
  presentCount: number;
  /** The Apple/Safari guard fired (confidence capped, re-link disabled). */
  iosGuarded: boolean;
  /** Safe to stitch identities on this print: `confidence >= threshold` AND
   *  not `iosGuarded`. */
  relinkEligible: boolean;
}

/** A fully fail-closed score: nothing present, nothing eligible. */
const EMPTY_SCORE: FingerprintScore = {
  confidence: 0,
  bits: 0,
  presentCount: 0,
  iosGuarded: false,
  relinkEligible: false,
};

/** Narrow an unknown bag to a plain object, else null (fail-closed). */
function asObject(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** Coerce a component to a trimmed string exactly as `fingerprint.ts` does, so
 *  "present" here means "contributes to `device_fp`". Empty ⇒ not present. */
function presentValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (Array.isArray(raw)) return raw.map((v) => String(v)).join(",").trim();
  return String(raw).trim();
}

/** Coerce a component to a finite number, else NaN (for numeric bag hints). */
function toNumber(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.trim().length > 0) return Number(raw);
  return NaN;
}

/**
 * Decide whether the request comes from an Apple platform whose
 * anti-fingerprinting (canvas noise, UA freezing, capped signals) makes a print
 * low-entropy and unstable. Multi-signal — UA regex PLUS corroborating bag hints
 * — because UA freezing / iPadOS-masquerading-as-macOS / Lockdown Mode make any
 * single signal unreliable. Any one hint is enough (conservative: we would
 * rather guard a non-Apple device and under-link than miss an Apple one and
 * false-merge). Never throws.
 *
 * @returns `isApple` and a comma-joined `reason` naming which signals matched
 *   ("none" when none did) for audit/debugging.
 */
export function detectApplePlatform(
  userAgent: unknown,
  components: unknown,
): { isApple: boolean; reason: string } {
  const ua = typeof userAgent === "string" ? userAgent : "";
  const bag = asObject(components) ?? {};
  const vendor = presentValue(bag.vendor);
  const platform = presentValue(bag.platform);
  const maxTouchPoints = toNumber(bag.maxTouchPoints);

  const reasons: string[] = [];

  // iOS / iPadOS device in the UA string.
  if (/\b(iPhone|iPad|iPod)\b/i.test(ua)) reasons.push("ua:ios");

  // Safari (desktop or mobile) — has anti-fingerprinting. Distinguish from the
  // many browsers that also carry "Safari/" in their UA (Chrome, Edge, Opera,
  // Firefox-on-iOS, …) by requiring the "Version/" token and no rival token.
  const isSafariUa =
    /Safari\//.test(ua) &&
    /Version\/\d/.test(ua) &&
    !/(Chrom|CriOS|Edg|OPR|OPiOS|FxiOS|Firefox)/.test(ua);
  if (isSafariUa) reasons.push("ua:safari");

  // iPadOS masquerading as desktop macOS: a "Macintosh" UA that also reports
  // touch points is really an iPad (Macs have none).
  if (/Macintosh|Mac OS X/.test(ua) && maxTouchPoints > 0) {
    reasons.push("ua:ipados-touch");
  }

  // Corroborating bag hints — catch UA-frozen / spoofed cases the regex misses.
  if (vendor === "Apple Computer, Inc.") reasons.push("bag:vendor");
  if (APPLE_PLATFORMS.has(platform)) reasons.push("bag:platform");

  return {
    isApple: reasons.length > 0,
    reason: reasons.length > 0 ? reasons.join(",") : "none",
  };
}

/**
 * Score a fingerprint component bag into a {@link FingerprintScore}. Pure,
 * deterministic, and fail-closed: an empty / absent / malformed / non-object bag
 * (or one with no present whitelisted signals) yields `confidence 0` and
 * `relinkEligible false`.
 *
 * Only whitelisted {@link FP_COMPONENT_KEYS} count, matching what actually
 * contributes to `device_fp`, so a tenant cannot inflate confidence with
 * arbitrary keys. `bits` sums the present signals' weights; `confidence` maps
 * bits to [0,1] via the monotonic saturating curve `1 - 2^(-bits/FULL_BITS)`
 * (more/stronger signals never lower confidence). The Apple guard then caps
 * `confidence` at {@link IOS_CONFIDENCE_CEIL} and forces `relinkEligible=false`.
 */
export function scoreFingerprint(
  components: unknown,
  { userAgent }: { userAgent?: unknown } = {},
): FingerprintScore {
  const bag = asObject(components);
  if (bag === null) return EMPTY_SCORE;

  let bits = 0;
  let presentCount = 0;
  for (const key of FP_COMPONENT_KEYS) {
    if (presentValue(bag[key]).length === 0) continue;
    presentCount += 1;
    bits += SIGNAL_WEIGHTS[key] ?? DEFAULT_WEIGHT;
  }
  if (presentCount === 0) return EMPTY_SCORE;

  let confidence = 1 - Math.pow(2, -bits / FULL_BITS);

  const { isApple } = detectApplePlatform(userAgent, components);
  if (isApple && confidence > IOS_CONFIDENCE_CEIL) {
    confidence = IOS_CONFIDENCE_CEIL;
  }

  const relinkEligible = confidence >= FP_RELINK_THRESHOLD && !isApple;

  return { confidence, bits, presentCount, iosGuarded: isApple, relinkEligible };
}
