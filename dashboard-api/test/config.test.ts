import { describe, expect, it } from "vitest";
import {
  loadConfig,
  parseBool,
  parseNonEmpty,
  parseOrigins,
  parsePositiveInt,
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

describe("parseNonEmpty", () => {
  it("returns the fallback when unset/blank", () => {
    expect(parseNonEmpty(undefined, "fgp_raw")).toBe("fgp_raw");
    expect(parseNonEmpty("   ", "fgp_raw")).toBe("fgp_raw");
  });

  it("trims an explicit value", () => {
    expect(parseNonEmpty("  fgp_prod ", "fgp_raw")).toBe("fgp_prod");
  });
});

describe("parsePositiveInt", () => {
  it("returns the fallback when unset/blank", () => {
    expect(parsePositiveInt(undefined, 7, "X")).toBe(7);
    expect(parsePositiveInt("  ", 7, "X")).toBe(7);
  });

  it("parses an explicit positive integer", () => {
    expect(parsePositiveInt("30", 7, "X")).toBe(30);
  });

  it("fails closed on a non-integer or non-positive value", () => {
    expect(() => parsePositiveInt("0", 7, "FGP_X")).toThrow(/FGP_X/);
    expect(() => parsePositiveInt("-1", 7, "FGP_X")).toThrow(/FGP_X/);
    expect(() => parsePositiveInt("1.5", 7, "FGP_X")).toThrow(/FGP_X/);
    expect(() => parsePositiveInt("abc", 7, "FGP_X")).toThrow(/FGP_X/);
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

describe("loadConfig", () => {
  it("applies defaults on an empty environment", () => {
    const config = loadConfig({});
    expect(config.port).toBe(8080);
    expect(config.projectId).toBe("");
    expect(config.dataset).toBe("fgp_raw");
    expect(config.location).toBe("US");
    expect(config.maxBytesBilled).toBe(String(1024 * 1024 * 1024));
    expect(config.corsAllowedOrigins).toEqual([]);
    expect(config.bqEnabled).toBe(true);
    expect(config.defaultWindowDays).toBe(7);
    expect(config.maxWindowDays).toBe(92);
    expect(config.rollupIdentityTable).toBe("rollup_identity_daily");
    expect(config.rollupCrossSiteTable).toBe("rollup_cross_site_daily");
    expect(config.maxResultRows).toBe(500);
    expect(config.silentRecentDays).toBe(1);
    expect(config.silentMinEvents).toBe(1);
  });

  it("parses a full environment", () => {
    const config = loadConfig({
      PORT: "9090",
      GCP_PROJECT_ID: "my-project",
      FGP_DATASET: "fgp_prod",
      FGP_BQ_LOCATION: "EU",
      FGP_MAX_BYTES_BILLED: "500000000",
      FGP_CORS_ALLOWED_ORIGINS: "https://dash.example, https://admin.example",
      FGP_BQ_ENABLED: "false",
      FGP_DEFAULT_WINDOW_DAYS: "14",
      FGP_MAX_WINDOW_DAYS: "30",
      FGP_ROLLUP_IDENTITY_TABLE: "rollup_identity_daily_v2",
      FGP_ROLLUP_CROSS_SITE_TABLE: "rollup_cross_site_daily_v2",
      FGP_SILENT_RECENT_DAYS: "3",
      FGP_SILENT_MIN_EVENTS: "25",
    });
    expect(config.port).toBe(9090);
    expect(config.projectId).toBe("my-project");
    expect(config.dataset).toBe("fgp_prod");
    expect(config.location).toBe("EU");
    expect(config.maxBytesBilled).toBe("500000000");
    expect(config.corsAllowedOrigins).toEqual([
      "https://dash.example",
      "https://admin.example",
    ]);
    expect(config.bqEnabled).toBe(false);
    expect(config.defaultWindowDays).toBe(14);
    expect(config.maxWindowDays).toBe(30);
    expect(config.rollupIdentityTable).toBe("rollup_identity_daily_v2");
    expect(config.rollupCrossSiteTable).toBe("rollup_cross_site_daily_v2");
    expect(config.silentRecentDays).toBe(3);
    expect(config.silentMinEvents).toBe(25);
  });

  it("fails closed on an invalid FGP_MAX_BYTES_BILLED", () => {
    expect(() => loadConfig({ FGP_MAX_BYTES_BILLED: "lots" })).toThrow(
      /FGP_MAX_BYTES_BILLED/,
    );
    expect(() => loadConfig({ FGP_MAX_BYTES_BILLED: "0" })).toThrow(
      /FGP_MAX_BYTES_BILLED/,
    );
  });

  it("fails closed on an invalid window bound", () => {
    expect(() => loadConfig({ FGP_MAX_WINDOW_DAYS: "-5" })).toThrow(
      /FGP_MAX_WINDOW_DAYS/,
    );
  });
});
