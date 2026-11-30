import { describe, expect, it } from "vitest";
import {
  ADVANCED_SIGNAL_KEYS,
  collectAdvanced,
  collectCoarse,
  collectFingerprint,
  FINGERPRINT_CATALOG,
  type FingerprintEnv,
} from "../client/src/fingerprint.js";

function baseEnv(): FingerprintEnv {
  return {
    navigator: {
      language: "en-US",
      languages: ["en-US", "en"],
      platform: "MacIntel",
      hardwareConcurrency: 10,
      deviceMemory: 8,
      maxTouchPoints: 0,
      cookieEnabled: true,
      vendor: "Google Inc.",
    },
    screen: {
      width: 2560,
      height: 1440,
      availWidth: 2560,
      availHeight: 1400,
      colorDepth: 30,
      orientation: { type: "landscape-primary" },
    },
    window: {
      devicePixelRatio: 2,
      // dark scheme matches; reduced-motion does not.
      matchMedia: (q: string) => ({ matches: q === "(prefers-color-scheme: dark)" }),
    },
    Intl: {
      DateTimeFormat: () => ({
        resolvedOptions: () => ({ timeZone: "America/New_York" }),
      }),
    },
  };
}

/** A window fake exposing the OfflineAudioContext used by the audio signal. */
function withAudio(env: FingerprintEnv): FingerprintEnv {
  return {
    ...env,
    window: {
      ...(env.window ?? {}),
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
  };
}

describe("collectCoarse", () => {
  it("collects the coarse signals deterministically", () => {
    const components = collectCoarse(baseEnv());
    expect(components).toEqual({
      language: "en-US",
      languages: "en-US,en",
      platform: "MacIntel",
      timezone: "America/New_York",
      screenWidth: 2560,
      screenHeight: 1440,
      screenAvailWidth: 2560,
      screenAvailHeight: 1400,
      colorDepth: 30,
      pixelRatio: 2,
      hardwareConcurrency: 10,
      deviceMemory: 8,
      maxTouchPoints: 0,
      cookieEnabled: true,
      vendor: "Google Inc.",
      colorScheme: "dark",
      reducedMotion: false,
      screenOrientation: "landscape-primary",
    });
  });

  it("is deterministic across repeated calls with the same env", () => {
    const env = baseEnv();
    expect(collectCoarse(env)).toEqual(collectCoarse(env));
  });

  it("omits absent / empty signals rather than emitting null", () => {
    const components = collectCoarse({
      navigator: { language: "en", platform: "" },
      screen: {},
    });
    expect(components).toEqual({ language: "en" });
    expect("platform" in components).toBe(false);
    expect("timezone" in components).toBe(false);
    expect("colorScheme" in components).toBe(false);
    expect("reducedMotion" in components).toBe(false);
    expect("cookieEnabled" in components).toBe(false);
  });

  it("survives a totally empty environment", () => {
    expect(collectCoarse({})).toEqual({});
    expect(collectFingerprint({})).toEqual({});
    expect(collectAdvanced({})).toEqual({});
  });

  it("guards against Intl throwing", () => {
    const env: FingerprintEnv = {
      navigator: { language: "en" },
      Intl: {
        DateTimeFormat: () => {
          throw new Error("no Intl");
        },
      },
    };
    expect(collectCoarse(env)).toEqual({ language: "en" });
  });

  it("guards against matchMedia throwing", () => {
    const env: FingerprintEnv = {
      navigator: { language: "en" },
      window: {
        matchMedia: () => {
          throw new Error("blocked");
        },
      },
    };
    expect(collectCoarse(env)).toEqual({ language: "en" });
  });

  it("resolves light color scheme and reduced motion", () => {
    const env = baseEnv();
    env.window = {
      matchMedia: (q: string) => ({
        matches:
          q === "(prefers-color-scheme: light)" ||
          q === "(prefers-reduced-motion: reduce)",
      }),
    };
    const c = collectCoarse(env);
    expect(c.colorScheme).toBe("light");
    expect(c.reducedMotion).toBe(true);
  });
});

describe("collectAdvanced", () => {
  it("collects the high-entropy signals from a fake DOM", () => {
    const env = withAudio(baseEnv());
    env.document = fakeDocument();
    const adv = collectAdvanced(env);
    expect(adv.canvas).toBe("data:image/png;base64,CANVAS");
    expect(adv.webglVendor).toBe("Acme GPU");
    expect(adv.webglRenderer).toBe("Acme Renderer");
    expect(adv.audio).toBe("44100,-24,30,12,0.003,0.25");
    expect(adv.fonts).toMatch(/^\d+(,\d+)*$/);
    // exactly the advanced keys, nothing coarse.
    expect(Object.keys(adv).sort()).toEqual([...ADVANCED_SIGNAL_KEYS].sort());
  });

  it("degrades every advanced signal to omitted when the API is missing", () => {
    // No document (canvas/webgl/fonts) and no OfflineAudioContext (audio).
    const adv = collectAdvanced(baseEnv());
    for (const key of ADVANCED_SIGNAL_KEYS) {
      expect(key in adv).toBe(false);
    }
  });

  it("degrades individual signals when their API throws", () => {
    const env = withAudio(baseEnv());
    env.document = {
      createElement: () => {
        throw new Error("blocked");
      },
    };
    const adv = collectAdvanced(env);
    // audio still succeeds (window ctor), DOM-backed ones fail closed.
    expect("canvas" in adv).toBe(false);
    expect("webglVendor" in adv).toBe(false);
    expect("webglRenderer" in adv).toBe(false);
    expect("fonts" in adv).toBe(false);
    expect(adv.audio).toBe("44100,-24,30,12,0.003,0.25");
  });
});

describe("collectFingerprint (wrapper)", () => {
  it("omits advanced signals unless opted in", () => {
    const env = withAudio(baseEnv());
    env.document = fakeDocument();
    const off = collectFingerprint(env);
    for (const key of ADVANCED_SIGNAL_KEYS) expect(key in off).toBe(false);
    // still carries the coarse bag.
    expect(off.language).toBe("en-US");

    const on = collectFingerprint(env, { advanced: true });
    expect(on.canvas).toBe("data:image/png;base64,CANVAS");
    expect(on.webglRenderer).toBe("Acme Renderer");
    expect(on.audio).toBe("44100,-24,30,12,0.003,0.25");
    // coarse + advanced together.
    expect(on.language).toBe("en-US");
  });

  it("degrades advanced signals when the document/API is missing", () => {
    const on = collectFingerprint(baseEnv(), { advanced: true });
    for (const key of ADVANCED_SIGNAL_KEYS) expect(key in on).toBe(false);
  });
});

describe("catalog integrity", () => {
  it("has unique keys and non-empty tiers", () => {
    const keys = FINGERPRINT_CATALOG.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(FINGERPRINT_CATALOG.some((s) => s.tier === "coarse")).toBe(true);
    expect(FINGERPRINT_CATALOG.some((s) => s.tier === "advanced")).toBe(true);
  });

  it("ADVANCED_SIGNAL_KEYS is exactly the advanced tier", () => {
    const advanced = FINGERPRINT_CATALOG.filter((s) => s.tier === "advanced").map(
      (s) => s.key,
    );
    expect([...ADVANCED_SIGNAL_KEYS]).toEqual(advanced);
  });
});

/** Minimal fake DOM exposing canvas 2d (+ measureText), webgl debug-renderer. */
function fakeDocument(): FingerprintEnv["document"] {
  return {
    createElement: () => {
      const ctx2d: Record<string, unknown> = {
        textBaseline: "",
        font: "",
        fillText: () => {},
      };
      ctx2d.measureText = (_t: string) => ({
        width: String(ctx2d.font).length,
      });
      return {
        getContext: (type: string) => {
          if (type === "2d") return ctx2d;
          if (type === "webgl" || type === "experimental-webgl") {
            return {
              getExtension: () => ({
                UNMASKED_VENDOR_WEBGL: 37445,
                UNMASKED_RENDERER_WEBGL: 37446,
              }),
              getParameter: (p: number) =>
                p === 37445 ? "Acme GPU" : p === 37446 ? "Acme Renderer" : undefined,
            };
          }
          return null;
        },
        toDataURL: () => "data:image/png;base64,CANVAS",
      };
    },
  };
}
