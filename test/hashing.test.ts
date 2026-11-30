import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  hashLeadPii,
  hmacHex,
  normalizeEmail,
  normalizePhone,
} from "../src/hashing.js";

const PEPPER = "s3cr3t-pepper";

describe("normalizeEmail", () => {
  it("trims and lower-cases", () => {
    expect(normalizeEmail("  Test@Example.COM  ")).toBe("test@example.com");
  });

  it("coerces non-string input", () => {
    expect(normalizeEmail(123)).toBe("123");
  });

  it("returns null for empty / absent values", () => {
    expect(normalizeEmail("")).toBeNull();
    expect(normalizeEmail("   ")).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
    expect(normalizeEmail(undefined)).toBeNull();
  });
});

describe("normalizePhone", () => {
  it("strips punctuation and whitespace to digits", () => {
    expect(normalizePhone(" (555) 123-4567 ")).toBe("5551234567");
  });

  it("preserves a single leading +", () => {
    expect(normalizePhone("+1 (555) 123-4567")).toBe("+15551234567");
  });

  it("coerces a numeric phone via String()", () => {
    expect(normalizePhone(5551234567)).toBe("5551234567");
  });

  it("returns null when no digits remain", () => {
    expect(normalizePhone("n/a")).toBeNull();
    expect(normalizePhone("")).toBeNull();
    expect(normalizePhone(null)).toBeNull();
  });
});

describe("hmacHex", () => {
  it("is deterministic for the same input + pepper", () => {
    expect(hmacHex("test@example.com", PEPPER)).toBe(
      hmacHex("test@example.com", PEPPER),
    );
  });

  it("matches an independently computed HMAC-SHA256 (known vector)", () => {
    const expected = createHmac("sha256", PEPPER)
      .update("test@example.com", "utf8")
      .digest("hex");
    const digest = hmacHex("test@example.com", PEPPER);
    expect(digest).toBe(expected);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("produces a different digest under a different pepper", () => {
    expect(hmacHex("test@example.com", PEPPER)).not.toBe(
      hmacHex("test@example.com", "other-pepper"),
    );
  });
});

describe("hashLeadPii", () => {
  it("hashes normalized email + phone into the dedicated columns", () => {
    const { hashes, redactedPayload } = hashLeadPii(
      { email: "Test@Example.COM", phone: "+1 (555) 123-4567", event_name: "lead" },
      PEPPER,
    );
    expect(hashes.email_sha256).toBe(hmacHex("test@example.com", PEPPER));
    expect(hashes.phone_sha256).toBe(hmacHex("+15551234567", PEPPER));
    // Redacted payload keeps non-PII, drops the PII keys entirely.
    expect(redactedPayload).toEqual({ event_name: "lead" });
  });

  it("matches PII key aliases case-insensitively", () => {
    const { hashes } = hashLeadPii(
      { Email_Address: "a@b.com", TEL: "555-0100" },
      PEPPER,
    );
    expect(hashes.email_sha256).toBe(hmacHex("a@b.com", PEPPER));
    expect(hashes.phone_sha256).toBe(hmacHex("5550100", PEPPER));
  });

  it("redacts nested PII at any depth but only top-level feeds the columns", () => {
    const { hashes, redactedPayload } = hashLeadPii(
      {
        event_name: "lead",
        user: { email: "nested@example.com", name: "Ada" },
        contacts: [{ phone: "555-0100" }],
      },
      PEPPER,
    );
    // Nested-only PII does not populate the dedicated columns...
    expect(hashes.email_sha256).toBeNull();
    expect(hashes.phone_sha256).toBeNull();
    // ...but it is still removed from the stored payload.
    expect(redactedPayload).toEqual({
      event_name: "lead",
      user: { name: "Ada" },
      contacts: [{}],
    });
  });

  it("fails closed with no pepper: still redacts but emits null hashes", () => {
    for (const pepper of [undefined, ""]) {
      const { hashes, redactedPayload } = hashLeadPii(
        { email: "test@example.com", phone: "5550100", keep: 1 },
        pepper,
      );
      expect(hashes.email_sha256).toBeNull();
      expect(hashes.phone_sha256).toBeNull();
      expect(redactedPayload).toEqual({ keep: 1 });
    }
  });

  it("passes a body with no PII through unchanged", () => {
    const body = { event_name: "pageview", nested: { x: [1, 2, 3] } };
    const { hashes, redactedPayload } = hashLeadPii(body, PEPPER);
    expect(hashes.email_sha256).toBeNull();
    expect(hashes.phone_sha256).toBeNull();
    expect(redactedPayload).toEqual(body);
  });

  it("coerces a non-string (numeric) phone before hashing", () => {
    const { hashes } = hashLeadPii({ phone: 5550100 }, PEPPER);
    expect(hashes.phone_sha256).toBe(hmacHex("5550100", PEPPER));
  });

  it("never mutates the original body", () => {
    const body = { email: "test@example.com", user: { phone: "5550100" } };
    const snapshot = JSON.parse(JSON.stringify(body));
    hashLeadPii(body, PEPPER);
    expect(body).toEqual(snapshot);
  });

  it("handles a non-object body (array / scalar) without throwing", () => {
    expect(hashLeadPii([1, 2, 3], PEPPER).redactedPayload).toEqual([1, 2, 3]);
    expect(hashLeadPii("plain", PEPPER).redactedPayload).toBe("plain");
    expect(hashLeadPii(null, PEPPER).redactedPayload).toBeNull();
  });
});
