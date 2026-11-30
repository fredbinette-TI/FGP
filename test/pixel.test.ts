import { describe, expect, it, vi } from "vitest";
import {
  collectConsent,
  collectContext,
  createTracker,
  drainQueue,
  init,
  isDenied,
  makeDispatcher,
  mintEventId,
  parseConfig,
  sendEvent,
  toBeaconQuery,
  type EventPayload,
  type PixelConfig,
  type PixelEnv,
} from "../client/src/pixel.js";
import {
  ADVANCED_SIGNAL_KEYS,
  type FingerprintEnv,
} from "../client/src/fingerprint.js";

const FIXED_MS = Date.UTC(2026, 6, 15, 12, 0, 0);
/** A fixed, well-formed UUID v4 the fake `uuid` injector returns. */
const FIXED_UUID = "22222222-2222-4222-8222-222222222222";
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A capturing fake environment. Transports record what they were handed and
 *  can be selectively disabled to exercise the ladder. */
function fakeEnv(
  opts: {
    dataset?: Record<string, string | undefined>;
    src?: string;
    beacon?: boolean;
    fetch?: boolean;
    img?: boolean;
    queue?: unknown[];
    /** Inject a fixed `uuid` factory. `false` omits it (older-engine path). */
    uuid?: boolean;
  } = {},
): PixelEnv & {
  sent: { transport: string; url: string; body?: string; init?: any }[];
  host: { fgp?: any };
  /** Captured idle callbacks (the injected `ric`); run them via `flushIdle`. */
  idle: (() => void)[];
} {
  const sent: { transport: string; url: string; body?: string; init?: any }[] = [];
  const host: { fgp?: any } = opts.queue ? { fgp: { q: opts.queue } } : {};
  // Capture idle callbacks rather than run them, so tests control when the
  // advanced fingerprint pass fires (proving the first event is coarse-only).
  const idle: (() => void)[] = [];
  const env: any = {
    host,
    currentScript: { dataset: opts.dataset ?? {}, src: opts.src },
    fpEnv: {
      navigator: { language: "en-US", platform: "MacIntel" },
      screen: { width: 1024 },
    },
    location: { href: "https://tenant.example/page" },
    document: { referrer: "https://ref.example/from", title: "Tenant Home" },
    window: { innerWidth: 1440, innerHeight: 900 },
    now: () => FIXED_MS,
    uuid: (opts.uuid ?? true) ? () => FIXED_UUID : undefined,
    ric: (cb: () => void) => idle.push(cb),
    idle,
    sent,
  };
  if (opts.beacon ?? false) {
    env.navigator = {
      sendBeacon: (url: string, data: unknown) => {
        sent.push({ transport: "beacon", url, body: String((data as any)?.__body ?? data) });
        return true;
      },
    };
    env.makeBlob = (parts: unknown[], o: { type: string }) => ({
      __body: parts.join(""),
      type: o.type,
    });
  }
  if (opts.fetch ?? false) {
    env.fetch = (url: string, i: Record<string, unknown>) => {
      sent.push({ transport: "fetch", url, body: i.body as string, init: i });
    };
  }
  if (opts.img ?? false) {
    env.makeImage = () => {
      const img: { src: string } = { src: "" };
      Object.defineProperty(img, "src", {
        set(v: string) {
          sent.push({ transport: "img", url: v });
        },
        get() {
          return "";
        },
      });
      return img;
    };
  }
  return env;
}

/** Run and clear all captured idle callbacks (the deferred advanced pass). */
function flushIdle(env: { idle: (() => void)[] }): void {
  env.idle.splice(0).forEach((cb) => cb());
}

/** A fingerprint env with a fake DOM + audio so the advanced collectors succeed. */
function advancedFpEnv(): FingerprintEnv {
  return {
    navigator: { language: "en-US", platform: "MacIntel" },
    screen: { width: 1024 },
    window: {
      OfflineAudioContext: function (this: Record<string, unknown>) {
        this.sampleRate = 44100;
        this.createDynamicsCompressor = () => ({
          threshold: { value: -24 },
          knee: { value: 30 },
          ratio: { value: 12 },
          attack: { value: 0.003 },
          release: { value: 0.25 },
        });
      } as unknown as new () => unknown,
    },
    document: {
      createElement: () => {
        const ctx2d: Record<string, unknown> = { font: "", fillText: () => {} };
        ctx2d.measureText = () => ({ width: String(ctx2d.font).length });
        return {
          getContext: (type: string) =>
            type === "2d"
              ? ctx2d
              : {
                  getExtension: () => ({
                    UNMASKED_VENDOR_WEBGL: 37445,
                    UNMASKED_RENDERER_WEBGL: 37446,
                  }),
                  getParameter: (p: number) =>
                    p === 37445 ? "Acme GPU" : p === 37446 ? "Acme Renderer" : "",
                },
          toDataURL: () => "data:image/png;base64,CANVAS",
        };
      },
    },
  };
}

describe("parseConfig", () => {
  it("reads data-* attributes", () => {
    const config = parseConfig({
      dataset: {
        pixelId: "px_1",
        accountId: "acct_9",
        endpoint: "https://collect.example/e",
        fpAdvanced: "",
      },
      src: "https://cdn.example/pixel.js",
    });
    expect(config).toEqual<PixelConfig>({
      pixelId: "px_1",
      accountId: "acct_9",
      endpoint: "https://collect.example/e",
      advanced: true,
    });
  });

  it("derives the endpoint from the script origin when data-endpoint is absent", () => {
    const config = parseConfig({
      dataset: { pixelId: "px_1" },
      src: "https://gw.example/assets/pixel.js",
    });
    expect(config.endpoint).toBe("https://gw.example/e");
    expect(config.advanced).toBe(false);
  });

  it("defaults advanced off and endpoint to /e with no usable src", () => {
    const config = parseConfig({ dataset: {} });
    expect(config.endpoint).toBe("/e");
    expect(config.advanced).toBe(false);
  });

  it("treats data-fp-advanced=\"false\" as opted out", () => {
    expect(parseConfig({ dataset: { fpAdvanced: "false" } }).advanced).toBe(false);
  });

  it("tolerates a null script element", () => {
    expect(parseConfig(null).endpoint).toBe("/e");
  });
});

describe("sendEvent transport ladder", () => {
  const payload: EventPayload = {
    event_name: "pageview",
    pixel_id: "px_1",
    account_id: null,
    event_timestamp: "2026-07-15T12:00:00.000Z",
    fp: { language: "en" },
  };

  it("prefers sendBeacon when available", () => {
    const env = fakeEnv({ beacon: true, fetch: true, img: true });
    expect(sendEvent(env, "https://c.example/e", payload)).toBe("beacon");
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0].transport).toBe("beacon");
  });

  it("falls back to credentialed keepalive fetch when beacon is unavailable", () => {
    const env = fakeEnv({ fetch: true, img: true });
    expect(sendEvent(env, "https://c.example/e", payload)).toBe("fetch");
    expect(env.sent[0].transport).toBe("fetch");
    expect(env.sent[0].init.credentials).toBe("include");
    expect(env.sent[0].init.keepalive).toBe(true);
    expect(env.sent[0].init.method).toBe("POST");
  });

  it("falls back to the img GET beacon as a last resort", () => {
    const env = fakeEnv({ img: true });
    expect(sendEvent(env, "https://c.example/e", payload)).toBe("img");
    expect(env.sent[0].transport).toBe("img");
    expect(env.sent[0].url).toContain("https://c.example/e?");
    expect(env.sent[0].url).toContain("event_name=pageview");
    expect(env.sent[0].url).toContain("fp%5Blanguage%5D=en");
  });

  it("returns 'none' when no transport is available", () => {
    const env = fakeEnv({});
    expect(sendEvent(env, "https://c.example/e", payload)).toBe("none");
    expect(env.sent).toHaveLength(0);
  });

  it("falls through to fetch when sendBeacon returns false", () => {
    const env = fakeEnv({ fetch: true });
    env.navigator = { sendBeacon: () => false };
    (env as any).makeBlob = (p: unknown[], o: { type: string }) => ({ p, o });
    expect(sendEvent(env, "https://c.example/e", payload)).toBe("fetch");
  });
});

describe("toBeaconQuery", () => {
  it("drops advanced fp signals and encodes coarse ones as fp[key]", () => {
    const q = toBeaconQuery({
      event_name: "pageview",
      pixel_id: "px_1",
      account_id: null,
      event_timestamp: "2026-07-15T12:00:00.000Z",
      fp: { language: "en", canvas: "BIG", webglVendor: "GPU" },
    });
    expect(q).toContain("event_name=pageview");
    expect(q).toContain("pixel_id=px_1");
    expect(q).toContain("fp%5Blanguage%5D=en");
    expect(q).not.toContain("canvas");
    expect(q).not.toContain("webglVendor");
    // null fields are omitted.
    expect(q).not.toContain("account_id");
  });

  it("drops every advanced signal key (GET_DROP_KEYS derived from the catalog)", () => {
    const fp: Record<string, unknown> = { language: "en" };
    for (const k of ADVANCED_SIGNAL_KEYS) fp[k] = "SECRET-" + k;
    const q = toBeaconQuery({
      event_name: "pageview",
      pixel_id: "px_1",
      account_id: null,
      event_timestamp: "t",
      fp,
    });
    expect(q).toContain("fp%5Blanguage%5D=en");
    for (const k of ADVANCED_SIGNAL_KEYS) {
      expect(q).not.toContain(k);
      expect(q).not.toContain("SECRET-" + k);
    }
    // sanity: the catalog actually has advanced keys to drop.
    expect(ADVANCED_SIGNAL_KEYS.length).toBeGreaterThan(0);
  });

  it("caps the URL length by dropping later params", () => {
    const fp: Record<string, unknown> = {};
    for (let i = 0; i < 500; i++) fp["k" + i] = "v".repeat(20);
    const q = toBeaconQuery({
      event_name: "pageview",
      pixel_id: "px_1",
      account_id: null,
      event_timestamp: "t",
      fp,
    });
    expect(q.length).toBeLessThanOrEqual(1800);
    // the always-present event_name survives the cap.
    expect(q).toContain("event_name=pageview");
  });

  it("bracket-encodes nested listing/vehicle objects one level deep (FGP-33)", () => {
    const q = toBeaconQuery({
      event_name: "lead",
      pixel_id: "px_1",
      account_id: null,
      event_timestamp: "t",
      fp: {},
      lead_value: 5000,
      listing: { id: "L1", price: "42999" },
      vehicle: { make: "Acme", model: "X" },
    });
    // lead_value is scalar and rides as a top-level param.
    expect(q).toContain("lead_value=5000");
    // listing/vehicle reconstruct as listing[key]=… so the server's qs parser
    // rebuilds the object (never the "[object Object]" String() default).
    expect(q).toContain("listing%5Bid%5D=L1");
    expect(q).toContain("listing%5Bprice%5D=42999");
    expect(q).toContain("vehicle%5Bmake%5D=Acme");
    expect(q).toContain("vehicle%5Bmodel%5D=X");
    expect(q).not.toContain("object%20Object");
  });

  it("respects GET_URL_MAX while bracket-encoding a large listing", () => {
    const listing: Record<string, unknown> = {};
    for (let i = 0; i < 500; i++) listing["k" + i] = "v".repeat(20);
    const q = toBeaconQuery({
      event_name: "lead",
      pixel_id: "px_1",
      account_id: null,
      event_timestamp: "t",
      fp: {},
      listing,
    });
    expect(q.length).toBeLessThanOrEqual(1800);
    expect(q).toContain("event_name=lead");
  });
});

describe("commerce fields on the POST path (FGP-33)", () => {
  it("track merges lead_value/listing/vehicle props onto the POST body", () => {
    const env = fakeEnv({ fetch: true });
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("lead", {
      lead_value: 5000,
      listing: { id: "L1", price: 42999 },
      vehicle: { make: "Acme", model: "X" },
    });
    const body = JSON.parse(env.sent[0].body!);
    expect(body.event_name).toBe("lead");
    expect(body.lead_value).toBe(5000);
    expect(body.listing).toEqual({ id: "L1", price: 42999 });
    expect(body.vehicle).toEqual({ make: "Acme", model: "X" });
    // reserved fields stay non-overridable even alongside commerce props.
    expect(typeof body.fp).toBe("object");
    expect(body.event_id).toBe(FIXED_UUID);
  });
});

describe("dispatcher + queue draining", () => {
  it("routes track and pageview commands to the tracker", () => {
    const tracker = { track: vi.fn(), pageview: vi.fn() };
    const dispatch = makeDispatcher(tracker as any);
    dispatch("track", "signup", { plan: "pro" });
    dispatch("pageview");
    dispatch("unknown", 1);
    expect(tracker.track).toHaveBeenCalledWith("signup", { plan: "pro" });
    expect(tracker.pageview).toHaveBeenCalledWith(undefined);
  });

  it("replays a buffered queue in order", () => {
    const tracker = { track: vi.fn(), pageview: vi.fn() };
    const dispatch = makeDispatcher(tracker as any);
    // entries mimic `arguments` objects pushed by the loader snippet.
    drainQueue(
      [["track", "a"], ["track", "b", { x: 1 }]],
      dispatch,
    );
    expect(tracker.track).toHaveBeenNthCalledWith(1, "a", undefined);
    expect(tracker.track).toHaveBeenNthCalledWith(2, "b", { x: 1 });
  });
});

describe("createTracker", () => {
  it("builds a payload with config + injected clock + fingerprint", () => {
    const env = fakeEnv({ fetch: true, dataset: { pixelId: "px_1", accountId: "a" } });
    const config = parseConfig(env.currentScript);
    const tracker = createTracker(config, env);
    tracker.track("signup", { plan: "pro" });

    const body = JSON.parse(env.sent[0].body!);
    expect(body.event_name).toBe("signup");
    expect(body.pixel_id).toBe("px_1");
    expect(body.account_id).toBe("a");
    expect(body.plan).toBe("pro");
    expect(body.event_timestamp).toBe("2026-07-15T12:00:00.000Z");
    expect(body.fp).toEqual({ language: "en-US", platform: "MacIntel", screenWidth: 1024 });
  });

  it("props cannot overwrite the fp block", () => {
    const env = fakeEnv({ fetch: true });
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("x", { fp: "injected" } as any);
    const body = JSON.parse(env.sent[0].body!);
    expect(typeof body.fp).toBe("object");
  });
});

describe("collectContext (cheap signals)", () => {
  it("surfaces page_url, referrer, title, and viewport from the env", () => {
    const env = fakeEnv();
    expect(collectContext(env)).toEqual({
      page_url: "https://tenant.example/page",
      referrer: "https://ref.example/from",
      title: "Tenant Home",
      viewport_width: 1440,
      viewport_height: 900,
    });
  });

  it("omits empty / missing / non-finite signals", () => {
    const env = fakeEnv();
    env.location = { href: "" };
    env.document = { referrer: "", title: undefined };
    env.window = { innerWidth: 0, innerHeight: Number.NaN };
    // innerWidth 0 is finite and kept; the rest drop.
    expect(collectContext(env)).toEqual({ viewport_width: 0 });
  });

  it("returns an empty object with no page-context sources at all", () => {
    const env = fakeEnv();
    env.location = undefined;
    env.document = undefined;
    env.window = undefined;
    expect(collectContext(env)).toEqual({});
  });
});

describe("cheap signals in the payload", () => {
  it("carries the page context on every event", () => {
    const env = fakeEnv({ fetch: true });
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("signup");
    const body = JSON.parse(env.sent[0].body!);
    expect(body.page_url).toBe("https://tenant.example/page");
    expect(body.referrer).toBe("https://ref.example/from");
    expect(body.title).toBe("Tenant Home");
    expect(body.viewport_width).toBe(1440);
    expect(body.viewport_height).toBe(900);
  });

  it("lets a tenant override page_url (SPA route) but not fp/consent/event_id", () => {
    const env = fakeEnv({ fetch: true });
    env.navigator = { globalPrivacyControl: true };
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("route", {
      page_url: "https://tenant.example/spa/route",
      fp: "hijack",
      consent: "hijack",
      event_id: "hijack",
    } as any);
    const body = JSON.parse(env.sent[0].body!);
    // page_url override honored...
    expect(body.page_url).toBe("https://tenant.example/spa/route");
    // ...but the reserved fields stay non-overridable.
    expect(typeof body.fp).toBe("object");
    expect(body.consent).toEqual({ gpc: true });
    expect(body.event_id).toBe(FIXED_UUID);
  });
});

describe("isDenied (client-side consent gate)", () => {
  it("is false for an absent signal (server default governs)", () => {
    expect(isDenied(undefined)).toBe(false);
    expect(isDenied({})).toBe(false);
    expect(isDenied({ state: "granted" })).toBe(false);
    expect(isDenied({ dnt: "0" })).toBe(false);
  });

  it("is true only for a positive objection", () => {
    expect(isDenied({ state: "denied" })).toBe(true);
    expect(isDenied({ gpc: true })).toBe(true);
    expect(isDenied({ dnt: "1" })).toBe(true);
  });
});

describe("consent gate withholds the fingerprint at the edge", () => {
  // A fpEnv whose document.createElement records every call — proves the
  // advanced canvas/webgl collectors never run under a positive objection.
  function spyingEnv(dataset: Record<string, string | undefined>) {
    const env = fakeEnv({ fetch: true, dataset });
    const createElement = vi.fn(() => ({
      getContext: () => null,
      toDataURL: () => "data:",
    }));
    env.fpEnv = { ...env.fpEnv, document: { createElement } };
    return { env, createElement };
  }

  for (const signal of [
    { label: "explicit denied", nav: {}, state: "denied" as const },
    { label: "GPC", nav: { globalPrivacyControl: true }, state: undefined },
    { label: "DNT", nav: { doNotTrack: "1" }, state: undefined },
  ]) {
    it(`omits fp and skips advanced collectors on ${signal.label}`, () => {
      const { env, createElement } = spyingEnv({ fpAdvanced: "" });
      env.navigator = signal.nav as any;
      const tracker = createTracker(parseConfig(env.currentScript), env);
      if (signal.state) tracker.setConsent(signal.state);
      // Schedule + fire the idle pass: it must re-check consent and never run
      // the advanced collectors under a positive objection (defense-in-depth).
      tracker.scheduleAdvanced();
      flushIdle(env);
      tracker.track("pageview");

      const body = JSON.parse(env.sent[0].body!);
      expect(body.fp).toEqual({});
      // advanced collectors (canvas/webgl/fonts) never touched the DOM.
      expect(createElement).not.toHaveBeenCalled();
      // the event + consent object still flow so the server decides.
      expect(env.sent).toHaveLength(1);
      expect(body.consent).toBeTruthy();
      // cheap context still present — it is not device fingerprinting.
      expect(body.page_url).toBe("https://tenant.example/page");
    });
  }

  it("still collects fp when the objection is absent or granted", () => {
    const { env, createElement } = spyingEnv({ fpAdvanced: "" });
    const tracker = createTracker(parseConfig(env.currentScript), env);
    // The idle pass runs the advanced collectors when consent is not objected.
    tracker.scheduleAdvanced();
    flushIdle(env);
    tracker.track("pageview");
    const body = JSON.parse(env.sent[0].body!);
    expect(Object.keys(body.fp).length).toBeGreaterThan(0);
    // advanced signals were attempted through the idle scheduler.
    expect(createElement).toHaveBeenCalled();
  });
});

describe("advanced signals (idle-deferred)", () => {
  it("ships the auto pageview coarse-only, then enriches later events at idle", () => {
    const env = fakeEnv({ fetch: true, dataset: { pixelId: "px_1", fpAdvanced: "" } });
    env.fpEnv = advancedFpEnv();
    const { tracker } = init(env);

    // 1) auto pageview fired synchronously — coarse only, no advanced keys yet.
    const first = JSON.parse(env.sent[0].body!);
    expect(first.event_name).toBe("pageview");
    expect(first.fp.language).toBe("en-US");
    for (const k of ADVANCED_SIGNAL_KEYS) expect(k in first.fp).toBe(false);
    // the idle pass was scheduled but has not run.
    expect(env.idle.length).toBe(1);

    // 2) idle resolves → advanced bag cached → rides subsequent events.
    flushIdle(env);
    tracker.track("click");
    const second = JSON.parse(env.sent[1].body!);
    expect(second.fp.language).toBe("en-US");
    expect(second.fp.canvas).toBe("data:image/png;base64,CANVAS");
    expect(second.fp.webglRenderer).toBe("Acme Renderer");
    expect(second.fp.audio).toBe("44100,-24,30,12,0.003,0.25");
    expect(second.fp.fonts).toMatch(/^\d+(,\d+)*$/);
  });

  it("does not schedule the idle pass when advanced is opted out", () => {
    const env = fakeEnv({ fetch: true, dataset: { pixelId: "px_1" } });
    env.fpEnv = advancedFpEnv();
    const { tracker } = init(env);
    // advanced off → nothing scheduled, and no advanced key ever appears.
    expect(env.idle.length).toBe(0);
    flushIdle(env);
    tracker.track("click");
    const body = JSON.parse(env.sent[1].body!);
    for (const k of ADVANCED_SIGNAL_KEYS) expect(k in body.fp).toBe(false);
  });

  it("collects the advanced pass only once (memoized)", () => {
    const env = fakeEnv({ fetch: true, dataset: { fpAdvanced: "" } });
    let contexts = 0;
    env.fpEnv = {
      ...advancedFpEnv(),
      document: {
        createElement: () => {
          contexts++;
          return { getContext: () => null, toDataURL: () => "" };
        },
      },
    };
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.scheduleAdvanced();
    tracker.scheduleAdvanced(); // second call is a no-op (already scheduled)
    expect(env.idle.length).toBe(1);
    flushIdle(env);
    const after = contexts;
    tracker.scheduleAdvanced(); // already cached → no new scheduling
    expect(env.idle.length).toBe(0);
    expect(contexts).toBe(after);
  });
});

describe("event_id (idempotency key)", () => {
  it("mints a v4 into the POST body, stable within a build", () => {
    const env = fakeEnv({ fetch: true });
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("pageview");
    expect(JSON.parse(env.sent[0].body!).event_id).toBe(FIXED_UUID);
    expect(FIXED_UUID).toMatch(UUID_V4_RE);
  });

  it("serializes event_id as a top-level GET param", () => {
    const env = fakeEnv({ img: true });
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("pageview");
    expect(env.sent[0].url).toContain(
      "event_id=" + FIXED_UUID,
    );
  });

  it("omits event_id gracefully when no uuid factory is injected", () => {
    const env = fakeEnv({ fetch: true, uuid: false });
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("pageview");
    expect("event_id" in JSON.parse(env.sent[0].body!)).toBe(false);
  });

  it("mintEventId tolerates a throwing / non-string factory", () => {
    const base = fakeEnv();
    expect(mintEventId({ ...base, uuid: undefined })).toBeUndefined();
    expect(
      mintEventId({
        ...base,
        uuid: () => {
          throw new Error("no entropy");
        },
      }),
    ).toBeUndefined();
    expect(mintEventId({ ...base, uuid: () => "" })).toBeUndefined();
    expect(mintEventId({ ...base, uuid: () => 5 as any })).toBeUndefined();
  });
});

describe("GET beacon budget with page context", () => {
  it("prioritizes event_name/ids/event_id ahead of long page URLs", () => {
    const longUrl = "https://tenant.example/p?q=" + "a".repeat(2000);
    const q = toBeaconQuery({
      event_name: "pageview",
      pixel_id: "px_1",
      account_id: "acct_9",
      event_timestamp: "2026-07-15T12:00:00.000Z",
      event_id: FIXED_UUID,
      page_url: longUrl,
      referrer: "https://ref.example/from",
      fp: { language: "en" },
    });
    expect(q.length).toBeLessThanOrEqual(1800);
    expect(q).toContain("event_name=pageview");
    expect(q).toContain("pixel_id=px_1");
    expect(q).toContain("account_id=acct_9");
    expect(q).toContain("event_id=" + FIXED_UUID);
  });

  it("serializes short page_url/referrer as top-level params", () => {
    const q = toBeaconQuery({
      event_name: "pageview",
      pixel_id: null,
      account_id: null,
      event_timestamp: "t",
      page_url: "https://tenant.example/page",
      referrer: "https://ref.example/from",
      fp: {},
    });
    expect(q).toContain("page_url=https%3A%2F%2Ftenant.example%2Fpage");
    expect(q).toContain("referrer=https%3A%2F%2Fref.example%2Ffrom");
  });
});

describe("collectConsent", () => {
  it("returns undefined with no explicit state and no browser signals", () => {
    expect(collectConsent(undefined, undefined)).toBeUndefined();
    expect(collectConsent({ globalPrivacyControl: false }, undefined)).toBeUndefined();
  });

  it("surfaces GPC and DNT browser signals", () => {
    expect(collectConsent({ globalPrivacyControl: true }, undefined)).toEqual({
      gpc: true,
    });
    expect(collectConsent({ doNotTrack: "1" }, undefined)).toEqual({ dnt: "1" });
  });

  it("carries an explicit tenant-set state and ignores junk", () => {
    expect(collectConsent(undefined, "denied")).toEqual({ state: "denied" });
    expect(
      collectConsent({ globalPrivacyControl: true }, "granted"),
    ).toEqual({ state: "granted", gpc: true });
  });
});

describe("consent verb + payload", () => {
  it("surfaces GPC/DNT into every event payload", () => {
    const env = fakeEnv({ fetch: true });
    env.navigator = { globalPrivacyControl: true, doNotTrack: "1" };
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("pageview");

    const body = JSON.parse(env.sent[0].body!);
    expect(body.consent).toEqual({ gpc: true, dnt: "1" });
  });

  it("fgp('consent', state) sets the explicit state on subsequent events", () => {
    const env = fakeEnv({ fetch: true });
    const tracker = createTracker(parseConfig(env.currentScript), env);
    const dispatch = makeDispatcher(tracker);

    dispatch("consent", "denied");
    tracker.track("pageview");
    expect(JSON.parse(env.sent[0].body!).consent).toEqual({ state: "denied" });

    dispatch("consent", "not-a-state"); // ignored
    tracker.track("click");
    expect(JSON.parse(env.sent[1].body!).consent).toEqual({ state: "denied" });
  });

  it("props cannot overwrite the consent block", () => {
    const env = fakeEnv({ fetch: true });
    env.navigator = { globalPrivacyControl: true };
    const tracker = createTracker(parseConfig(env.currentScript), env);
    tracker.track("x", { consent: "injected" } as any);
    expect(JSON.parse(env.sent[0].body!).consent).toEqual({ gpc: true });
  });

  it("serializes consent as consent[key] in the GET beacon fallback", () => {
    const q = toBeaconQuery({
      event_name: "pageview",
      pixel_id: null,
      account_id: null,
      event_timestamp: "t",
      fp: {},
      consent: { state: "denied", gpc: true },
    });
    expect(q).toContain("consent%5Bstate%5D=denied");
    expect(q).toContain("consent%5Bgpc%5D=true");
  });
});

describe("init", () => {
  it("installs the dispatcher, drains the queue, and auto-fires pageview", () => {
    const env = fakeEnv({
      fetch: true,
      dataset: { pixelId: "px_1" },
      queue: [["track", "buffered"]],
    });
    const { dispatcher } = init(env);

    // window.fgp is now the real dispatcher.
    expect(env.host.fgp).toBe(dispatcher);
    // buffered "track" + auto "pageview" both sent.
    const names = env.sent.map((s) => JSON.parse(s.body!).event_name);
    expect(names).toContain("buffered");
    expect(names).toContain("pageview");
  });

  it("works with no pre-load queue", () => {
    const env = fakeEnv({ fetch: true });
    init(env);
    expect(env.sent.map((s) => JSON.parse(s.body!).event_name)).toEqual(["pageview"]);
  });
});
