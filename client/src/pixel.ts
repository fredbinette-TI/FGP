/**
 * The embeddable FGP browser pixel — the deliverable of EPIC C.
 *
 * Loaded via a `<script>` tag, it:
 *   - reads its config from the tag's `data-*` attributes,
 *   - drains an async command queue (`window.fgp`) so `track()` calls made
 *     before the script loads are buffered and replayed,
 *   - fires an automatic `pageview` on load and exposes `track(name, props)`,
 *   - gathers a permission-free device-fingerprint bag (`fp`) that the server
 *     turns into the keyed `device_fp` (the client never hashes),
 *   - sends events down a credentialed transport ladder so identity cookies
 *     flow: `sendBeacon` → `fetch(keepalive)` → `<img>` GET beacon.
 *
 * Everything runs off an **injected environment** so the whole module is
 * unit-testable in node with fakes — the browser wiring lives in one guarded
 * block at the bottom that only fires when real DOM globals exist.
 */

import {
  ADVANCED_SIGNAL_KEYS,
  collectAdvanced,
  collectCoarse,
  type FingerprintComponents,
  type FingerprintEnv,
} from "./fingerprint.js";

/** High-entropy signals dropped from the GET fallback (URL-length + privacy).
 *  Derived from the fingerprint catalog's advanced tier so a newly-added
 *  advanced signal is dropped automatically — no hard-coded list to drift. */
const GET_DROP_KEYS: readonly string[] = ADVANCED_SIGNAL_KEYS;
/** Conservative cap for the `<img>` GET URL; coarse signals stay well under. */
const GET_URL_MAX = 1800;

/** Parsed `data-*` configuration from the embedding `<script>` tag. */
export interface PixelConfig {
  pixelId: string | null;
  accountId: string | null;
  /** Absolute collector URL (the `/e` endpoint). */
  endpoint: string;
  /** Whether to gather the opt-in advanced (idle-deferred, high-entropy)
   *  fingerprint signals — canvas/webgl/audio/fonts. */
  advanced: boolean;
}

/** Browser consent signals surfaced into the payload. The server treats these
 *  as the explicit `consent` signal (below its own opt-out cookie + GPC/DNT
 *  header precedence) — a belt-and-suspenders fallback if the `Sec-GPC`/`DNT`
 *  headers are stripped in transit. */
export interface ConsentSignal {
  /** Explicit tenant-set state via `fgp('consent', state)`. */
  state?: "granted" | "denied";
  /** `navigator.globalPrivacyControl === true`. */
  gpc?: boolean;
  /** `navigator.doNotTrack` when present ("1"/"0"). */
  dnt?: string;
}

/** Cheap, permission-free page context surfaced into every payload. The server
 *  consumes `page_url`/`referrer` (see `validation.ts` `URL_FIELD_KEYS` and
 *  `enrichment.resolvePrevPage`); `title`/viewport ride as extra context. Each
 *  key is omitted when its source is empty. */
export interface PageContext {
  page_url?: string;
  referrer?: string;
  title?: string;
  viewport_width?: number;
  viewport_height?: number;
}

/** The event payload posted to the collector. */
export interface EventPayload {
  event_name: string;
  pixel_id: string | null;
  account_id: string | null;
  event_timestamp: string;
  fp: Record<string, unknown>;
  consent?: ConsentSignal;
  /** Client-minted UUID v4 (idempotency key for the transport ladder); omitted
   *  when the engine lacks `crypto.randomUUID`, letting the server mint. */
  event_id?: string;
  /** Reserved commerce / lead keys promoted to first-class `raw_pixel_events`
   *  columns server-side (FGP-33). No dedicated verb — the generic
   *  `track(name, props)` carries them on the POST body; on the GET fallback the
   *  object-valued ones are bracket-encoded (`listing[id]=…`) so the server's
   *  `qs` parser reconstructs the object:
   *   - `lead_value`: a number (the standardized numeric value/score),
   *   - `listing`: a listing object (id, price, url, …),
   *   - `vehicle`: a vehicle-attributes object (make, model, year, vin, …). */
  lead_value?: number;
  listing?: Record<string, unknown>;
  vehicle?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Injected browser surface. Everything the pixel touches is passed in. */
export interface PixelEnv {
  /** The command-queue host (`window`). */
  host: { fgp?: unknown };
  /** The embedding script element (for `data-*` config). */
  currentScript: {
    dataset?: Record<string, string | undefined>;
    src?: string;
  } | null;
  /** Fingerprint source globals (navigator/screen/Intl/window/document). */
  fpEnv: FingerprintEnv;
  location?: { href?: string };
  /** Page-context source (`document.referrer`/`document.title`) for cheap
   *  signals. Injected (not read off a global) so tests stay jsdom-free. */
  document?: { referrer?: string; title?: string };
  /** Viewport source (`window.innerWidth`/`innerHeight`) for cheap signals. */
  window?: { innerWidth?: number; innerHeight?: number };
  navigator?: {
    sendBeacon?: (url: string, data: unknown) => boolean;
    /** Global Privacy Control opt-out signal. */
    globalPrivacyControl?: boolean;
    /** Legacy Do-Not-Track header value ("1"/"0"/"unspecified"). */
    doNotTrack?: string | null;
  };
  fetch?: (url: string, init: Record<string, unknown>) => unknown;
  makeBlob?: (parts: unknown[], opts: { type: string }) => unknown;
  makeImage?: () => { src: string };
  /** Epoch-ms clock; injectable for deterministic tests. */
  now: () => number;
  /** UUID v4 factory (`crypto.randomUUID`); mints the per-event `event_id`.
   *  Optional: older engines lack it, so the client omits `event_id` and lets
   *  the server mint (status quo). Injectable for deterministic tests. */
  uuid?: () => string;
  /** Idle scheduler used to defer the expensive advanced fingerprint pass off
   *  the critical path (wired from `requestIdleCallback`, `setTimeout(…,0)`
   *  fallback). When absent the pass runs synchronously. Injectable for tests. */
  ric?: (cb: () => void) => void;
}

/**
 * Parse the pixel config from the embedding `<script>` element. The endpoint
 * defaults to the script's own origin + `/e` (the gateway that served the tag).
 */
export function parseConfig(
  script: PixelEnv["currentScript"],
): PixelConfig {
  const ds = script?.dataset ?? {};
  const endpoint = ds.endpoint && ds.endpoint.length > 0
    ? ds.endpoint
    : deriveEndpoint(script?.src);
  // `data-fp-advanced` present (and not "false") opts into advanced signals.
  const advanced =
    ds.fpAdvanced !== undefined && ds.fpAdvanced !== "false";
  return {
    pixelId: ds.pixelId ?? null,
    accountId: ds.accountId ?? null,
    endpoint,
    advanced,
  };
}

/** Derive `<origin>/e` from the script `src`; fall back to a relative `/e`. */
function deriveEndpoint(src: string | undefined): string {
  if (src) {
    try {
      return new URL(src).origin + "/e";
    } catch {
      // fall through to the relative default
    }
  }
  return "/e";
}

/** The transport actually used, for tests / debugging. */
export type Transport = "beacon" | "fetch" | "img" | "none";

/**
 * Send an event down the credentialed transport ladder. Each rung is tried in
 * order and the first that accepts the event wins:
 *   1. `navigator.sendBeacon` — survives page unload, fire-and-forget.
 *   2. `fetch` with `credentials:'include'` + `keepalive`.
 *   3. `<img>` GET beacon — last resort; drops advanced signals + caps URL.
 * All rungs are credentialed so the first-party identity cookies flow.
 */
export function sendEvent(
  env: PixelEnv,
  endpoint: string,
  payload: EventPayload,
): Transport {
  const body = JSON.stringify(payload);

  const beacon = env.navigator?.sendBeacon;
  if (typeof beacon === "function" && typeof env.makeBlob === "function") {
    try {
      const blob = env.makeBlob([body], { type: "application/json" });
      if (beacon.call(env.navigator, endpoint, blob)) return "beacon";
    } catch {
      // fall through
    }
  }

  if (typeof env.fetch === "function") {
    try {
      env.fetch(endpoint, {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body,
      });
      return "fetch";
    } catch {
      // fall through
    }
  }

  if (typeof env.makeImage === "function") {
    try {
      const img = env.makeImage();
      img.src = endpoint + "?" + toBeaconQuery(payload);
      return "img";
    } catch {
      // fall through
    }
  }

  return "none";
}

/**
 * Serialize a payload into a GET query string for the `<img>` fallback. Drops
 * the advanced fingerprint signals and stops appending once the URL would
 * exceed {@link GET_URL_MAX}. The `fp` bag is emitted as `fp[key]=value` so the
 * server's `qs` parser reconstructs the nested object.
 */
export function toBeaconQuery(payload: EventPayload): string {
  const parts: string[] = [];
  const enc = (k: string, v: unknown): string =>
    encodeURIComponent(k) + "=" + encodeURIComponent(String(v));
  const add = (k: string, v: unknown): void => {
    if (v === undefined || v === null || v === "") return;
    const next = enc(k, v);
    if (parts.join("&").length + next.length + 1 > GET_URL_MAX) return;
    parts.push(next);
  };
  // Bracket-encode a plain-object value one level deep (`listing[key]=…`), matching
  // how `fp[...]` / `consent[...]` are emitted so the server's `qs` parser rebuilds
  // the object; scalars ride as-is. Nested-nested objects still `String()` (one
  // level deep only — the GET fallback is best-effort; POST carries full objects).
  const addField = (k: string, v: unknown): void => {
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      for (const [sub, subv] of Object.entries(v as Record<string, unknown>)) {
        add(k + "[" + sub + "]", subv);
      }
    } else {
      add(k, v);
    }
  };

  // Always-present top-level fields first (never dropped by the length cap).
  parts.push(enc("event_name", payload.event_name));
  add("pixel_id", payload.pixel_id);
  add("account_id", payload.account_id);
  add("event_timestamp", payload.event_timestamp);
  // event_id is the idempotency key — prioritize it above the cheap page
  // context (potentially long URLs) so the dedupe id survives the URL budget.
  add("event_id", payload.event_id);
  for (const [k, v] of Object.entries(payload)) {
    if (
      [
        "event_name",
        "pixel_id",
        "account_id",
        "event_timestamp",
        "event_id",
        "fp",
        "consent",
      ].includes(k)
    ) {
      continue;
    }
    addField(k, v);
  }
  const fp = payload.fp ?? {};
  for (const [k, v] of Object.entries(fp)) {
    if (GET_DROP_KEYS.includes(k)) continue;
    add("fp[" + k + "]", v);
  }
  // Consent rides as consent[key]=value so the server's `qs` parser rebuilds the
  // nested object (GPC/DNT also flow as request headers on the img GET).
  const consent = payload.consent;
  if (consent && typeof consent === "object") {
    for (const [k, v] of Object.entries(consent)) add("consent[" + k + "]", v);
  }
  return parts.join("&");
}

/**
 * Gather the browser consent signal for the payload. Combines an explicit
 * tenant-set `state` (via `fgp('consent', …)`) with the passive browser signals
 * (`globalPrivacyControl`, `doNotTrack`). Returns `undefined` when there is
 * nothing to report so the `consent` key is simply omitted.
 */
export function collectConsent(
  nav: PixelEnv["navigator"],
  explicit: "granted" | "denied" | undefined,
): ConsentSignal | undefined {
  const out: ConsentSignal = {};
  if (explicit === "granted" || explicit === "denied") out.state = explicit;
  if (nav?.globalPrivacyControl === true) out.gpc = true;
  const dnt = nav?.doNotTrack;
  if (dnt === "1" || dnt === "0") out.dnt = dnt;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Gather cheap, permission-free page context: the current URL, referrer, title,
 * and viewport. These are page metadata, not device fingerprinting, so they are
 * emitted regardless of consent. Each key is omitted when its source is empty
 * (mirrors the fingerprint `put`). The server reads `page_url`/`referrer` to
 * reconstruct `prev_page_url`; without them that enrichment is always empty.
 */
export function collectContext(env: PixelEnv): PageContext {
  const out: PageContext = {};
  const putStr = (key: keyof PageContext, value: string | undefined): void => {
    if (typeof value === "string" && value.length > 0) {
      (out as Record<string, unknown>)[key] = value;
    }
  };
  const putNum = (key: keyof PageContext, value: number | undefined): void => {
    if (typeof value === "number" && Number.isFinite(value)) {
      (out as Record<string, unknown>)[key] = value;
    }
  };
  putStr("page_url", env.location?.href);
  putStr("referrer", env.document?.referrer);
  putStr("title", env.document?.title);
  putNum("viewport_width", env.window?.innerWidth);
  putNum("viewport_height", env.window?.innerHeight);
  return out;
}

/**
 * Client-side consent gate (defense-in-depth). True only on a *positive*
 * objection — an explicit `denied` state, GPC, or DNT. An **absent** signal
 * returns false so the server's default policy (`FGP_DEFAULT_CONSENT`) still
 * governs; over-gating here would silently break `device_fp` for
 * granted-by-default tenants. Mirrors the server's `resolveConsent` precedence
 * minus the `ti_optout` cookie rung (not visible to the client).
 */
export function isDenied(consent: ConsentSignal | undefined): boolean {
  if (!consent) return false;
  return consent.state === "denied" || consent.gpc === true || consent.dnt === "1";
}

/**
 * Mint a per-event `event_id` via the injected UUID factory. Returns undefined
 * when no factory is injected (older engines lacking `crypto.randomUUID`) or it
 * throws / yields a non-string, so the field is simply omitted and the server
 * mints its own — the FGP-12 `resolveEventId` status quo.
 */
export function mintEventId(env: PixelEnv): string | undefined {
  if (typeof env.uuid !== "function") return undefined;
  try {
    const id = env.uuid();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

export interface Tracker {
  track: (eventName: string, props?: Record<string, unknown>) => Transport;
  pageview: (props?: Record<string, unknown>) => Transport;
  /** Set the explicit consent state applied to subsequent events. Ignores any
   *  value other than `"granted"`/`"denied"`. */
  setConsent: (state: unknown) => void;
  /** Schedule the one-shot idle pass that collects the advanced signals. A no-op
   *  when advanced is opted out or already collected; safe to call repeatedly. */
  scheduleAdvanced: () => void;
}

/** Build the tracker bound to a config + environment. */
export function createTracker(config: PixelConfig, env: PixelEnv): Tracker {
  // Explicit consent set via `fgp('consent', …)`; applied to future events.
  let consentState: "granted" | "denied" | undefined;
  // Memoized advanced signal bag, populated once by the idle pass. Null until
  // it runs, so the first event(s) carry coarse `fp` only; later events merge
  // this in. `device_fp` is a documented weak/fallback key, so the coarse-only
  // initial event yielding a different id than advanced-enriched events is fine.
  let advancedCache: FingerprintComponents | null = null;
  // Guards against scheduling the idle pass more than once (before it resolves).
  let advancedScheduled = false;

  const currentConsent = (): ConsentSignal | undefined =>
    collectConsent(env.navigator, consentState);

  /**
   * Defer the expensive advanced collectors to idle. Runs at most once, only
   * when advanced is opted in. Inside the idle callback we re-check consent
   * (defense-in-depth): a late `denied`/GPC/DNT resolved by the CMP after
   * scheduling still suppresses the collectors — they never touch the DOM.
   */
  const scheduleAdvanced = (): void => {
    if (!config.advanced || advancedScheduled || advancedCache !== null) return;
    advancedScheduled = true;
    const ric = typeof env.ric === "function" ? env.ric : (cb: () => void) => cb();
    ric(() => {
      if (advancedCache !== null) return;
      if (isDenied(currentConsent())) return;
      advancedCache = collectAdvanced(env.fpEnv);
    });
  };

  const build = (
    eventName: string,
    props?: Record<string, unknown>,
  ): EventPayload => {
    // Resolve consent first; a positive objection withholds the device
    // fingerprint at the edge (advanced collectors are never executed).
    const consent = currentConsent();
    const denied = isDenied(consent);
    // Coarse signals ride the hot path; the memoized advanced bag (if the idle
    // pass has resolved) merges in — but never under a positive objection.
    let fp: Record<string, unknown> = {};
    if (!denied) {
      fp = collectCoarse(env.fpEnv);
      if (advancedCache) Object.assign(fp, advancedCache);
    }
    const payload: EventPayload = {
      event_name: eventName,
      pixel_id: config.pixelId,
      account_id: config.accountId,
      event_timestamp: new Date(env.now()).toISOString(),
      // Cheap page context first, so a tenant `props.page_url` (SPA route
      // change) can legitimately override it...
      ...collectContext(env),
      ...(props ?? {}),
      // ...but fp/consent/event_id are assigned AFTER props so a tenant can
      // never overwrite them.
      fp,
    };
    if (consent) payload.consent = consent;
    // Mint a client-side idempotency key so the beacon→fetch→img double-delivery
    // dedupes against one id; omit gracefully when the engine lacks the factory.
    const eventId = mintEventId(env);
    if (eventId) payload.event_id = eventId;
    return payload;
  };

  const track = (
    eventName: string,
    props?: Record<string, unknown>,
  ): Transport => sendEvent(env, config.endpoint, build(eventName, props));

  return {
    track,
    pageview: (props?: Record<string, unknown>) => track("pageview", props),
    setConsent: (state: unknown) => {
      if (state === "granted" || state === "denied") consentState = state;
    },
    scheduleAdvanced,
  };
}

/** A queued command: `[commandName, ...args]` captured before load. */
export type Command = unknown[] | IArguments;

/** The dispatcher installed as `window.fgp` after load. */
export type Dispatcher = (command: string, ...args: unknown[]) => void;

/** Route a single command to the tracker. Unknown commands are ignored. */
export function makeDispatcher(tracker: Tracker): Dispatcher {
  return (command: string, ...args: unknown[]): void => {
    if (command === "track") {
      tracker.track(args[0] as string, args[1] as Record<string, unknown>);
    } else if (command === "pageview") {
      tracker.pageview(args[0] as Record<string, unknown>);
    } else if (command === "consent") {
      tracker.setConsent(args[0]);
    }
    // silently ignore unknown commands — forward-compatible with new verbs
  };
}

/** Replay commands buffered on the pre-load queue through the dispatcher. */
export function drainQueue(queue: Command[], dispatcher: Dispatcher): void {
  for (const entry of queue) {
    const args = Array.from(entry as ArrayLike<unknown>);
    dispatcher(args[0] as string, ...args.slice(1));
  }
}

/**
 * Wire the pixel into an environment: parse config, build the tracker, install
 * the real `window.fgp` dispatcher, drain any buffered queue, and fire the auto
 * `pageview`. Returns the pieces for tests. Called once by the browser wiring.
 */
export function init(env: PixelEnv): {
  config: PixelConfig;
  tracker: Tracker;
  dispatcher: Dispatcher;
} {
  const config = parseConfig(env.currentScript);
  const tracker = createTracker(config, env);
  const dispatcher = makeDispatcher(tracker);

  const existing = env.host.fgp as { q?: Command[] } | undefined;
  const queue = Array.isArray(existing?.q) ? existing!.q! : [];
  env.host.fgp = dispatcher;
  drainQueue(queue, dispatcher);

  // Fire the auto pageview FIRST so it ships coarse-only immediately, then
  // schedule the advanced pass — advanced signals ride subsequent events once
  // the idle callback resolves (and only if consent is not a positive objection).
  tracker.pageview();
  tracker.scheduleAdvanced();
  return { config, tracker, dispatcher };
}

// --- Browser wiring -------------------------------------------------------
// Only fires in a real browser. In node (vitest) `window`/`document` are
// absent, so the module just exports the functions above for unit testing.
const g = globalThis as unknown as Record<string, any>;
if (typeof g.window !== "undefined" && typeof g.document !== "undefined") {
  const w = g.window;
  const doc = g.document;
  init({
    host: w,
    currentScript: doc.currentScript ?? null,
    fpEnv: {
      navigator: g.navigator,
      screen: g.screen,
      window: w,
      Intl: g.Intl,
      document: doc,
    },
    location: w.location,
    document: { referrer: doc.referrer, title: doc.title },
    window: { innerWidth: w.innerWidth, innerHeight: w.innerHeight },
    navigator: g.navigator,
    fetch: typeof g.fetch === "function" ? g.fetch.bind(w) : undefined,
    makeBlob:
      typeof g.Blob !== "undefined"
        ? (parts: unknown[], opts: { type: string }) => new g.Blob(parts, opts)
        : undefined,
    makeImage:
      typeof g.Image !== "undefined" ? () => new g.Image() : undefined,
    now: () => Date.now(),
    uuid:
      typeof g.crypto?.randomUUID === "function"
        ? () => g.crypto.randomUUID()
        : undefined,
    // Defer the advanced fingerprint pass to idle: requestIdleCallback when
    // available, else a macrotask via setTimeout(…, 0). Either way the auto
    // pageview has already shipped coarse-only off the synchronous path.
    ric:
      typeof g.requestIdleCallback === "function"
        ? (cb: () => void) => g.requestIdleCallback(cb)
        : (cb: () => void) => g.setTimeout(cb, 0),
  });
}
