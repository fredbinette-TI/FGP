import { describe, expect, it } from "vitest";
import {
  loadConfig,
  parseBool,
  parseConsentState,
  parseOrigins,
  parseSchemes,
} from "../src/config.js";

describe("parseOrigins", () => {
  it("returns an empty array for an absent or blank value", () => {
    expect(parseOrigins(undefined)).toEqual([]);
    expect(parseOrigins("")).toEqual([]);
    expect(parseOrigins("  ,  ")).toEqual([]);
  });

  it("splits, trims and drops empty entries", () => {
    expect(parseOrigins("https://a.example, https://b.example")).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(parseOrigins("https://a.example,,https://b.example,")).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
  });
});

describe("loadConfig", () => {
  it("fails closed when FGP_PEPPER is unset or blank", () => {
    expect(() => loadConfig({})).toThrow(/FGP_PEPPER/);
    expect(() => loadConfig({ FGP_PEPPER: "   " })).toThrow(/FGP_PEPPER/);
  });

  it("parses a full environment", () => {
    const config = loadConfig({
      PORT: "9090",
      FGP_PEPPER: "s3cr3t",
      FGP_PUBSUB_TOPIC: "fgp-pixel-events",
      FGP_CORS_ALLOWED_ORIGINS: "https://a.example, https://b.example",
      FGP_DEFAULT_CONSENT: "denied",
      FGP_HONOR_DNT_GPC: "false",
      FGP_ALLOWED_EVENT_NAMES: "pageview, purchase",
      FGP_URL_ALLOWED_SCHEMES: "https",
      FGP_URL_HOST_ALLOWLIST: "a.example, b.example",
      FGP_TRUNCATE_IP: "false",
      FGP_DEADLETTER_TOPIC: "fgp-deadletter-events",
      FGP_ENABLE_BOT_FILTER: "false",
      FGP_BOT_UA_PATTERNS: "acmescanner, internal-probe",
    });
    expect(config.port).toBe(9090);
    expect(config.pepper).toBe("s3cr3t");
    expect(config.pubsubTopic).toBe("fgp-pixel-events");
    expect(config.corsAllowedOrigins).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(config.defaultConsent).toBe("denied");
    expect(config.honorDntGpc).toBe(false);
    expect(config.allowedEventNames).toEqual(["pageview", "purchase"]);
    expect(config.urlAllowedSchemes).toEqual(["https"]);
    expect(config.urlAllowedHosts).toEqual(["a.example", "b.example"]);
    expect(config.truncateIp).toBe(false);
    expect(config.deadLetterTopic).toBe("fgp-deadletter-events");
    expect(config.enableBotFilter).toBe(false);
    expect(config.botUaPatterns).toEqual(["acmescanner", "internal-probe"]);
  });

  it("defaults port to 8080, origins to reflect-any, consent granted, honor DNT/GPC on", () => {
    const config = loadConfig({ FGP_PEPPER: "s3cr3t" });
    expect(config.port).toBe(8080);
    expect(config.pubsubTopic).toBe("");
    expect(config.corsAllowedOrigins).toEqual([]);
    expect(config.defaultConsent).toBe("granted");
    expect(config.honorDntGpc).toBe(true);
  });

  it("defaults validation/truncation config (accept-any, http+https, truncate on)", () => {
    const config = loadConfig({ FGP_PEPPER: "s3cr3t" });
    expect(config.allowedEventNames).toEqual([]);
    expect(config.urlAllowedSchemes).toEqual(["http", "https"]);
    expect(config.urlAllowedHosts).toEqual([]);
    expect(config.truncateIp).toBe(true);
    expect(config.deadLetterTopic).toBe("");
  });

  it("defaults the bot filter ON with no extra UA patterns", () => {
    const config = loadConfig({ FGP_PEPPER: "s3cr3t" });
    expect(config.enableBotFilter).toBe(true);
    expect(config.botUaPatterns).toEqual([]);
  });

  it("turns the bot filter off on a falsey FGP_ENABLE_BOT_FILTER", () => {
    for (const v of ["false", "0", "no", "off"]) {
      expect(
        loadConfig({ FGP_PEPPER: "s3cr3t", FGP_ENABLE_BOT_FILTER: v })
          .enableBotFilter,
      ).toBe(false);
    }
  });

  it("throws (fail-closed) on an unrecognized FGP_DEFAULT_CONSENT", () => {
    expect(() =>
      loadConfig({ FGP_PEPPER: "s3cr3t", FGP_DEFAULT_CONSENT: "maybe" }),
    ).toThrow(/FGP_DEFAULT_CONSENT/);
  });
});

describe("parseSchemes", () => {
  it("defaults to http,https when unset or blank", () => {
    expect(parseSchemes(undefined)).toEqual(["http", "https"]);
    expect(parseSchemes("")).toEqual(["http", "https"]);
    expect(parseSchemes("  ,  ")).toEqual(["http", "https"]);
  });

  it("splits, trims and lower-cases an explicit list", () => {
    expect(parseSchemes("HTTPS")).toEqual(["https"]);
    expect(parseSchemes("http, HTTPS ")).toEqual(["http", "https"]);
  });
});

describe("parseConsentState", () => {
  it("defaults to granted when unset/blank", () => {
    expect(parseConsentState(undefined)).toBe("granted");
    expect(parseConsentState("  ")).toBe("granted");
  });

  it("maps granted/denied case-insensitively", () => {
    expect(parseConsentState("GRANTED")).toBe("granted");
    expect(parseConsentState("Denied")).toBe("denied");
  });

  it("throws on an unrecognized value", () => {
    expect(() => parseConsentState("yes")).toThrow(/FGP_DEFAULT_CONSENT/);
  });
});

describe("parseBool", () => {
  it("returns the fallback when unset/blank", () => {
    expect(parseBool(undefined, true)).toBe(true);
    expect(parseBool("", false)).toBe(false);
  });

  it("treats explicit falsey spellings as false, everything else true", () => {
    for (const v of ["false", "0", "no", "off", "FALSE", "Off"]) {
      expect(parseBool(v, true)).toBe(false);
    }
    for (const v of ["true", "1", "yes", "on", "anything"]) {
      expect(parseBool(v, false)).toBe(true);
    }
  });
});
