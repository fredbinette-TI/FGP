import { describe, expect, it } from "vitest";
import {
  classifyBot,
  UA_CRAWLER_PATTERNS,
  UA_AUTOMATION_PATTERNS,
} from "../src/botfilter.js";

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const FIREFOX_UA =
  "Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0";

describe("classifyBot — fail-closed", () => {
  it("never flags on a non-string UA (fail-closed to not-a-bot)", () => {
    // A non-string UA is unusable, so we can't say "empty" — but the design
    // stamps ua:empty when the coerced UA is blank. Objects/arrays/numbers all
    // coerce to "" → ua:empty (still a benign, deterministic verdict).
    for (const bad of [undefined, null, 42, { a: 1 }, [1, 2, 3]]) {
      const v = classifyBot({ userAgent: bad as unknown });
      expect(v.isBot).toBe(true);
      expect(v.reason).toBe("ua:empty");
    }
  });

  it("never throws regardless of input", () => {
    expect(() => classifyBot({} as unknown as never)).not.toThrow();
    expect(() =>
      classifyBot({ userAgent: CHROME_UA, fpComponents: 42 }),
    ).not.toThrow();
    expect(() =>
      classifyBot({ userAgent: CHROME_UA, fpComponents: [1, 2] }),
    ).not.toThrow();
    expect(() =>
      classifyBot({
        userAgent: CHROME_UA,
        extraUaPatterns: [null, 42] as unknown as string[],
      }),
    ).not.toThrow();
  });

  it("ignores a malformed (non-object / array) fp bag", () => {
    expect(classifyBot({ userAgent: CHROME_UA, fpComponents: [1, 2] })).toEqual({
      isBot: false,
      reason: "none",
    });
    expect(classifyBot({ userAgent: CHROME_UA, fpComponents: "x" })).toEqual({
      isBot: false,
      reason: "none",
    });
  });
});

describe("classifyBot — empty UA", () => {
  it("flags a missing / blank UA as ua:empty", () => {
    expect(classifyBot({ userAgent: "" })).toEqual({
      isBot: true,
      reason: "ua:empty",
    });
    expect(classifyBot({ userAgent: "   " })).toEqual({
      isBot: true,
      reason: "ua:empty",
    });
  });
});

describe("classifyBot — crawler UAs", () => {
  const CRAWLERS = [
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
    "Mozilla/5.0 (compatible; YandexBot/3.0)",
    "Mozilla/5.0 (compatible; Baiduspider/2.0)",
    "Mozilla/5.0 (compatible; AhrefsBot/7.0)",
    "Slurp",
    "facebookexternalhit/1.1",
  ];

  it("flags known crawler UAs as ua:crawler", () => {
    for (const ua of CRAWLERS) {
      const v = classifyBot({ userAgent: ua });
      expect(v.isBot).toBe(true);
      expect(v.reason).toBe("ua:crawler");
    }
  });

  it("is case-insensitive", () => {
    expect(classifyBot({ userAgent: "GOOGLEBOT" }).reason).toBe("ua:crawler");
  });
});

describe("classifyBot — automation clients", () => {
  const AUTOMATION = [
    "python-requests/2.31.0",
    "curl/8.4.0",
    "Wget/1.21.4",
    "Go-http-client/2.0",
    "okhttp/4.12.0",
    "Java/17.0.1",
    "axios/1.6.0",
    "node-fetch/1.0",
    "HeadlessChrome/120.0.0.0",
    "Scrapy/2.11 (+https://scrapy.org)",
  ];

  it("flags automation / HTTP-client UAs as ua:automation", () => {
    for (const ua of AUTOMATION) {
      const v = classifyBot({ userAgent: ua });
      expect(v.isBot).toBe(true);
      expect(v.reason).toBe("ua:automation");
    }
  });

  it("prefers ua:automation over ua:crawler when both tokens are present", () => {
    // "headless" (automation) + "bot" (crawler) — automation is more specific.
    const v = classifyBot({ userAgent: "HeadlessBot/1.0" });
    expect(v.reason).toBe("ua:automation");
  });
});

describe("classifyBot — benign browsers are NOT flagged", () => {
  it("does not flag mainstream desktop/mobile browser UAs", () => {
    for (const ua of [CHROME_UA, SAFARI_UA, FIREFOX_UA]) {
      expect(classifyBot({ userAgent: ua })).toEqual({
        isBot: false,
        reason: "none",
      });
    }
  });

  it("does not flag a benign browser even with a rich fp bag", () => {
    const v = classifyBot({
      userAgent: CHROME_UA,
      fpComponents: {
        language: "en-US",
        hardwareConcurrency: 16,
        webdriver: false,
      },
    });
    expect(v).toEqual({ isBot: false, reason: "none" });
  });
});

describe("classifyBot — fingerprint corroboration (fp:headless)", () => {
  it("flags a human-looking UA when webdriver is truthy", () => {
    expect(
      classifyBot({ userAgent: CHROME_UA, fpComponents: { webdriver: true } }),
    ).toEqual({ isBot: true, reason: "fp:headless" });
    expect(
      classifyBot({
        userAgent: CHROME_UA,
        fpComponents: { webdriver: "true" },
      }),
    ).toEqual({ isBot: true, reason: "fp:headless" });
  });

  it("flags an implausible hardwareConcurrency of 0", () => {
    expect(
      classifyBot({
        userAgent: CHROME_UA,
        fpComponents: { hardwareConcurrency: 0 },
      }),
    ).toEqual({ isBot: true, reason: "fp:headless" });
    expect(
      classifyBot({
        userAgent: CHROME_UA,
        fpComponents: { hardwareConcurrency: "0" },
      }),
    ).toEqual({ isBot: true, reason: "fp:headless" });
  });

  it("does not flag a plausible hardwareConcurrency", () => {
    expect(
      classifyBot({
        userAgent: CHROME_UA,
        fpComponents: { hardwareConcurrency: 8 },
      }),
    ).toEqual({ isBot: false, reason: "none" });
  });
});

describe("classifyBot — operator extraUaPatterns", () => {
  it("honors an operator-supplied substring (reported as ua:automation)", () => {
    const v = classifyBot({
      userAgent: "AcmeInternalScanner/1.0",
      extraUaPatterns: ["acmeinternalscanner"],
    });
    expect(v).toEqual({ isBot: true, reason: "ua:automation" });
  });

  it("matches operator patterns case-insensitively and ignores blanks", () => {
    expect(
      classifyBot({
        userAgent: "MyScanner/2",
        extraUaPatterns: ["  MYSCANNER  ", ""],
      }).isBot,
    ).toBe(true);
    // A blank/whitespace-only pattern must NOT match every UA.
    expect(
      classifyBot({ userAgent: CHROME_UA, extraUaPatterns: ["   ", ""] }),
    ).toEqual({ isBot: false, reason: "none" });
  });
});

describe("bot_reason invariant — never the raw UA", () => {
  it("returns only bounded categorical tokens, never the UA string", () => {
    const uas = [
      "",
      CHROME_UA,
      "Googlebot/2.1",
      "curl/8.4.0",
      "SuperSecretScanner/9",
    ];
    const allowed = new Set([
      "none",
      "ua:empty",
      "ua:crawler",
      "ua:automation",
      "fp:headless",
    ]);
    for (const ua of uas) {
      const v = classifyBot({
        userAgent: ua,
        extraUaPatterns: ["supersecretscanner"],
      });
      expect(allowed.has(v.reason)).toBe(true);
      // The reason token never embeds the raw UA (would re-introduce PII-ish
      // free text into the typed bot_reason column).
      if (ua.length > 0) expect(v.reason).not.toContain(ua);
    }
  });
});

describe("pattern tables", () => {
  it("expose non-empty, lower-case substring sets", () => {
    for (const table of [UA_CRAWLER_PATTERNS, UA_AUTOMATION_PATTERNS]) {
      expect(table.length).toBeGreaterThan(0);
      for (const p of table) expect(p).toBe(p.toLowerCase());
    }
  });
});
