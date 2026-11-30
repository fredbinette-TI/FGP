import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { buildApp } from "../src/app.js";
import type { Envelope } from "../src/envelope.js";
import type { DeadLetterEnvelope } from "../src/deadletter.js";
import { hashFingerprint } from "../src/fingerprint.js";
import type { Publisher } from "../src/publisher.js";

const PEPPER = "s3cr3t-pepper";

function fakePublisher(): Publisher & {
  calls: Envelope[];
  deadLetters: DeadLetterEnvelope[];
} {
  const calls: Envelope[] = [];
  const deadLetters: DeadLetterEnvelope[] = [];
  return {
    calls,
    deadLetters,
    async publishEvent(envelope: Envelope) {
      calls.push(envelope);
    },
    async publishDeadLetter(record: DeadLetterEnvelope) {
      deadLetters.push(record);
    },
  };
}

describe("GET /healthz", () => {
  it("returns 200", async () => {
    const app = buildApp({ publisher: fakePublisher() });
    const res = await request(app).get("/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("POST /e", () => {
  it("returns 204 and publishes exactly once for valid JSON", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .post("/e")
      .set("Content-Type", "application/json")
      .set("User-Agent", "test-agent")
      .set("X-Forwarded-For", "198.51.100.9, 10.0.0.1")
      .send({ event_name: "pageview", pixel_id: "px_1" });

    expect(res.status).toBe(204);
    expect(publisher.calls).toHaveLength(1);

    const env = publisher.calls[0];
    expect(env.event_id).toBeTruthy();
    expect(env.received_at).toBeTruthy();
    expect(env.raw_payload).toEqual({ event_name: "pageview", pixel_id: "px_1" });
    expect(env.event_name).toBe("pageview");
    expect(env.pixel_id).toBe("px_1");
    // source_ip is privacy-truncated (/24) by default (FGP-11).
    expect(env.source_ip).toBe("198.51.100.0");
    expect(env.user_agent).toBe("test-agent");
  });

  it("returns 400 on invalid JSON and does not publish", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .post("/e")
      .set("Content-Type", "application/json")
      .send("{ not valid json ");

    expect(res.status).toBe(400);
    expect(publisher.calls).toHaveLength(0);
  });

  it("returns 413 when the body exceeds the size cap", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, bodyLimit: "1kb" });

    const big = { blob: "x".repeat(5000) };
    const res = await request(app)
      .post("/e")
      .set("Content-Type", "application/json")
      .send(big);

    expect(res.status).toBe(413);
    expect(publisher.calls).toHaveLength(0);
  });

  it("mints and Set-Cookies all three identity ids when none are present", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app).post("/e").send({ event_name: "pageview" });

    expect(res.status).toBe(204);
    const cookies = res.headers["set-cookie"] as unknown as string[];
    expect(cookies).toHaveLength(3);
    expect(cookies.some((c) => c.startsWith("ti_uid="))).toBe(true);
    expect(cookies.some((c) => c.startsWith("ti_global="))).toBe(true);
    expect(cookies.some((c) => c.startsWith("ti_sess="))).toBe(true);

    const env = publisher.calls[0];
    expect(env.ti_uid).toBeTruthy();
    expect(env.ti_global).toBeTruthy();
    expect(env.ti_sess).toBeTruthy();
  });

  it("never overwrites durable ids on a follow-up request that echoes them", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    // First hit mints the ids.
    const first = await request(app).post("/e").send({ n: 1 });
    const setCookies = first.headers["set-cookie"] as unknown as string[];
    const uidVal = publisher.calls[0].ti_uid!;
    const globalVal = publisher.calls[0].ti_global!;
    const sessVal = publisher.calls[0].ti_sess!;

    // Echo the minted cookies back on a second hit.
    const cookieHeader = setCookies
      .map((c) => c.split(";")[0])
      .join("; ");
    const second = await request(app)
      .post("/e")
      .set("Cookie", cookieHeader)
      .send({ n: 2 });

    expect(second.status).toBe(204);
    const follow = (second.headers["set-cookie"] as unknown as string[]) ?? [];
    // never-overwrite: no Set-Cookie for the durable ids.
    expect(follow.some((c) => c.startsWith("ti_uid="))).toBe(false);
    expect(follow.some((c) => c.startsWith("ti_global="))).toBe(false);
    // ti_sess is refreshed each hit (sliding window).
    expect(follow.some((c) => c.startsWith("ti_sess="))).toBe(true);

    // The published envelope carries the same id values.
    const env = publisher.calls[1];
    expect(env.ti_uid).toBe(uidVal);
    expect(env.ti_global).toBe(globalVal);
    expect(env.ti_sess).toBe(sessVal);
  });

  it("hashes lead PII and strips it from raw_payload when a pepper is set", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: "s3cr3t-pepper" });

    const res = await request(app)
      .post("/e")
      .send({
        event_name: "lead",
        email: "Test@Example.COM",
        phone: "+1 (555) 123-4567",
      });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.email_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(env.phone_sha256).toMatch(/^[0-9a-f]{64}$/);
    // raw_payload must not carry the raw email/phone.
    expect(env.raw_payload).toEqual({ event_name: "lead" });
    const serialized = JSON.stringify(env.raw_payload);
    expect(serialized).not.toContain("Example.COM");
    expect(serialized).not.toContain("555");
    // Named-field extraction is unaffected by redaction.
    expect(env.event_name).toBe("lead");
  });

  it("fails closed with no pepper: redacts PII but leaves hash columns null", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher }); // no pepper configured

    const res = await request(app)
      .post("/e")
      .send({ event_name: "lead", email: "test@example.com" });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.email_sha256).toBeNull();
    expect(env.phone_sha256).toBeNull();
    expect(env.raw_payload).toEqual({ event_name: "lead" });
    expect(JSON.stringify(env.raw_payload)).not.toContain("example.com");
  });

  it("hashes the device fingerprint and strips advanced signals from raw_payload", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    const fp = {
      language: "en-US",
      timezone: "America/New_York",
      screenWidth: 2560,
      canvas: "data:image/png;base64,AAAAentropy",
      webglVendor: "Acme GPU",
    };
    const res = await request(app)
      .post("/e")
      .send({ event_name: "pageview", fp });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    // device_fp is the peppered HMAC over ALL components (advanced included).
    expect(env.device_fp).toBe(hashFingerprint(fp, PEPPER));
    expect(env.device_fp).toMatch(/^[0-9a-f]{64}$/);
    // raw_payload keeps coarse signals but drops the high-entropy advanced ones.
    expect(env.raw_payload).toEqual({
      event_name: "pageview",
      fp: { language: "en-US", timezone: "America/New_York", screenWidth: 2560 },
    });
    const serialized = JSON.stringify(env.raw_payload);
    expect(serialized).not.toContain("AAAAentropy");
    expect(serialized).not.toContain("Acme GPU");
  });

  it("fails closed on the fingerprint with no pepper (device_fp null)", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher }); // no pepper configured

    const res = await request(app)
      .post("/e")
      .send({ event_name: "pageview", fp: { language: "en" } });

    expect(res.status).toBe(204);
    expect(publisher.calls[0].device_fp).toBeNull();
  });

  it("scores a rich fingerprint bag (confidence + not iOS-guarded)", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    const fp = {
      language: "en-US",
      timezone: "America/New_York",
      screenWidth: 2560,
      screenHeight: 1440,
      canvas: "data:image/png;base64,AAAAentropy",
      webglRenderer: "Acme GPU 9000",
      audio: "124.043",
      fonts: "Arial,Helvetica,Times",
    };
    const res = await request(app)
      .post("/e")
      .set(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36",
      )
      .send({ event_name: "pageview", fp });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.device_fp).toMatch(/^[0-9a-f]{64}$/);
    expect(env.device_fp_confidence).toBeGreaterThan(0.5);
    expect(env.device_fp_ios_guarded).toBe(false);
  });

  it("guards + caps confidence on an iOS User-Agent", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    const fp = {
      language: "en-US",
      timezone: "America/New_York",
      canvas: "data:image/png;base64,AAAAentropy",
      webglRenderer: "Apple GPU",
      fonts: "Arial,Helvetica",
    };
    const res = await request(app)
      .post("/e")
      .set(
        "User-Agent",
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Mobile/15E148 Safari/604.1",
      )
      .send({ event_name: "pageview", fp });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.device_fp).toMatch(/^[0-9a-f]{64}$/);
    expect(env.device_fp_ios_guarded).toBe(true);
    // Capped below the re-link threshold.
    expect(env.device_fp_confidence!).toBeLessThanOrEqual(0.4);
  });

  it("leak invariant: score is null exactly when device_fp is null (no pepper)", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher }); // no pepper → device_fp null

    const res = await request(app)
      .post("/e")
      .send({ event_name: "pageview", fp: { language: "en", canvas: "x" } });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.device_fp).toBeNull();
    expect(env.device_fp_confidence).toBeNull();
    expect(env.device_fp_ios_guarded).toBeNull();
  });

  it("returns 500 without an unhandled throw when publishing fails", async () => {
    const publisher: Publisher = {
      publishEvent: vi.fn().mockRejectedValue(new Error("pubsub down")),
    };
    const app = buildApp({ publisher });

    const res = await request(app).post("/e").send({ ok: true });
    expect(res.status).toBe(500);
  });

  it("stamps Cache-Control: no-store and CORS headers on the response", async () => {
    const publisher = fakePublisher();
    const app = buildApp({
      publisher,
      allowedOrigins: ["https://tenant.example"],
    });

    const res = await request(app)
      .post("/e")
      .set("Origin", "https://tenant.example")
      .send({ event_name: "pageview" });

    expect(res.status).toBe(204);
    // CDN hazard guard: /e must never be cached (CACHE_ALL_STATIC backend).
    expect(res.headers["cache-control"]).toBe("no-store");
    // Credentialed CORS: reflect the origin (never `*`) + Vary: Origin.
    expect(res.headers["access-control-allow-origin"]).toBe(
      "https://tenant.example",
    );
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(res.headers["vary"]).toContain("Origin");
  });
});

describe("OPTIONS /e (CORS preflight)", () => {
  it("returns 204 with CORS headers and never publishes", async () => {
    const publisher = fakePublisher();
    const app = buildApp({
      publisher,
      allowedOrigins: ["https://tenant.example"],
    });

    const res = await request(app)
      .options("/e")
      .set("Origin", "https://tenant.example")
      .set("Access-Control-Request-Method", "POST");

    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(
      "https://tenant.example",
    );
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(res.headers["access-control-allow-methods"]).toContain("POST");
    expect(res.headers["vary"]).toContain("Origin");
    // Preflight must not run the collect path.
    expect(publisher.calls).toHaveLength(0);
  });
});

describe("GET /e (image beacon)", () => {
  it("returns a 1x1 GIF, publishes once, mints cookies and sets no-store", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .get("/e")
      .query({ event_name: "pageview", pixel_id: "px_1" })
      .set("User-Agent", "test-agent");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/gif");
    expect(res.headers["cache-control"]).toBe("no-store");

    // A valid 1x1 transparent GIF (43 bytes, starts with the GIF89a magic).
    expect(Buffer.isBuffer(res.body)).toBe(true);
    expect(res.body.length).toBe(43);
    expect(res.body.slice(0, 6).toString("latin1")).toBe("GIF89a");

    expect(publisher.calls).toHaveLength(1);
    const env = publisher.calls[0];
    expect(env.event_name).toBe("pageview");
    expect(env.pixel_id).toBe("px_1");
    expect(env.user_agent).toBe("test-agent");
    expect(env.ti_uid).toBeTruthy();
    expect(env.ti_global).toBeTruthy();
    expect(env.ti_sess).toBeTruthy();

    const cookies = res.headers["set-cookie"] as unknown as string[];
    expect(cookies).toHaveLength(3);
  });

  it("hashes the device fingerprint from the query fp[...] block", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    // express's qs parser turns `fp[key]=value` into a nested object.
    const res = await request(app)
      .get("/e")
      .query("event_name=pageview&fp[language]=en&fp[timezone]=UTC");

    expect(res.status).toBe(200);
    const env = publisher.calls[0];
    expect(env.device_fp).toBe(
      hashFingerprint({ language: "en", timezone: "UTC" }, PEPPER),
    );
    expect(env.device_fp).toMatch(/^[0-9a-f]{64}$/);
  });

  it("degrades to 500 without an unhandled throw when publishing fails", async () => {
    const publisher: Publisher = {
      publishEvent: vi.fn().mockRejectedValue(new Error("pubsub down")),
    };
    const app = buildApp({ publisher });

    const res = await request(app).get("/e").query({ event_name: "x" });
    expect(res.status).toBe(500);
  });
});

describe("consent gating on /e", () => {
  it("granted (default) mints cookies, hashes PII, sets tracking_allowed=true", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    const res = await request(app)
      .post("/e")
      .send({ event_name: "lead", email: "a@b.com", fp: { language: "en" } });

    expect(res.status).toBe(204);
    expect(res.headers["set-cookie"]).toBeDefined();
    const env = publisher.calls[0];
    expect(env.tracking_allowed).toBe(true);
    expect(env.consent_state).toBe("granted");
    // Nothing objected → the configured default decided the grant.
    expect(env.consent_reason).toBe("default");
    expect(env.email_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(env.device_fp).toMatch(/^[0-9a-f]{64}$/);
    // A score exists iff device_fp exists.
    expect(env.device_fp_confidence).not.toBeNull();
    expect(env.device_fp_ios_guarded).not.toBeNull();
  });

  it("denied (default policy) emits no Set-Cookie, nulls hashes/device_fp, still 204, redacts PII", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER, defaultConsent: "denied" });

    const res = await request(app)
      .post("/e")
      .send({ event_name: "lead", email: "a@b.com", fp: { language: "en" } });

    expect(res.status).toBe(204);
    // No identity cookies minted under denial.
    expect(res.headers["set-cookie"]).toBeUndefined();

    const env = publisher.calls[0];
    expect(env.tracking_allowed).toBe(false);
    expect(env.consent_state).toBe("denied");
    // Denial came from the configured default policy.
    expect(env.consent_reason).toBe("default");
    // Hash / device_fp columns nulled...
    expect(env.email_sha256).toBeNull();
    expect(env.phone_sha256).toBeNull();
    expect(env.device_fp).toBeNull();
    // ...and the score is null too (leak invariant: score null iff device_fp null).
    expect(env.device_fp_confidence).toBeNull();
    expect(env.device_fp_ios_guarded).toBeNull();
    // ...ids null (nothing minted)...
    expect(env.ti_uid).toBeNull();
    expect(env.ti_global).toBeNull();
    expect(env.ti_sess).toBeNull();
    // ...but redaction still ran — raw PII never reaches raw_payload.
    expect(JSON.stringify(env.raw_payload)).not.toContain("a@b.com");
    expect(env.raw_payload).toEqual({ event_name: "lead", fp: { language: "en" } });
  });

  it("honors Sec-GPC: 1 as a denial", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    const res = await request(app)
      .post("/e")
      .set("Sec-GPC", "1")
      .send({ event_name: "pageview", email: "a@b.com" });

    expect(res.status).toBe(204);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(publisher.calls[0].tracking_allowed).toBe(false);
    expect(publisher.calls[0].consent_state).toBe("denied");
    expect(publisher.calls[0].consent_reason).toBe("gpc");
    expect(publisher.calls[0].email_sha256).toBeNull();
  });

  it("honors DNT: 1 as a denial and can be disabled via honorDntGpc:false", async () => {
    const denied = fakePublisher();
    await request(buildApp({ publisher: denied }))
      .post("/e")
      .set("DNT", "1")
      .send({ event_name: "pageview" });
    expect(denied.calls[0].tracking_allowed).toBe(false);
    expect(denied.calls[0].consent_reason).toBe("dnt");

    const honored = fakePublisher();
    await request(buildApp({ publisher: honored, honorDntGpc: false }))
      .post("/e")
      .set("DNT", "1")
      .send({ event_name: "pageview" });
    expect(honored.calls[0].tracking_allowed).toBe(true);
    // With DNT honoring disabled the header is ignored → default policy decides.
    expect(honored.calls[0].consent_reason).toBe("default");
  });

  it("reuses valid ids for continuity under denial but emits no Set-Cookie", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, defaultConsent: "denied" });

    const uid = "11111111-1111-4111-8111-111111111111";
    const res = await request(app)
      .post("/e")
      .set("Cookie", `ti_uid=${uid}`)
      .send({ event_name: "pageview" });

    expect(res.status).toBe(204);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(publisher.calls[0].ti_uid).toBe(uid);
  });

  it("an explicit payload consent overrides the granted default", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    await request(app)
      .post("/e")
      .send({ event_name: "pageview", consent: "denied" });

    expect(publisher.calls[0].tracking_allowed).toBe(false);
    expect(publisher.calls[0].consent_state).toBe("denied");
    // The explicit payload signal — not the default — decided this.
    expect(publisher.calls[0].consent_reason).toBe("payload");
  });

  it("GET beacon still returns a GIF under denial", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, defaultConsent: "denied" });

    const res = await request(app).get("/e").query({ event_name: "pageview" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/gif");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(publisher.calls[0].tracking_allowed).toBe(false);
  });
});

describe("bot/abuse filter on /e (FGP-19)", () => {
  const CRAWLER_UA =
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

  it("flags a crawler UA on POST with the right reason token", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .post("/e")
      .set("User-Agent", CRAWLER_UA)
      .send({ event_name: "pageview" });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.bot_flag).toBe(true);
    expect(env.bot_reason).toBe("ua:crawler");
    // The categorical token never embeds the raw UA.
    expect(env.bot_reason).not.toContain("Googlebot");
  });

  it("flags an automation client (curl) as ua:automation", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    await request(app)
      .post("/e")
      .set("User-Agent", "curl/8.4.0")
      .send({ event_name: "pageview" });

    expect(publisher.calls[0].bot_flag).toBe(true);
    expect(publisher.calls[0].bot_reason).toBe("ua:automation");
  });

  it("flags the GET beacon and still returns a GIF", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .get("/e")
      .query({ event_name: "pageview" })
      .set("User-Agent", CRAWLER_UA);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/gif");
    expect(publisher.calls[0].bot_flag).toBe(true);
    expect(publisher.calls[0].bot_reason).toBe("ua:crawler");
  });

  it("does not flag a benign Chrome request", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    await request(app)
      .post("/e")
      .set(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36",
      )
      .send({ event_name: "pageview" });

    expect(publisher.calls[0].bot_flag).toBe(false);
    expect(publisher.calls[0].bot_reason).toBeNull();
  });

  it("stamps bot metadata even under consent denial (not consent-gated)", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER, defaultConsent: "denied" });

    const res = await request(app)
      .post("/e")
      .set("User-Agent", CRAWLER_UA)
      .send({ event_name: "lead", email: "a@b.com" });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    // Tracking denied → identity/PII nulled ...
    expect(env.tracking_allowed).toBe(false);
    expect(env.email_sha256).toBeNull();
    // ... but the operational bot flag is still recorded.
    expect(env.bot_flag).toBe(true);
    expect(env.bot_reason).toBe("ua:crawler");
  });

  it("honors operator-supplied botUaPatterns", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, botUaPatterns: ["acmescanner"] });

    await request(app)
      .post("/e")
      .set("User-Agent", "AcmeScanner/1.0")
      .send({ event_name: "pageview" });

    expect(publisher.calls[0].bot_flag).toBe(true);
    expect(publisher.calls[0].bot_reason).toBe("ua:automation");
  });

  it("disables classification via enableBotFilter:false (flag false, reason null)", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, enableBotFilter: false });

    await request(app)
      .post("/e")
      .set("User-Agent", CRAWLER_UA)
      .send({ event_name: "pageview" });

    expect(publisher.calls[0].bot_flag).toBe(false);
    expect(publisher.calls[0].bot_reason).toBeNull();
  });
});

describe("commerce fields on /e (FGP-33)", () => {
  it("POST carries lead_value/listing/vehicle into the published envelope", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const listing = { id: "L1", price: 42999, url: "https://shop.example/l/1" };
    const vehicle = { make: "Acme", model: "X", year: 2024, vin: "VIN123" };
    const res = await request(app)
      .post("/e")
      .send({ event_name: "lead", lead_value: 5000, listing, vehicle });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.lead_value).toBe(5000);
    expect(env.listing).toEqual(listing);
    expect(env.vehicle).toEqual(vehicle);
    // The raw objects still ride verbatim through raw_payload (JSON columns).
    expect(env.raw_payload).toEqual({
      event_name: "lead",
      lead_value: 5000,
      listing,
      vehicle,
    });
  });

  it("GET beacon reconstructs the commerce columns from the query string", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    // express's qs parser turns listing[id]=… into a nested object; the numeric
    // string coerces to a FLOAT64.
    const res = await request(app)
      .get("/e")
      .query(
        "event_name=lead&lead_value=5000&listing[id]=L1&vehicle[make]=Acme&vehicle[model]=X",
      );

    expect(res.status).toBe(200);
    const env = publisher.calls[0];
    expect(env.lead_value).toBe(5000);
    expect(env.listing).toEqual({ id: "L1" });
    expect(env.vehicle).toEqual({ make: "Acme", model: "X" });
  });

  it("defaults the commerce columns to null when absent", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    await request(app).post("/e").send({ event_name: "pageview" });
    const env = publisher.calls[0];
    expect(env.lead_value).toBeNull();
    expect(env.listing).toBeNull();
    expect(env.vehicle).toBeNull();
  });

  it("lands the commerce fields even under consent denial (not consent-gated)", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER, defaultConsent: "denied" });

    const res = await request(app)
      .post("/e")
      .send({
        event_name: "lead",
        email: "a@b.com",
        lead_value: 7500,
        listing: { id: "L9" },
        vehicle: { make: "Acme" },
      });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    // Tracking denied → identity/PII nulled ...
    expect(env.tracking_allowed).toBe(false);
    expect(env.email_sha256).toBeNull();
    // ... but the commerce/intent fields still land (product context, not PII).
    expect(env.lead_value).toBe(7500);
    expect(env.listing).toEqual({ id: "L9" });
    expect(env.vehicle).toEqual({ make: "Acme" });
    // Redaction still ran on the body feeding raw_payload / listing / vehicle.
    expect(JSON.stringify(env.raw_payload)).not.toContain("a@b.com");
  });

  it("extraction runs on the redacted body — PII nested in listing is still stripped", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    const res = await request(app)
      .post("/e")
      .send({
        event_name: "lead",
        lead_value: 100,
        // A stray email nested under listing must be redacted at any depth.
        listing: { id: "L1", email: "buyer@example.com" },
      });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.lead_value).toBe(100);
    // The nested PII is dropped from the passed-through listing object.
    expect(env.listing).toEqual({ id: "L1" });
    expect(JSON.stringify(env.listing)).not.toContain("buyer@example.com");
  });
});

describe("opt-out", () => {
  it("GET|POST /optout sets ti_optout, expires identity cookies, no-store, 204", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    for (const method of ["get", "post"] as const) {
      const res = await request(app)[method]("/optout");
      expect(res.status).toBe(204);
      expect(res.headers["cache-control"]).toBe("no-store");

      const cookies = res.headers["set-cookie"] as unknown as string[];
      expect(cookies.some((c) => c.startsWith("ti_optout=1"))).toBe(true);
      // The three identity cookies are cleared (Max-Age=0).
      for (const name of ["ti_uid", "ti_global", "ti_sess"]) {
        const line = cookies.find((c) => c.startsWith(`${name}=`))!;
        expect(line).toContain("Max-Age=0");
      }
    }
    // /optout never publishes an event.
    expect(publisher.calls).toHaveLength(0);
  });

  it("a request carrying ti_optout is suppressed: null ids, expiry cookies, tracking_allowed=false", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, pepper: PEPPER });

    const uid = "11111111-1111-4111-8111-111111111111";
    const res = await request(app)
      .post("/e")
      .set("Cookie", `ti_optout=1; ti_uid=${uid}`)
      .send({ event_name: "lead", email: "a@b.com" });

    expect(res.status).toBe(204);
    const env = publisher.calls[0];
    expect(env.tracking_allowed).toBe(false);
    expect(env.consent_state).toBe("denied");
    // The durable opt-out cookie is the most-authoritative rung.
    expect(env.consent_reason).toBe("optout");
    // Opt-out nulls the ids even though a valid ti_uid was echoed.
    expect(env.ti_uid).toBeNull();
    expect(env.email_sha256).toBeNull();
    // The response actively clears any lingering identity cookies.
    const cookies = res.headers["set-cookie"] as unknown as string[];
    for (const name of ["ti_uid", "ti_global", "ti_sess"]) {
      expect(cookies.find((c) => c.startsWith(`${name}=`))).toContain("Max-Age=0");
    }
    // Redaction still ran.
    expect(JSON.stringify(env.raw_payload)).not.toContain("a@b.com");
  });
});

describe("validation & dead-letter on /e", () => {
  it("sanitizes a bad URL field but still publishes (soft) with truncated source_ip", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .post("/e")
      .set("X-Forwarded-For", "198.51.100.9, 10.0.0.1")
      .send({
        event_name: "pageview",
        page_url: "javascript:alert(1)",
        url: "https://user:pass@example.com/p",
      });

    expect(res.status).toBe(204);
    expect(publisher.calls).toHaveLength(1);
    expect(publisher.deadLetters).toHaveLength(0);

    const env = publisher.calls[0];
    // Bad scheme nulled; credentials stripped from the salvageable URL.
    expect(env.raw_payload).toEqual({
      event_name: "pageview",
      page_url: null,
      url: "https://example.com/p",
    });
    // source_ip truncated /24.
    expect(env.source_ip).toBe("198.51.100.0");
  });

  it("slugs an odd event_name (soft) and keeps the event", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .post("/e")
      .send({ event_name: "Page View!!" });

    expect(res.status).toBe(204);
    expect(publisher.calls[0].event_name).toBe("Page_View_");
  });

  it("dead-letters a hard-invalid event (allowlist miss) and still returns 204", async () => {
    const publisher = fakePublisher();
    const app = buildApp({
      publisher,
      pepper: PEPPER,
      allowedEventNames: ["pageview", "purchase"],
    });

    const res = await request(app)
      .post("/e")
      .set("X-Forwarded-For", "198.51.100.9")
      .send({ event_name: "totally_unexpected", email: "a@b.com" });

    // Never break the page — dead-lettering IS the "don't lose it silently" path.
    expect(res.status).toBe(204);
    // Routed to the dead-letter path, NOT the normal event topic.
    expect(publisher.calls).toHaveLength(0);
    expect(publisher.deadLetters).toHaveLength(1);

    const dl = publisher.deadLetters[0];
    expect(dl.error_stage).toBe("validate");
    expect(dl.error_reason).toBe("event_name_not_allowed");
    // source_ip truncated, raw_payload is a JSON STRING of the REDACTED body.
    expect(dl.source_ip).toBe("198.51.100.0");
    expect(typeof dl.raw_payload).toBe("string");
    expect(dl.raw_payload).not.toContain("a@b.com");
    expect(JSON.parse(dl.raw_payload)).toEqual({ event_name: "totally_unexpected" });
  });

  it("GET beacon dead-letters a hard-invalid event and still returns a GIF", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, allowedEventNames: ["pageview"] });

    const res = await request(app).get("/e").query({ event_name: "nope" });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/gif");
    expect(publisher.calls).toHaveLength(0);
    expect(publisher.deadLetters).toHaveLength(1);
  });

  it("returns 500 without an unhandled throw when the dead-letter publish fails", async () => {
    const publisher: Publisher = {
      publishEvent: vi.fn(),
      publishDeadLetter: vi.fn().mockRejectedValue(new Error("pubsub down")),
    };
    const app = buildApp({ publisher, allowedEventNames: ["pageview"] });

    const res = await request(app).post("/e").send({ event_name: "nope" });
    expect(res.status).toBe(500);
  });

  it("can disable source_ip truncation via truncateIp:false", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, truncateIp: false });

    const res = await request(app)
      .post("/e")
      .set("X-Forwarded-For", "198.51.100.9, 10.0.0.1")
      .send({ event_name: "pageview" });

    expect(res.status).toBe(204);
    expect(publisher.calls[0].source_ip).toBe("198.51.100.9");
  });
});

describe("enrichment on /e (FGP-12)", () => {
  const CLIENT_EVENT_ID = "22222222-2222-4222-8222-222222222222";

  it("honors a well-formed client event_id in the published envelope", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    await request(app)
      .post("/e")
      .send({ event_name: "pageview", event_id: CLIENT_EVENT_ID });

    expect(publisher.calls[0].event_id).toBe(CLIENT_EVENT_ID);
  });

  it("mints server-side when the client event_id is junk (no spoofing)", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    await request(app)
      .post("/e")
      .send({ event_name: "pageview", event_id: "not-a-uuid" });

    expect(publisher.calls[0].event_id).not.toBe("not-a-uuid");
    expect(publisher.calls[0].event_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("merges the ti_page Set-Cookie with the identity cookies (array form)", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .post("/e")
      .send({ event_name: "pageview", page_url: "https://shop.example/a" });

    expect(res.status).toBe(204);
    const cookies = res.headers["set-cookie"] as unknown as string[];
    expect(Array.isArray(cookies)).toBe(true);
    // Identity trio + the ti_page navigation cookie, one line each.
    expect(cookies.some((c) => c.startsWith("ti_uid="))).toBe(true);
    expect(cookies.some((c) => c.startsWith("ti_global="))).toBe(true);
    expect(cookies.some((c) => c.startsWith("ti_sess="))).toBe(true);
    expect(cookies.some((c) => c.startsWith("ti_page="))).toBe(true);
  });

  it("round-trips ti_page across two POSTs yielding a non-null prev_page_url", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const first = await request(app)
      .post("/e")
      .send({ event_name: "pageview", page_url: "https://shop.example/product/1" });
    const setCookies = first.headers["set-cookie"] as unknown as string[];
    expect(setCookies.some((c) => c.startsWith("ti_page="))).toBe(true);
    // First hit of the session: no prior page, no referrer.
    expect(publisher.calls[0].prev_page_url).toBeNull();

    const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
    const second = await request(app)
      .post("/e")
      .set("Cookie", cookieHeader)
      .send({ event_name: "pageview", page_url: "https://shop.example/cart" });

    expect(second.status).toBe(204);
    expect(publisher.calls[1].prev_page_url).toBe(
      "https://shop.example/product/1",
    );
  });

  it("opt-out expires the ti_page cookie and nulls prev_page_url", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .post("/e")
      .set("Cookie", "ti_optout=1; ti_page=https://a.example/x")
      .send({ event_name: "pageview", page_url: "https://a.example/y" });

    expect(res.status).toBe(204);
    const cookies = res.headers["set-cookie"] as unknown as string[];
    expect(cookies.find((c) => c.startsWith("ti_page="))).toContain(
      "Max-Age=0",
    );
    expect(publisher.calls[0].prev_page_url).toBeNull();
  });

  it("denied consent emits no ti_page Set-Cookie but reuses the value and still 204s", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, defaultConsent: "denied" });

    const res = await request(app)
      .post("/e")
      .set("Cookie", "ti_page=https://a.example/x")
      .send({ event_name: "pageview", page_url: "https://a.example/y" });

    expect(res.status).toBe(204);
    // No cookie mutation of any kind under denial.
    expect(res.headers["set-cookie"]).toBeUndefined();
    // But the prior page is reused for continuity.
    expect(publisher.calls[0].prev_page_url).toBe("https://a.example/x");
  });

  it("GET beacon still returns a GIF while enriching prev_page_url", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher });

    const res = await request(app)
      .get("/e")
      .query({ event_name: "pageview", page_url: "https://a.example/y" });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/gif");
    const cookies = res.headers["set-cookie"] as unknown as string[];
    expect(cookies.some((c) => c.startsWith("ti_page="))).toBe(true);
  });

  it("can disable prev_page enrichment via enablePrevPage:false", async () => {
    const publisher = fakePublisher();
    const app = buildApp({ publisher, enablePrevPage: false });

    const res = await request(app)
      .post("/e")
      .set("Cookie", "ti_page=https://a.example/x")
      .send({ event_name: "pageview", page_url: "https://a.example/y" });

    expect(res.status).toBe(204);
    const cookies = (res.headers["set-cookie"] as unknown as string[]) ?? [];
    expect(cookies.some((c) => c.startsWith("ti_page="))).toBe(false);
    expect(publisher.calls[0].prev_page_url).toBeNull();
  });
});
