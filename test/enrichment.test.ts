import { describe, expect, it } from "vitest";
import {
  PREV_PAGE_COOKIE,
  resolveEventId,
  resolvePrevPage,
} from "../src/enrichment.js";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

/** Decode a `ti_page` Set-Cookie line back to its stored URL value. */
function cookieValue(line: string): string {
  const pair = line.split(";")[0];
  const eq = pair.indexOf("=");
  return decodeURIComponent(pair.slice(eq + 1));
}

describe("resolveEventId", () => {
  it("honors a valid client UUID v4 from the body", () => {
    expect(resolveEventId({ event_id: UUID_A }, {})).toBe(UUID_A);
  });

  it("honors a valid client UUID v4 from the query", () => {
    expect(resolveEventId({}, { event_id: UUID_B })).toBe(UUID_B);
  });

  it("prefers the body over the query when both are valid", () => {
    expect(resolveEventId({ event_id: UUID_A }, { event_id: UUID_B })).toBe(
      UUID_A,
    );
  });

  it("mints when the id is absent", () => {
    const id = resolveEventId({}, {});
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("mints when the id is malformed or non-string (no spoofing)", () => {
    const factory = (): string => UUID_A;
    expect(resolveEventId({ event_id: "not-a-uuid" }, {}, factory)).toBe(UUID_A);
    expect(resolveEventId({ event_id: 12345 }, {}, factory)).toBe(UUID_A);
    // A v1-shaped UUID (wrong version nibble) is rejected too.
    expect(
      resolveEventId(
        { event_id: "11111111-1111-1111-8111-111111111111" },
        {},
        factory,
      ),
    ).toBe(UUID_A);
  });

  it("uses the injected idFactory deterministically", () => {
    expect(resolveEventId({}, {}, () => "fixed-id")).toBe("fixed-id");
  });

  it("does not throw on a non-object body", () => {
    expect(() => resolveEventId([1, 2, 3], {}, () => UUID_A)).not.toThrow();
    expect(resolveEventId("scalar", {}, () => UUID_A)).toBe(UUID_A);
  });
});

describe("resolvePrevPage", () => {
  it("first hit (no cookie): falls back to the referrer and sets the current page", () => {
    const r = resolvePrevPage({
      cookies: {},
      currentPageUrl: "https://shop.example/product/1",
      referrer: "https://google.com/",
      mint: true,
    });
    // No prior cookie → referrer fallback (normalized by the URL parser).
    expect(r.prevPageUrl).toBe("https://google.com/");
    // The current page is queued for the next request.
    expect(r.setCookies).toHaveLength(1);
    expect(r.setCookies[0].startsWith(`${PREV_PAGE_COOKIE}=`)).toBe(true);
    expect(cookieValue(r.setCookies[0])).toBe("https://shop.example/product/1");
    // Third-party-context cookie attributes, matching identity.
    expect(r.setCookies[0]).toContain("SameSite=None");
    expect(r.setCookies[0]).toContain("Secure");
    expect(r.setCookies[0]).toContain("HttpOnly");
    expect(r.setCookies[0]).toMatch(/Max-Age=\d+/);
  });

  it("second hit: surfaces the prior cookie value and overwrites it with the current page", () => {
    const r = resolvePrevPage({
      cookies: { [PREV_PAGE_COOKIE]: "https://shop.example/product/1" },
      currentPageUrl: "https://shop.example/cart",
      referrer: null,
      mint: true,
    });
    expect(r.prevPageUrl).toBe("https://shop.example/product/1");
    expect(cookieValue(r.setCookies[0])).toBe("https://shop.example/cart");
  });

  it("drops a javascript: current page (deny-by-default scheme)", () => {
    const r = resolvePrevPage({
      cookies: {},
      currentPageUrl: "javascript:alert(1)",
      referrer: null,
      mint: true,
    });
    expect(r.prevPageUrl).toBeNull();
    expect(r.setCookies).toHaveLength(0);
  });

  it("strips embedded credentials before storing the current page", () => {
    const r = resolvePrevPage({
      cookies: {},
      currentPageUrl: "https://user:pass@example.com/p",
      referrer: null,
      mint: true,
    });
    expect(cookieValue(r.setCookies[0])).toBe("https://example.com/p");
  });

  it("drops an over-long URL (cookie-budget safety)", () => {
    const long = `https://example.com/?q=${"a".repeat(3000)}`;
    // As a current page → nothing is stored.
    const current = resolvePrevPage({
      cookies: {},
      currentPageUrl: long,
      referrer: null,
      mint: true,
    });
    expect(current.setCookies).toHaveLength(0);
    // As a stored cookie value → not surfaced.
    const stored = resolvePrevPage({
      cookies: { [PREV_PAGE_COOKIE]: long },
      currentPageUrl: null,
      referrer: null,
      mint: true,
    });
    expect(stored.prevPageUrl).toBeNull();
  });

  it("denied (mint:false): reuses the prior value but emits no Set-Cookie", () => {
    const r = resolvePrevPage({
      cookies: { [PREV_PAGE_COOKIE]: "https://a.example/x" },
      currentPageUrl: "https://a.example/y",
      referrer: null,
      mint: false,
    });
    expect(r.prevPageUrl).toBe("https://a.example/x");
    expect(r.setCookies).toHaveLength(0);
  });

  it("optedOut: expires the cookie (Max-Age=0) and nulls the value", () => {
    const r = resolvePrevPage({
      cookies: { [PREV_PAGE_COOKIE]: "https://a.example/x" },
      currentPageUrl: "https://a.example/y",
      referrer: null,
      mint: false,
      optedOut: true,
    });
    expect(r.prevPageUrl).toBeNull();
    expect(r.setCookies).toHaveLength(1);
    expect(r.setCookies[0]).toContain("Max-Age=0");
  });

  it("mint:true with no current page URL surfaces the prior value without overwriting", () => {
    const r = resolvePrevPage({
      cookies: { [PREV_PAGE_COOKIE]: "https://a.example/x" },
      currentPageUrl: null,
      referrer: null,
      mint: true,
    });
    expect(r.prevPageUrl).toBe("https://a.example/x");
    // No usable current page → the cookie is left untouched (no Set-Cookie).
    expect(r.setCookies).toHaveLength(0);
  });
});
