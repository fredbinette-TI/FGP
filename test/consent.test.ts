import { describe, expect, it } from "vitest";
import {
  normalizeSignal,
  readConsentSignal,
  resolveConsent,
} from "../src/consent.js";
import { COOKIE_TI_OPTOUT } from "../src/identity.js";

describe("normalizeSignal", () => {
  it("maps booleans", () => {
    expect(normalizeSignal(true)).toBe("granted");
    expect(normalizeSignal(false)).toBe("denied");
  });

  it("maps the common string spellings (case-insensitive)", () => {
    for (const s of ["granted", "Grant", "allow", "TRUE", "1", "yes", "on", "opt-in"]) {
      expect(normalizeSignal(s)).toBe("granted");
    }
    for (const s of ["denied", "Deny", "false", "0", "no", "off", "opt-out"]) {
      expect(normalizeSignal(s)).toBe("denied");
    }
  });

  it("reads an object's explicit state / browser signals", () => {
    expect(normalizeSignal({ state: "denied" })).toBe("denied");
    expect(normalizeSignal({ consent: "granted" })).toBe("granted");
    expect(normalizeSignal({ gpc: true })).toBe("denied");
    expect(normalizeSignal({ gpc: "1" })).toBe("denied");
    expect(normalizeSignal({ dnt: "1" })).toBe("denied");
  });

  it("returns null for absent / unrecognized / malformed input (fail safe)", () => {
    expect(normalizeSignal(undefined)).toBeNull();
    expect(normalizeSignal(null)).toBeNull();
    expect(normalizeSignal("maybe")).toBeNull();
    expect(normalizeSignal(42)).toBeNull();
    expect(normalizeSignal([1, 2, 3])).toBeNull();
    expect(normalizeSignal({})).toBeNull();
    expect(normalizeSignal({ gpc: "0" })).toBeNull();
  });
});

describe("resolveConsent precedence", () => {
  it("defaults to granted with no signals", () => {
    const d = resolveConsent();
    expect(d.state).toBe("granted");
    expect(d.allowIdentity).toBe(true);
    expect(d.allowPiiHash).toBe(true);
    expect(d.optedOut).toBe(false);
    expect(d.reason).toBe("default");
  });

  it("honors the configured default when no signal decides", () => {
    const d = resolveConsent({ defaultState: "denied" });
    expect(d.state).toBe("denied");
    expect(d.allowIdentity).toBe(false);
    expect(d.reason).toBe("default");
  });

  it("optout cookie beats everything (GPC, DNT, payload)", () => {
    const d = resolveConsent({
      cookies: { [COOKIE_TI_OPTOUT]: "1" },
      headers: { "sec-gpc": "1", dnt: "1" },
      signal: "granted",
    });
    expect(d.state).toBe("denied");
    expect(d.optedOut).toBe(true);
    expect(d.reason).toBe("optout");
  });

  it("GPC beats DNT and payload", () => {
    const d = resolveConsent({
      headers: { "sec-gpc": "1", dnt: "1" },
      signal: "granted",
    });
    expect(d.state).toBe("denied");
    expect(d.reason).toBe("gpc");
    expect(d.optedOut).toBe(false);
  });

  it("DNT beats payload", () => {
    const d = resolveConsent({ headers: { dnt: "1" }, signal: "granted" });
    expect(d.state).toBe("denied");
    expect(d.reason).toBe("dnt");
  });

  it("explicit payload signal beats the default", () => {
    expect(resolveConsent({ signal: "denied" }).reason).toBe("payload");
    expect(resolveConsent({ signal: "denied" }).state).toBe("denied");
    const granted = resolveConsent({ signal: "granted", defaultState: "denied" });
    expect(granted.state).toBe("granted");
    expect(granted.reason).toBe("payload");
  });

  it("honorDntGpc=false ignores GPC/DNT (falls through to payload/default)", () => {
    const d = resolveConsent({
      headers: { "sec-gpc": "1", dnt: "1" },
      honorDntGpc: false,
    });
    expect(d.state).toBe("granted"); // default
    expect(d.reason).toBe("default");

    const withSignal = resolveConsent({
      headers: { "sec-gpc": "1" },
      signal: "granted",
      honorDntGpc: false,
    });
    expect(withSignal.reason).toBe("payload");
  });

  it("treats an array-valued GPC header (first hop) correctly", () => {
    const d = resolveConsent({ headers: { "sec-gpc": ["1", "0"] } });
    expect(d.reason).toBe("gpc");
  });

  it("ignores GPC/DNT values other than '1'", () => {
    expect(resolveConsent({ headers: { "sec-gpc": "0", dnt: "0" } }).reason).toBe(
      "default",
    );
  });

  it("an empty optout cookie value does not opt out", () => {
    const d = resolveConsent({ cookies: { [COOKIE_TI_OPTOUT]: "" } });
    expect(d.optedOut).toBe(false);
    expect(d.reason).toBe("default");
  });
});

describe("readConsentSignal", () => {
  it("prefers the body consent field", () => {
    expect(readConsentSignal({ consent: "denied" }, { consent: "granted" })).toBe(
      "denied",
    );
  });

  it("falls back to the query consent field", () => {
    expect(readConsentSignal({}, { consent: "granted" })).toBe("granted");
  });

  it("returns undefined when neither carries it", () => {
    expect(readConsentSignal({}, {})).toBeUndefined();
    expect(readConsentSignal(null)).toBeUndefined();
  });
});
