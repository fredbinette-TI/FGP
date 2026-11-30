import { describe, expect, it } from "vitest";
import {
  detectApplePlatform,
  scoreFingerprint,
  FP_RELINK_THRESHOLD,
  IOS_CONFIDENCE_CEIL,
} from "../src/scoring.js";

/** A rich, non-Apple bag (coarse + strong advanced signals). */
const RICH_BAG = {
  language: "en-US",
  languages: ["en-US", "en"],
  platform: "Win32",
  timezone: "America/New_York",
  screenWidth: 2560,
  screenHeight: 1440,
  colorDepth: 24,
  pixelRatio: 1,
  hardwareConcurrency: 16,
  vendor: "Google Inc.",
  canvas: "data:image/png;base64,AAAAentropydata",
  webglVendor: "Acme",
  webglRenderer: "Acme GPU 9000",
  audio: "124.04347527516074",
  fonts: "Arial,Helvetica,Times,Verdana",
};

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

describe("scoreFingerprint — fail-closed", () => {
  it("scores an empty bag as zero / not eligible", () => {
    const s = scoreFingerprint({}, { userAgent: CHROME_UA });
    expect(s.confidence).toBe(0);
    expect(s.bits).toBe(0);
    expect(s.presentCount).toBe(0);
    expect(s.relinkEligible).toBe(false);
    expect(s.iosGuarded).toBe(false);
  });

  it("fails closed on a null / non-object / array bag", () => {
    for (const bad of [null, undefined, 42, "str", [1, 2, 3]]) {
      const s = scoreFingerprint(bad, { userAgent: CHROME_UA });
      expect(s.confidence).toBe(0);
      expect(s.relinkEligible).toBe(false);
    }
  });

  it("ignores non-whitelisted keys (no confidence inflation)", () => {
    const s = scoreFingerprint(
      { evil: "x".repeat(1000), anotherJunkKey: "y" },
      { userAgent: CHROME_UA },
    );
    expect(s.presentCount).toBe(0);
    expect(s.confidence).toBe(0);
  });

  it("treats empty-string / whitespace values as absent", () => {
    const s = scoreFingerprint(
      { language: "", timezone: "   " },
      { userAgent: CHROME_UA },
    );
    expect(s.presentCount).toBe(0);
    expect(s.confidence).toBe(0);
  });

  it("never throws regardless of input", () => {
    expect(() => scoreFingerprint(undefined)).not.toThrow();
    expect(() => scoreFingerprint({ canvas: {} } as unknown)).not.toThrow();
  });
});

describe("scoreFingerprint — curve properties", () => {
  it("is deterministic for a fixed input", () => {
    const a = scoreFingerprint(RICH_BAG, { userAgent: CHROME_UA });
    const b = scoreFingerprint(RICH_BAG, { userAgent: CHROME_UA });
    expect(b).toEqual(a);
  });

  it("keeps confidence within [0,1]", () => {
    const s = scoreFingerprint(RICH_BAG, { userAgent: CHROME_UA });
    expect(s.confidence).toBeGreaterThan(0);
    expect(s.confidence).toBeLessThanOrEqual(1);
  });

  it("is monotonic — adding a signal never lowers confidence", () => {
    const base = { language: "en-US", timezone: "America/New_York" };
    const more = { ...base, canvas: "data:image/png;base64,AAA" };
    const sBase = scoreFingerprint(base, { userAgent: CHROME_UA });
    const sMore = scoreFingerprint(more, { userAgent: CHROME_UA });
    expect(sMore.confidence).toBeGreaterThan(sBase.confidence);
    expect(sMore.presentCount).toBe(sBase.presentCount + 1);
  });

  it("weights advanced signals more heavily than coarse ones", () => {
    // Same present-count (1), but the advanced signal must score higher.
    const coarse = scoreFingerprint(
      { colorDepth: 24 },
      { userAgent: CHROME_UA },
    );
    const advanced = scoreFingerprint(
      { canvas: "data:image/png;base64,AAA" },
      { userAgent: CHROME_UA },
    );
    expect(advanced.bits).toBeGreaterThan(coarse.bits);
    expect(advanced.confidence).toBeGreaterThan(coarse.confidence);
  });

  it("a coarse-only bag stays below the re-link threshold", () => {
    const coarse = scoreFingerprint(
      {
        language: "en-US",
        timezone: "America/New_York",
        screenWidth: 1920,
        screenHeight: 1080,
        colorDepth: 24,
        vendor: "Google Inc.",
      },
      { userAgent: CHROME_UA },
    );
    expect(coarse.confidence).toBeLessThan(FP_RELINK_THRESHOLD);
    expect(coarse.relinkEligible).toBe(false);
  });

  it("a rich bag with advanced signals is re-link eligible", () => {
    const s = scoreFingerprint(RICH_BAG, { userAgent: CHROME_UA });
    expect(s.confidence).toBeGreaterThanOrEqual(FP_RELINK_THRESHOLD);
    expect(s.relinkEligible).toBe(true);
  });
});

describe("detectApplePlatform", () => {
  const IOS_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) " +
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  const SAFARI_MAC_UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

  it("flags an iPhone UA", () => {
    const d = detectApplePlatform(IOS_UA, {});
    expect(d.isApple).toBe(true);
    expect(d.reason).toContain("ua:ios");
  });

  it("flags desktop Safari (anti-fingerprinting) but not Chrome", () => {
    expect(detectApplePlatform(SAFARI_MAC_UA, {}).isApple).toBe(true);
    expect(detectApplePlatform(CHROME_UA, {}).isApple).toBe(false);
  });

  it("flags iPadOS masquerading as macOS via touch points", () => {
    const d = detectApplePlatform(SAFARI_MAC_UA.replace("Safari", "X"), {
      maxTouchPoints: 5,
    });
    // (UA no longer matches Safari, but the Mac + touch combo does.)
    expect(d.isApple).toBe(true);
    expect(d.reason).toContain("ua:ipados-touch");
  });

  it("corroborates via bag hints when the UA is frozen/absent", () => {
    expect(
      detectApplePlatform("", { vendor: "Apple Computer, Inc." }).isApple,
    ).toBe(true);
    expect(detectApplePlatform("", { platform: "iPhone" }).isApple).toBe(true);
    expect(detectApplePlatform("", { platform: "MacIntel" }).isApple).toBe(true);
  });

  it("returns 'none' for a non-Apple request", () => {
    const d = detectApplePlatform(CHROME_UA, { platform: "Win32" });
    expect(d.isApple).toBe(false);
    expect(d.reason).toBe("none");
  });

  it("never throws on malformed input", () => {
    expect(() => detectApplePlatform(42, [1, 2, 3])).not.toThrow();
  });
});

describe("scoreFingerprint — Apple guard", () => {
  const IOS_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) " +
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

  it("caps confidence at the ceiling and disables re-link on iOS", () => {
    const s = scoreFingerprint(RICH_BAG, { userAgent: IOS_UA });
    expect(s.iosGuarded).toBe(true);
    expect(s.confidence).toBeLessThanOrEqual(IOS_CONFIDENCE_CEIL);
    expect(s.relinkEligible).toBe(false);
  });

  it("guards via bag hints even without an Apple UA", () => {
    const s = scoreFingerprint(
      { ...RICH_BAG, vendor: "Apple Computer, Inc." },
      { userAgent: "" },
    );
    expect(s.iosGuarded).toBe(true);
    expect(s.confidence).toBeLessThanOrEqual(IOS_CONFIDENCE_CEIL);
    expect(s.relinkEligible).toBe(false);
  });

  it("the same rich bag scores far higher off an Apple platform", () => {
    const apple = scoreFingerprint(RICH_BAG, { userAgent: IOS_UA });
    const nonApple = scoreFingerprint(RICH_BAG, { userAgent: CHROME_UA });
    expect(nonApple.confidence).toBeGreaterThan(apple.confidence);
    expect(nonApple.relinkEligible).toBe(true);
    expect(apple.relinkEligible).toBe(false);
  });
});
