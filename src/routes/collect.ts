import { Router, type Request, type Response } from "express";
import { buildEnvelope } from "../envelope.js";
import { hashLeadPii } from "../hashing.js";
import {
  hashFingerprint,
  readFingerprintComponents,
  stripAdvancedFingerprint,
} from "../fingerprint.js";
import { scoreFingerprint } from "../scoring.js";
import { classifyBot } from "../botfilter.js";
import {
  expireIdentityCookies,
  optOutCookies,
  parseCookies,
  resolveIdentity,
  type Identity,
} from "../identity.js";
import {
  readConsentSignal,
  resolveConsent,
  type ConsentDecision,
  type ConsentState,
} from "../consent.js";
import type { Publisher } from "../publisher.js";
import { validateEvent, type ValidationOptions } from "../validation.js";
import { buildDeadLetter } from "../deadletter.js";
import { resolveEventId, resolvePrevPage } from "../enrichment.js";

/** Collapse a possibly-array header value to its first string. */
function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Consent-related options threaded into the collect route from `buildApp`. */
export interface CollectOptions {
  /** Server-side pepper keying the lead-PII / fingerprint HMAC. */
  pepper?: string;
  /** Default consent policy when nothing else decides (see `resolveConsent`). */
  defaultConsent?: ConsentState;
  /** Honor the browser `Sec-GPC` / `DNT` headers. Default true. */
  honorDntGpc?: boolean;
  /** Privacy-truncate `source_ip` in the envelope. Default true. */
  truncateIp?: boolean;
  /** Content-validation policy (URL/enum). Absent ⇒ sanitize-only, no hard
   *  failures (backward-compatible). */
  validation?: ValidationOptions;
  /** Reconstruct `prev_page_url` from the `ti_page` cookie (FGP-12). Default
   *  true; an escape hatch for tenants that don't want the navigation cookie.
   *  Always consent-gated regardless of this toggle. */
  enablePrevPage?: boolean;
  /** Stamp the observe-only `bot_flag`/`bot_reason` classifier at ingest
   *  (FGP-19). Default true. NOT consent-gated (operational metadata). Never a
   *  drop/500 — enforcement is downstream in `identity_map`. */
  enableBotFilter?: boolean;
  /** Extra UA substrings extending the built-in bot heuristics (see
   *  `FGP_BOT_UA_PATTERNS`). */
  botUaPatterns?: string[];
}

/**
 * Consent resolution that never throws: any failure fails OPEN to a safe DROP
 * (tracking denied) rather than a 500 — privacy handling must never break the
 * host page. A denied decision still returns 204/GIF.
 */
function decideConsent(
  req: Request,
  cookies: Record<string, string>,
  opts: CollectOptions,
): ConsentDecision {
  try {
    return resolveConsent({
      cookies,
      headers: req.headers,
      signal: readConsentSignal(req.body, req.query as Record<string, unknown>),
      honorDntGpc: opts.honorDntGpc,
      defaultState: opts.defaultConsent,
    });
  } catch {
    return {
      state: "denied",
      allowIdentity: false,
      allowPiiHash: false,
      optedOut: false,
      reason: "default",
    };
  }
}

/**
 * A 1×1 transparent GIF (43 bytes) returned by the `GET /e` beacon. Classic
 * pixels fire as an `<img>`/GET; the browser needs a valid image body, so we
 * reply with the canonical smallest transparent GIF (GIF89a, one transparent
 * pixel). Spelled out byte-for-byte so its length/contents are unambiguous.
 */
const TRANSPARENT_GIF = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // "GIF89a" header
  0x01, 0x00, 0x01, 0x00, // 1×1 logical screen
  0x80, 0x00, 0x00, // global color table flag, background, aspect ratio
  0x00, 0x00, 0x00, // palette color 0
  0xff, 0xff, 0xff, // palette color 1
  0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, // graphic control ext (color 0 transparent)
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // image descriptor (1×1)
  0x02, 0x02, 0x44, 0x01, 0x00, // LZW image data
  0x3b, // trailer
]);

/**
 * Routes for the collector:
 *   - `GET  /healthz` — Cloud Run liveness probe.
 *   - `POST /e`       — accept an event, publish it, return 204 immediately.
 *   - `GET  /e`       — classic `<img>` pixel beacon; identical publish path,
 *                        responds with a 1×1 transparent GIF.
 *
 * `pepper` keys the lead-PII HMAC. When absent/empty the fail-closed policy in
 * `hashLeadPii` still redacts raw PII from the body but leaves the hash columns
 * null (an unpeppered hash would be reversible).
 *
 * Consent is resolved first (`resolveConsent`) and every downstream join key is
 * gated on it: a denied/opted-out hit reuses existing ids for continuity but
 * emits no `Set-Cookie`, nulls the hash / `device_fp` columns, and marks the
 * envelope `tracking_allowed=false` — while still redacting raw PII and still
 * returning 204/GIF so the host page never breaks.
 */
export function collectRouter(
  publisher: Publisher,
  opts: CollectOptions = {},
): Router {
  const router = Router();
  const pepper = opts.pepper;

  router.get("/healthz", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok" });
  });

  /**
   * Opt-out control (ePrivacy right-to-object). `GET|POST /optout` sets the
   * durable `ti_optout` cookie and expires the identity cookies (`Max-Age=0`),
   * then returns 204. `no-store` for `/optout` is set in `app.ts` so the CDN
   * never swallows the cookie-clearing `Set-Cookie`.
   */
  const optout = (_req: Request, res: Response): void => {
    res.setHeader("Set-Cookie", optOutCookies());
    res.status(204).end();
  };
  router.get("/optout", optout);
  router.post("/optout", optout);

  /**
   * Shared collect path for both POST and GET. Resolves first-party identity,
   * hashes + redacts lead PII, builds the envelope and publishes it. Query
   * params feed `buildEnvelope` (the GET beacon carries its fields there), and
   * on a POST the JSON body contributes the same named fields plus `raw_payload`.
   *
   * Returns `true` on success, `false` when the publish failed and the response
   * has already been finalized as a 500 — the caller then skips its own success
   * response. Publish failure never surfaces as an unhandled throw.
   */
  const collect = async (req: Request, res: Response): Promise<boolean> => {
    const cookies = parseCookies(req.headers.cookie);

    // Resolve consent FIRST — every join key below is gated on it. Fails open
    // to a safe drop (never a 500) so privacy handling can't break the page.
    const decision = decideConsent(req, cookies, opts);

    // Resolve first-party identity. Granted → today's path (mint + Set-Cookie,
    // ti_sess slide). Denied → read-only reuse for continuity, no Set-Cookie.
    // Opted-out → null the ids AND emit Max-Age=0 expiry lines to actively clear
    // any lingering cookies.
    let ids: Identity;
    let setCookies: string[];
    if (decision.optedOut) {
      ids = { ti_uid: null, ti_global: null, ti_sess: null };
      setCookies = expireIdentityCookies();
    } else {
      const resolved = resolveIdentity({
        cookies,
        mint: decision.allowIdentity,
      });
      ids = resolved.ids;
      setCookies = resolved.setCookies;
    }

    // Hash + redact lead PII before building the envelope: `redactedPayload`
    // (raw email/phone stripped at any depth) becomes `raw_payload`, and the
    // hashes populate the dedicated columns. REDACTION IS UNCONDITIONAL — raw
    // PII must never reach `raw_payload` even when tracking is denied; consent
    // only nulls the hash columns (pass pepper:undefined so no hash is emitted).
    const { hashes, redactedPayload } = hashLeadPii(
      req.body,
      decision.allowPiiHash ? pepper : undefined,
    );

    // Device fingerprint: read the `fp` component bag (POST body or the GET
    // beacon's query), keyed-hash it with the pepper (fail-closed → null), then
    // strip the high-entropy advanced signals from the stored payload so only
    // the peppered `device_fp` retains them. The advanced signals are stripped
    // regardless of consent; only the `device_fp` hash is gated (allowIdentity).
    const query = req.query as Record<string, unknown>;
    const fpComponents = readFingerprintComponents(redactedPayload, query);
    const deviceFp = hashFingerprint(
      fpComponents,
      decision.allowIdentity ? pepper : undefined,
    );

    // Derive the fingerprint confidence score + Apple/Safari guard from the SAME
    // (already-redacted) bag plus the UA. Gated IDENTICALLY to `device_fp`: emit
    // a score ONLY when `deviceFp !== null` (consent granted + pepper present +
    // non-empty bag), else pass null. This upholds the leak invariant "a score
    // exists iff `device_fp` exists" — no score leaks on a denied/opted-out hit.
    const userAgent = firstHeader(req.headers["user-agent"]);
    const deviceFpScore =
      deviceFp !== null
        ? scoreFingerprint(fpComponents, { userAgent })
        : null;

    // Observe-only bot/abuse classification (FGP-19). Uses the UA + the fp bag
    // already read above. NOT consent-gated: `bot_flag`/`bot_reason` are
    // operational metadata (like `consent_state`/`consent_reason`), so they are
    // stamped even on a denied/opted-out hit. Never drops the request or throws
    // — enforcement (row exclusion) is downstream in `identity_map`.
    const botVerdict =
      (opts.enableBotFilter ?? true)
        ? classifyBot({
            userAgent,
            headers: req.headers,
            fpComponents,
            extraUaPatterns: opts.botUaPatterns,
          })
        : null;

    // event_id enrichment: honor a well-formed client-supplied UUID v4 (the
    // dedupe/idempotency key for the double-delivering transport ladder), else
    // mint server-side. Flows through to the dead-letter `errorId` too.
    const eventId = resolveEventId(req.body, query);

    // prev_page_url enrichment: reconstruct the intra-session navigation chain
    // from the `ti_page` first-party cookie. Consent-gated exactly like identity
    // (mint on granted, read-only reuse on denied, expire on opt-out). The
    // current page / referrer come from the ALREADY-REDACTED payload; the
    // resolver sanitizes them (deny-by-default scheme, credential-strip, length
    // cap) before anything is written to a cookie.
    let prevPageUrl: string | null = null;
    if (opts.enablePrevPage ?? true) {
      const payloadObj =
        redactedPayload !== null &&
        typeof redactedPayload === "object" &&
        !Array.isArray(redactedPayload)
          ? (redactedPayload as Record<string, unknown>)
          : {};
      const prevPage = resolvePrevPage({
        cookies,
        // The GET beacon carries its fields in the query string, not the body,
        // so fall back to the query when the body has no page/referrer.
        currentPageUrl:
          payloadObj.page_url ??
          payloadObj.url ??
          payloadObj.href ??
          query.page_url ??
          query.url ??
          query.href,
        referrer:
          payloadObj.referrer ??
          payloadObj.referer ??
          query.referrer ??
          query.referer,
        mint: decision.allowIdentity,
        optedOut: decision.optedOut,
        sanitizeOpts: {
          allowedSchemes: opts.validation?.urlAllowedSchemes,
          allowedHosts: opts.validation?.urlAllowedHosts,
        },
      });
      prevPageUrl = prevPage.prevPageUrl;
      // MERGE the `ti_page` line(s) with the identity ones into the single
      // Set-Cookie array — never comma-joined; order preserved.
      setCookies = [...setCookies, ...prevPage.setCookies];
    }

    // Headers must be set before res.end(); one line per cookie (array form),
    // never a comma-joined string.
    if (setCookies.length > 0) res.setHeader("Set-Cookie", setCookies);

    const envelope = buildEnvelope({
      body: stripAdvancedFingerprint(redactedPayload),
      query,
      headers: req.headers,
      eventId,
      identity: ids,
      hashedPii: hashes,
      deviceFp,
      deviceFpScore,
      prevPageUrl,
      truncateSourceIp: opts.truncateIp,
      consent: {
        trackingAllowed: decision.state === "granted",
        state: decision.state,
        reason: decision.reason,
      },
      bot: botVerdict
        ? { flag: botVerdict.isBot, reason: botVerdict.reason }
        : undefined,
    });

    // Validate + sanitize on the ALREADY-REDACTED payload so no raw PII is
    // re-introduced or serialized into a dead-letter record. SOFT failures
    // (bad URL scheme/host, odd event_name) are cleaned in place; a HARD
    // failure (value unsalvageable under a configured strict policy) is
    // dead-lettered — never lost silently — and still returns 204/GIF.
    const validation = validateEvent({
      payload: envelope.raw_payload,
      eventName: envelope.event_name,
      options: opts.validation,
    });

    if (!validation.ok) {
      const record = buildDeadLetter({
        // The envelope's raw_payload is the redacted body; source_ip is already
        // truncated by buildEnvelope — both safe to persist.
        payload: envelope.raw_payload,
        reason: validation.reason,
        detail: validation.detail,
        sourceIp: envelope.source_ip,
        now: new Date(envelope.received_at),
        errorId: envelope.event_id,
        ingestPipeline: envelope.ingest_pipeline,
      });
      try {
        await publisher.publishDeadLetter(record);
      } catch {
        // Same fail-safe as the event path: a dead-letter publish failure
        // surfaces as a 500 (never an unhandled throw).
        res.status(500).json({ error: "publish failed" });
        return false;
      }
      // Dead-lettering IS the "don't lose it silently" mechanism; still return
      // 204/GIF so the host page never breaks.
      return true;
    }

    // SOFT-sanitized fields feed the published envelope.
    envelope.raw_payload = validation.cleaned.payload;
    envelope.event_name = validation.cleaned.eventName;

    try {
      // "Immediate return" without risking message loss: await the publish
      // (single-digit ms) then respond. True fire-and-forget would need
      // CPU-always-allocated on Cloud Run, else the publish can be dropped once
      // the response is sent.
      await publisher.publishEvent(envelope);
    } catch {
      // Never leak an internal publish failure as an unhandled 500 stack.
      res.status(500).json({ error: "publish failed" });
      return false;
    }
    return true;
  };

  router.post("/e", async (req: Request, res: Response) => {
    if (await collect(req, res)) res.status(204).end();
  });

  // Classic `<img src=".../e?...">` beacon. Same identity/hash/envelope/publish
  // flow as POST; the fields ride in the query string. Responds with a 1×1
  // transparent GIF so the browser renders a valid (invisible) image.
  router.get("/e", async (req: Request, res: Response) => {
    if (await collect(req, res)) {
      res.status(200);
      res.type("gif");
      res.end(TRANSPARENT_GIF);
    }
  });

  return router;
}
