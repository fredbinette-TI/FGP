import { describe, expect, it } from "vitest";
import {
  sanitizeUrl,
  sanitizeUrlFields,
  slugifyEventName,
  truncateIp,
  validateEnum,
  validateEvent,
  validateEventName,
} from "../src/validation.js";

describe("truncateIp", () => {
  it("zeroes the last octet of an IPv4 (/24)", () => {
    expect(truncateIp("198.51.100.9")).toBe("198.51.100.0");
    expect(truncateIp("203.0.113.255")).toBe("203.0.113.0");
    expect(truncateIp("10.0.0.1")).toBe("10.0.0.0");
  });

  it("trims surrounding whitespace before truncating", () => {
    expect(truncateIp("  198.51.100.9  ")).toBe("198.51.100.0");
  });

  it("keeps the first 48 bits of an IPv6 (/48)", () => {
    expect(truncateIp("2001:db8:85a3:1234:5678:8a2e:370:7334")).toBe(
      "2001:db8:85a3::",
    );
  });

  it("handles :: zero-compression", () => {
    expect(truncateIp("2001:db8::1")).toBe("2001:db8:0::");
    expect(truncateIp("::")).toBe("0:0:0::");
    expect(truncateIp("::1")).toBe("0:0:0::");
  });

  it("handles an embedded trailing IPv4 and a zone id", () => {
    // Embedded IPv4 lives in the zeroed suffix, so it never leaks.
    expect(truncateIp("2001:db8:85a3::192.0.2.1")).toBe("2001:db8:85a3::");
    expect(truncateIp("fe80:1:2:3:4:5:6:7%eth0")).toBe("fe80:1:2::");
  });

  it("returns null for malformed or absent input", () => {
    expect(truncateIp(null)).toBeNull();
    expect(truncateIp(undefined)).toBeNull();
    expect(truncateIp("")).toBeNull();
    expect(truncateIp("   ")).toBeNull();
    expect(truncateIp("not-an-ip")).toBeNull();
    expect(truncateIp("999.1.1.1")).toBeNull();
    expect(truncateIp("1.2.3")).toBeNull();
    expect(truncateIp("1.2.3.4.5")).toBeNull();
    expect(truncateIp("2001:db8:::1")).toBeNull();
    expect(truncateIp("gggg::1")).toBeNull();
  });

  it("never throws on odd inputs", () => {
    expect(() => truncateIp("::::::::")).not.toThrow();
    expect(() => truncateIp(":")).not.toThrow();
    expect(() => truncateIp("1:2:3:4:5:6:7:8:9")).not.toThrow();
  });
});

describe("sanitizeUrl", () => {
  it("accepts http/https and returns a normalized URL", () => {
    expect(sanitizeUrl("https://example.com/path?q=1")).toBe(
      "https://example.com/path?q=1",
    );
    expect(sanitizeUrl("http://example.com")).toBe("http://example.com/");
  });

  it("rejects javascript:, data:, file: and other schemes", () => {
    expect(sanitizeUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeUrl("data:text/html,<script>1</script>")).toBeNull();
    expect(sanitizeUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeUrl("ftp://example.com/x")).toBeNull();
  });

  it("strips embedded user:pass@ credentials", () => {
    expect(sanitizeUrl("https://user:pass@example.com/p")).toBe(
      "https://example.com/p",
    );
  });

  it("enforces an optional host allowlist (case-insensitive)", () => {
    const opts = { allowedHosts: ["example.com"] };
    expect(sanitizeUrl("https://EXAMPLE.com/x", opts)).toBe(
      "https://example.com/x",
    );
    expect(sanitizeUrl("https://evil.test/x", opts)).toBeNull();
  });

  it("honors a custom scheme allowlist", () => {
    expect(sanitizeUrl("http://example.com", { allowedSchemes: ["https"] })).toBeNull();
  });

  it("returns null for non-strings, blanks and unparseable values", () => {
    expect(sanitizeUrl(null)).toBeNull();
    expect(sanitizeUrl(42)).toBeNull();
    expect(sanitizeUrl("")).toBeNull();
    expect(sanitizeUrl("   ")).toBeNull();
    expect(sanitizeUrl("not a url")).toBeNull();
  });
});

describe("sanitizeUrlFields", () => {
  it("nulls URL fields that fail and normalizes those that pass", () => {
    const cleaned = sanitizeUrlFields({
      event_name: "pageview",
      url: "https://user:pass@example.com/a",
      page_url: "javascript:alert(1)",
      referrer: "https://ref.example/x",
      other: "left alone",
    });
    expect(cleaned).toEqual({
      event_name: "pageview",
      url: "https://example.com/a",
      page_url: null,
      referrer: "https://ref.example/x",
      other: "left alone",
    });
  });

  it("does not mutate the input", () => {
    const input = { url: "javascript:alert(1)" };
    const cleaned = sanitizeUrlFields(input);
    expect(input.url).toBe("javascript:alert(1)");
    expect((cleaned as Record<string, unknown>).url).toBeNull();
  });

  it("passes non-object payloads through unchanged", () => {
    expect(sanitizeUrlFields(null)).toBeNull();
    expect(sanitizeUrlFields([1, 2, 3])).toEqual([1, 2, 3]);
    expect(sanitizeUrlFields("scalar")).toBe("scalar");
  });

  it("returns the same reference when no URL field needs changing", () => {
    const input = { event_name: "pageview", url: "https://example.com/" };
    expect(sanitizeUrlFields(input)).toBe(input);
  });
});

describe("slugifyEventName", () => {
  it("trims, collapses disallowed chars and caps length", () => {
    expect(slugifyEventName("  Page View!!  ")).toBe("Page_View_");
    expect(slugifyEventName("a b c")).toBe("a_b_c");
    expect(slugifyEventName("purchase")).toBe("purchase");
    expect(slugifyEventName("x".repeat(100), 10)).toBe("xxxxxxxxxx");
  });

  it("returns null for non-strings or empty results", () => {
    expect(slugifyEventName(null)).toBeNull();
    expect(slugifyEventName(123)).toBeNull();
    expect(slugifyEventName("   ")).toBeNull();
  });
});

describe("validateEventName", () => {
  it("sanitizes to a slug when no allowlist is configured (soft)", () => {
    expect(validateEventName("Page View")).toEqual({ ok: true, value: "Page_View" });
    expect(validateEventName(null)).toEqual({ ok: true, value: null });
  });

  it("accepts a value in the strict allowlist", () => {
    expect(
      validateEventName("purchase", { allowed: ["pageview", "purchase"] }),
    ).toEqual({ ok: true, value: "purchase" });
  });

  it("hard-fails a value outside the strict allowlist", () => {
    const res = validateEventName("hack", { allowed: ["pageview"] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("event_name_not_allowed");
  });

  it("hard-fails an absent name under a strict allowlist", () => {
    const res = validateEventName(null, { allowed: ["pageview"] });
    expect(res.ok).toBe(false);
  });
});

describe("validateEnum", () => {
  it("accepts any trimmed value with an empty allowlist", () => {
    expect(validateEnum("anything", [])).toEqual({ ok: true, value: "anything" });
    expect(validateEnum("  ", [])).toEqual({ ok: true, value: null });
  });

  it("enforces a non-empty allowlist", () => {
    expect(validateEnum("a", ["a", "b"], { field: "kind" })).toEqual({
      ok: true,
      value: "a",
    });
    const res = validateEnum("z", ["a", "b"], { field: "kind" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("kind_not_allowed");
  });
});

describe("validateEvent", () => {
  it("sanitizes URL fields and slugs the event name (ok)", () => {
    const res = validateEvent({
      payload: { url: "javascript:alert(1)", page_url: "https://ok.example/a" },
      eventName: "Page View",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.cleaned.eventName).toBe("Page_View");
      expect(res.cleaned.payload).toEqual({
        url: null,
        page_url: "https://ok.example/a",
      });
    }
  });

  it("hard-fails when event_name is outside a configured allowlist", () => {
    const res = validateEvent({
      payload: { event_name: "hack" },
      eventName: "hack",
      options: { allowedEventNames: ["pageview", "purchase"] },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("event_name_not_allowed");
  });
});
