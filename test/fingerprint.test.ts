import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalizeFingerprint,
  FP_ADVANCED_KEYS,
  FP_COMPONENT_KEYS,
  FP_PAYLOAD_KEY,
  hashFingerprint,
  readFingerprintComponents,
  stripAdvancedFingerprint,
} from "../src/fingerprint.js";
import {
  ADVANCED_SIGNAL_KEYS,
  FINGERPRINT_CATALOG,
} from "../client/src/fingerprint.js";

const PEPPER = "s3cr3t-pepper";

const SAMPLE = {
  language: "en-US",
  languages: ["en-US", "en"],
  platform: "MacIntel",
  timezone: "America/New_York",
  screenWidth: 2560,
  screenHeight: 1440,
  colorDepth: 30,
  pixelRatio: 2,
  hardwareConcurrency: 10,
};

describe("canonicalizeFingerprint", () => {
  it("is key-order-independent and stable", () => {
    const a = canonicalizeFingerprint({ platform: "MacIntel", language: "en" });
    const b = canonicalizeFingerprint({ language: "en", platform: "MacIntel" });
    expect(a).toBe(b);
    expect(a).toBe("language=en&platform=MacIntel");
  });

  it("joins array signals deterministically", () => {
    const s = canonicalizeFingerprint({ languages: ["en-US", "en"] });
    expect(s).toBe("languages=en-US,en");
  });

  it("coerces and trims non-string values", () => {
    const s = canonicalizeFingerprint({ colorDepth: 24, platform: "  X  " });
    expect(s).toBe("colorDepth=24&platform=X");
  });

  it("ignores keys outside the whitelist", () => {
    const s = canonicalizeFingerprint({ language: "en", evil: "inject" });
    expect(s).toBe("language=en");
  });

  it("skips empty / null / undefined values", () => {
    const s = canonicalizeFingerprint({
      language: "en",
      platform: "",
      timezone: null,
      colorDepth: undefined,
    });
    expect(s).toBe("language=en");
  });

  it("returns null for an empty / absent / non-object bag", () => {
    expect(canonicalizeFingerprint({})).toBeNull();
    expect(canonicalizeFingerprint(null)).toBeNull();
    expect(canonicalizeFingerprint(undefined)).toBeNull();
    expect(canonicalizeFingerprint([1, 2, 3])).toBeNull();
    expect(canonicalizeFingerprint("nope")).toBeNull();
    expect(canonicalizeFingerprint({ notWhitelisted: "x" })).toBeNull();
  });
});

describe("hashFingerprint", () => {
  it("matches an independently computed HMAC over the canonical string", () => {
    const canonical = canonicalizeFingerprint(SAMPLE)!;
    const expected = createHmac("sha256", PEPPER)
      .update(canonical, "utf8")
      .digest("hex");
    const digest = hashFingerprint(SAMPLE, PEPPER);
    expect(digest).toBe(expected);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is key-order-independent (same hash for reordered bags)", () => {
    expect(hashFingerprint({ a: 1, language: "en", platform: "X" }, PEPPER)).toBe(
      hashFingerprint({ platform: "X", language: "en" }, PEPPER),
    );
  });

  it("produces distinct hashes for distinct component bags", () => {
    expect(hashFingerprint({ language: "en" }, PEPPER)).not.toBe(
      hashFingerprint({ language: "fr" }, PEPPER),
    );
  });

  it("fails closed with no pepper", () => {
    expect(hashFingerprint(SAMPLE, undefined)).toBeNull();
    expect(hashFingerprint(SAMPLE, "")).toBeNull();
  });

  it("returns null for an empty / absent bag even when peppered", () => {
    expect(hashFingerprint({}, PEPPER)).toBeNull();
    expect(hashFingerprint(undefined, PEPPER)).toBeNull();
  });
});

describe("readFingerprintComponents", () => {
  it("reads the fp block from the body", () => {
    const fp = { language: "en" };
    expect(readFingerprintComponents({ [FP_PAYLOAD_KEY]: fp })).toEqual(fp);
  });

  it("falls back to the query when the body has no fp block", () => {
    const fp = { language: "en" };
    expect(readFingerprintComponents({ event_name: "x" }, { fp })).toEqual(fp);
  });

  it("prefers the body fp over the query fp", () => {
    expect(
      readFingerprintComponents({ fp: { language: "body" } }, { fp: { language: "query" } }),
    ).toEqual({ language: "body" });
  });

  it("returns undefined when neither carries an fp block", () => {
    expect(readFingerprintComponents({ event_name: "x" })).toBeUndefined();
    expect(readFingerprintComponents(null, {})).toBeUndefined();
  });
});

describe("stripAdvancedFingerprint", () => {
  it("removes advanced signals but keeps coarse ones", () => {
    const body = {
      event_name: "pageview",
      fp: { language: "en", canvas: "data:image/png;base64,AAAA", webglVendor: "Acme" },
    };
    expect(stripAdvancedFingerprint(body)).toEqual({
      event_name: "pageview",
      fp: { language: "en" },
    });
  });

  it("never mutates the original body", () => {
    const body = { fp: { language: "en", canvas: "x" } };
    const snapshot = JSON.parse(JSON.stringify(body));
    stripAdvancedFingerprint(body);
    expect(body).toEqual(snapshot);
  });

  it("passes through a body with no fp block or a non-object body", () => {
    expect(stripAdvancedFingerprint({ event_name: "x" })).toEqual({ event_name: "x" });
    expect(stripAdvancedFingerprint([1, 2, 3])).toEqual([1, 2, 3]);
    expect(stripAdvancedFingerprint(null)).toBeNull();
  });
});

describe("client/server whitelist parity", () => {
  const componentSet = new Set<string>(FP_COMPONENT_KEYS);
  const advancedSet = new Set<string>(FP_ADVANCED_KEYS);

  it("every client catalog key is a whitelisted server component", () => {
    for (const spec of FINGERPRINT_CATALOG) {
      expect(componentSet.has(spec.key)).toBe(true);
    }
  });

  it("every client advanced key is a server advanced key", () => {
    for (const key of ADVANCED_SIGNAL_KEYS) {
      expect(advancedSet.has(key)).toBe(true);
    }
    // advanced keys are a subset of the component whitelist.
    for (const key of ADVANCED_SIGNAL_KEYS) {
      expect(componentSet.has(key)).toBe(true);
    }
  });

  it("client coarse keys never appear in the server advanced set", () => {
    const coarse = FINGERPRINT_CATALOG.filter((s) => s.tier === "coarse");
    for (const spec of coarse) {
      expect(advancedSet.has(spec.key)).toBe(false);
    }
  });

  it("canonicalization is unaffected by the expanded key set", () => {
    // A bag using several new coarse + advanced keys still canonicalizes
    // deterministically and key-order-independently.
    const bag = {
      vendor: "Google Inc.",
      cookieEnabled: true,
      colorScheme: "dark",
      screenOrientation: "landscape-primary",
      webglRenderer: "Acme Renderer",
      audio: "44100,-24,30,12,0.003,0.25",
      fonts: "10,20,30",
    };
    const reordered = {
      fonts: "10,20,30",
      audio: "44100,-24,30,12,0.003,0.25",
      colorScheme: "dark",
      cookieEnabled: true,
      webglRenderer: "Acme Renderer",
      screenOrientation: "landscape-primary",
      vendor: "Google Inc.",
    };
    expect(canonicalizeFingerprint(bag)).toBe(canonicalizeFingerprint(reordered));
    expect(canonicalizeFingerprint(bag)).toContain("cookieEnabled=true");
    expect(canonicalizeFingerprint(bag)).toContain("colorScheme=dark");
  });
});
