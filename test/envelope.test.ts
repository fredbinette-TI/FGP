import { describe, expect, it } from "vitest";
import {
  buildEnvelope,
  INGEST_PIPELINE,
  SCHEMA_VERSION,
} from "../src/envelope.js";

const FIXED_NOW = new Date("2026-07-15T12:00:00.000Z");
const FIXED_ID = "11111111-1111-4111-8111-111111111111";

describe("buildEnvelope", () => {
  it("always populates the REQUIRED columns (event_id, received_at, raw_payload)", () => {
    const env = buildEnvelope({ body: {}, now: FIXED_NOW, eventId: FIXED_ID });

    expect(env.event_id).toBe(FIXED_ID);
    expect(env.received_at).toBe("2026-07-15T12:00:00.000Z");
    expect(env.raw_payload).toBeDefined();
    expect(env.ingest_pipeline).toBe(INGEST_PIPELINE);
    expect(env.schema_version).toBe(SCHEMA_VERSION);
  });

  it("generates a UUID and timestamp when not injected", () => {
    const env = buildEnvelope({ body: { a: 1 } });
    expect(env.event_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(() => new Date(env.received_at).toISOString()).not.toThrow();
  });

  it("degrades an absent body to {} so raw_payload is never null", () => {
    const env = buildEnvelope({ body: null });
    expect(env.raw_payload).toEqual({});
  });

  it("echoes the raw body into raw_payload verbatim", () => {
    const body = { event_name: "pageview", nested: { x: [1, 2, 3] } };
    const env = buildEnvelope({ body });
    expect(env.raw_payload).toEqual(body);
  });

  it("pulls named fields from the body", () => {
    const env = buildEnvelope({
      body: {
        event_timestamp: "2026-07-15T11:59:00.000Z",
        event_name: "purchase",
        pixel_id: "px_123",
        account_id: "acct_9",
      },
    });
    expect(env.event_timestamp).toBe("2026-07-15T11:59:00.000Z");
    expect(env.event_name).toBe("purchase");
    expect(env.pixel_id).toBe("px_123");
    expect(env.account_id).toBe("acct_9");
  });

  it("falls back to query params when the body lacks a field", () => {
    const env = buildEnvelope({
      body: {},
      query: { event_name: "click", pixel_id: "px_q" },
    });
    expect(env.event_name).toBe("click");
    expect(env.pixel_id).toBe("px_q");
  });

  it("takes source_ip from the first hop of X-Forwarded-For", () => {
    const env = buildEnvelope({
      body: {},
      headers: { "x-forwarded-for": "203.0.113.7, 70.41.3.18, 150.172.238.178" },
      truncateSourceIp: false,
    });
    expect(env.source_ip).toBe("203.0.113.7");
  });

  it("truncates source_ip by default (IPv4 /24)", () => {
    const env = buildEnvelope({
      body: {},
      headers: { "x-forwarded-for": "203.0.113.7, 70.41.3.18" },
    });
    // Privacy-by-design: the last octet is zeroed unless explicitly disabled.
    expect(env.source_ip).toBe("203.0.113.0");
  });

  it("truncates an IPv6 source_ip to /48 by default", () => {
    const env = buildEnvelope({
      body: {},
      headers: { "x-forwarded-for": "2001:db8:85a3:1:2:3:4:5" },
    });
    expect(env.source_ip).toBe("2001:db8:85a3::");
  });

  it("nulls a malformed source_ip when truncating", () => {
    const env = buildEnvelope({
      body: {},
      headers: { "x-forwarded-for": "not-an-ip, 10.0.0.1" },
    });
    expect(env.source_ip).toBeNull();
  });

  it("captures the User-Agent and headers", () => {
    const headers = { "user-agent": "Mozilla/5.0", "x-custom": "v" };
    const env = buildEnvelope({ body: {}, headers });
    expect(env.user_agent).toBe("Mozilla/5.0");
    expect(env.http_headers).toEqual(headers);
  });

  it("sets nullable fields to null when absent", () => {
    const env = buildEnvelope({ body: {} });
    expect(env.event_timestamp).toBeNull();
    expect(env.event_name).toBeNull();
    expect(env.pixel_id).toBeNull();
    expect(env.account_id).toBeNull();
    expect(env.source_ip).toBeNull();
    expect(env.user_agent).toBeNull();
  });

  it("handles a non-object body (array) without throwing", () => {
    const env = buildEnvelope({ body: [1, 2, 3] });
    expect(env.raw_payload).toEqual([1, 2, 3]);
    expect(env.event_name).toBeNull();
  });

  it("carries the injected identity ids", () => {
    const env = buildEnvelope({
      body: {},
      identity: { ti_uid: "u", ti_global: "g", ti_sess: "s" },
    });
    expect(env.ti_uid).toBe("u");
    expect(env.ti_global).toBe("g");
    expect(env.ti_sess).toBe("s");
  });

  it("defaults identity ids to null when absent", () => {
    const env = buildEnvelope({ body: {} });
    expect(env.ti_uid).toBeNull();
    expect(env.ti_global).toBeNull();
    expect(env.ti_sess).toBeNull();
  });

  it("populates the hashed-PII columns from hashedPii", () => {
    const env = buildEnvelope({
      body: {},
      hashedPii: { email_sha256: "abc", phone_sha256: "def" },
    });
    expect(env.email_sha256).toBe("abc");
    expect(env.phone_sha256).toBe("def");
  });

  it("defaults the hashed-PII columns to null when absent", () => {
    const env = buildEnvelope({ body: {} });
    expect(env.email_sha256).toBeNull();
    expect(env.phone_sha256).toBeNull();
  });

  it("carries the injected device fingerprint", () => {
    const env = buildEnvelope({ body: {}, deviceFp: "fp-hash" });
    expect(env.device_fp).toBe("fp-hash");
  });

  it("defaults device_fp to null when absent", () => {
    expect(buildEnvelope({ body: {} }).device_fp).toBeNull();
  });

  it("stores raw_payload from the (pre-redacted) body supplied by the caller", () => {
    const redacted = { event_name: "lead" }; // caller already stripped PII
    const env = buildEnvelope({ body: redacted });
    expect(env.raw_payload).toEqual({ event_name: "lead" });
  });

  it("uses SCHEMA_VERSION 10 (lead_value/listing/vehicle columns added in FGP-33)", () => {
    expect(SCHEMA_VERSION).toBe(10);
    expect(buildEnvelope({ body: {} }).schema_version).toBe(10);
  });

  it("populates the device_fp score columns from deviceFpScore", () => {
    const env = buildEnvelope({
      body: {},
      deviceFp: "fp-hash",
      deviceFpScore: { confidence: 0.73, iosGuarded: false },
    });
    expect(env.device_fp_confidence).toBe(0.73);
    expect(env.device_fp_ios_guarded).toBe(false);
  });

  it("defaults the device_fp score columns to null when no score passed", () => {
    const env = buildEnvelope({ body: {} });
    expect(env.device_fp_confidence).toBeNull();
    expect(env.device_fp_ios_guarded).toBeNull();
  });

  it("defaults prev_page_url to null when absent", () => {
    expect(buildEnvelope({ body: {} }).prev_page_url).toBeNull();
  });

  it("carries the injected prevPageUrl", () => {
    const env = buildEnvelope({ body: {}, prevPageUrl: "https://a.example/x" });
    expect(env.prev_page_url).toBe("https://a.example/x");
  });

  it("ignores a body-supplied received_at (server clock is authoritative)", () => {
    const env = buildEnvelope({
      body: { received_at: "1999-01-01T00:00:00.000Z" },
      now: FIXED_NOW,
    });
    // received_at is the trusted gateway clock, never read from the body.
    expect(env.received_at).toBe("2026-07-15T12:00:00.000Z");
  });

  it("passes the resolved eventId through verbatim", () => {
    const env = buildEnvelope({
      body: { event_id: "ignored-here-resolved-in-route" },
      eventId: FIXED_ID,
    });
    expect(env.event_id).toBe(FIXED_ID);
  });

  it("defaults tracking_allowed=true and consent_state/consent_reason=null (backward-compatible)", () => {
    const env = buildEnvelope({ body: {} });
    expect(env.tracking_allowed).toBe(true);
    expect(env.consent_state).toBeNull();
    expect(env.consent_reason).toBeNull();
  });

  it("maps the injected consent decision including reason", () => {
    const env = buildEnvelope({
      body: {},
      consent: { trackingAllowed: false, state: "denied", reason: "gpc" },
    });
    expect(env.tracking_allowed).toBe(false);
    expect(env.consent_state).toBe("denied");
    expect(env.consent_reason).toBe("gpc");
  });

  it("defaults consent_reason to null when the consent input omits it", () => {
    const env = buildEnvelope({
      body: {},
      consent: { trackingAllowed: true, state: "granted" },
    });
    expect(env.consent_reason).toBeNull();
  });

  it("defaults bot_flag=false and bot_reason=null (backward-compatible)", () => {
    const env = buildEnvelope({ body: {} });
    expect(env.bot_flag).toBe(false);
    expect(env.bot_reason).toBeNull();
  });

  it("populates bot_flag/bot_reason from the bot sub-object", () => {
    const env = buildEnvelope({
      body: {},
      bot: { flag: true, reason: "ua:crawler" },
    });
    expect(env.bot_flag).toBe(true);
    expect(env.bot_reason).toBe("ua:crawler");
  });

  it("stamps bot metadata regardless of consent (not consent-gated)", () => {
    const env = buildEnvelope({
      body: {},
      consent: { trackingAllowed: false, state: "denied", reason: "gpc" },
      bot: { flag: true, reason: "ua:automation" },
    });
    // Denied tracking, but the operational bot metadata is still recorded.
    expect(env.tracking_allowed).toBe(false);
    expect(env.bot_flag).toBe(true);
    expect(env.bot_reason).toBe("ua:automation");
  });

  it("defaults bot_reason to null when the bot input omits it", () => {
    const env = buildEnvelope({ body: {}, bot: { flag: false } });
    expect(env.bot_flag).toBe(false);
    expect(env.bot_reason).toBeNull();
  });

  it("defaults lead_value/listing/vehicle to null when absent (backward-compatible)", () => {
    const env = buildEnvelope({ body: {} });
    expect(env.lead_value).toBeNull();
    expect(env.listing).toBeNull();
    expect(env.vehicle).toBeNull();
  });

  it("populates lead_value/listing/vehicle from the body", () => {
    const listing = { id: "L1", price: 42999, url: "https://s.example/l/1" };
    const vehicle = { make: "Acme", model: "X", year: 2024, vin: "VIN123" };
    const env = buildEnvelope({
      body: { event_name: "lead", lead_value: 5000, listing, vehicle },
    });
    expect(env.lead_value).toBe(5000);
    expect(env.listing).toEqual(listing);
    expect(env.vehicle).toEqual(vehicle);
  });

  it("populates the commerce fields from the query string (GET beacon)", () => {
    const env = buildEnvelope({
      body: {},
      query: {
        lead_value: "5000", // numeric string from the query
        listing: { id: "L1" }, // qs reconstructs listing[id]=… into an object
        vehicle: { make: "Acme" },
      },
    });
    expect(env.lead_value).toBe(5000);
    expect(env.listing).toEqual({ id: "L1" });
    expect(env.vehicle).toEqual({ make: "Acme" });
  });

  it("coerces a malformed lead_value to null and drops non-object listing/vehicle", () => {
    const env = buildEnvelope({
      body: { lead_value: "not-a-number", listing: "L1", vehicle: [1, 2] },
    });
    expect(env.lead_value).toBeNull();
    expect(env.listing).toBeNull();
    expect(env.vehicle).toBeNull();
  });
});
