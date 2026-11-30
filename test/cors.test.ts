import { describe, expect, it } from "vitest";
import {
  buildCorsHeaders,
  isOriginAllowed,
  CORS_ALLOW_METHODS,
  CORS_ALLOW_HEADERS,
} from "../src/cors.js";

describe("isOriginAllowed", () => {
  it("reflects any origin when the allowlist is empty (documented default)", () => {
    expect(isOriginAllowed("https://tenant.example", [])).toBe(true);
    expect(isOriginAllowed("https://any.other", [])).toBe(true);
  });

  it("permits only exact matches when the allowlist is non-empty", () => {
    const list = ["https://a.example", "https://b.example"];
    expect(isOriginAllowed("https://a.example", list)).toBe(true);
    expect(isOriginAllowed("https://b.example", list)).toBe(true);
    expect(isOriginAllowed("https://c.example", list)).toBe(false);
  });

  it("rejects an absent origin", () => {
    expect(isOriginAllowed(undefined, [])).toBe(false);
    expect(isOriginAllowed(undefined, ["https://a.example"])).toBe(false);
  });
});

describe("buildCorsHeaders", () => {
  it("reflects an allowed origin with credentials + methods + headers + Vary", () => {
    const headers = buildCorsHeaders({
      origin: "https://tenant.example",
      allowedOrigins: ["https://tenant.example"],
    });
    // Credentialed request → reflect the origin, never the wildcard.
    expect(headers["Access-Control-Allow-Origin"]).toBe(
      "https://tenant.example",
    );
    expect(headers["Access-Control-Allow-Origin"]).not.toBe("*");
    expect(headers["Access-Control-Allow-Credentials"]).toBe("true");
    expect(headers["Access-Control-Allow-Methods"]).toBe(CORS_ALLOW_METHODS);
    expect(headers["Access-Control-Allow-Headers"]).toBe(CORS_ALLOW_HEADERS);
    expect(headers["Vary"]).toBe("Origin");
  });

  it("reflects any origin under the empty-allowlist default", () => {
    const headers = buildCorsHeaders({
      origin: "https://whoever.example",
      allowedOrigins: [],
    });
    expect(headers["Access-Control-Allow-Origin"]).toBe(
      "https://whoever.example",
    );
    expect(headers["Access-Control-Allow-Credentials"]).toBe("true");
  });

  it("omits ACAO for a disallowed origin but always sets Vary", () => {
    const headers = buildCorsHeaders({
      origin: "https://evil.example",
      allowedOrigins: ["https://good.example"],
    });
    expect(headers["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(headers["Access-Control-Allow-Credentials"]).toBeUndefined();
    // Vary: Origin must be present even when disallowed so caches never
    // cross-pollinate a reflected ACAO between origins.
    expect(headers["Vary"]).toBe("Origin");
  });

  it("omits ACAO for an absent origin but always sets Vary", () => {
    const headers = buildCorsHeaders({ origin: undefined, allowedOrigins: [] });
    expect(headers["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(headers["Vary"]).toBe("Origin");
  });
});
