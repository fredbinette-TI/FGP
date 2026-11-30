import { describe, expect, it } from "vitest";
import { buildDeadLetter, DEAD_LETTER_STAGE } from "../src/deadletter.js";
import { INGEST_PIPELINE } from "../src/envelope.js";

const FIXED_NOW = new Date("2026-07-15T12:00:00.000Z");
const FIXED_ID = "22222222-2222-4222-8222-222222222222";

describe("buildDeadLetter", () => {
  it("produces a record matching the dead_letter_events schema shape", () => {
    const record = buildDeadLetter({
      payload: { event_name: "hack" },
      reason: "event_name_not_allowed",
      detail: "event_name \"hack\" is not in the configured allowlist",
      sourceIp: "198.51.100.0",
      now: FIXED_NOW,
      errorId: FIXED_ID,
    });

    expect(record.error_id).toBe(FIXED_ID);
    expect(record.received_at).toBe("2026-07-15T12:00:00.000Z");
    expect(record.error_stage).toBe("validate");
    expect(DEAD_LETTER_STAGE).toBe("validate");
    expect(record.error_reason).toBe("event_name_not_allowed");
    expect(record.error_detail).toContain("hack");
    expect(record.source_ip).toBe("198.51.100.0");
    expect(record.ingest_pipeline).toBe(INGEST_PIPELINE);
    expect(record.attributes).toEqual({});
  });

  it("serializes raw_payload to a JSON STRING of the (redacted) body", () => {
    const record = buildDeadLetter({
      payload: { event_name: "lead" },
      reason: "r",
    });
    expect(typeof record.raw_payload).toBe("string");
    expect(JSON.parse(record.raw_payload)).toEqual({ event_name: "lead" });
  });

  it("keeps raw_payload a non-null STRING for an absent body (REQUIRED column)", () => {
    expect(buildDeadLetter({ payload: null, reason: "r" }).raw_payload).toBe("{}");
    expect(buildDeadLetter({ payload: undefined, reason: "r" }).raw_payload).toBe(
      "{}",
    );
  });

  it("defaults optional fields and generates an id/timestamp", () => {
    const record = buildDeadLetter({ payload: { a: 1 }, reason: "r" });
    expect(record.error_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(() => new Date(record.received_at).toISOString()).not.toThrow();
    expect(record.error_detail).toBeNull();
    expect(record.source_ip).toBeNull();
  });

  it("carries custom attributes and ingest pipeline", () => {
    const record = buildDeadLetter({
      payload: {},
      reason: "r",
      attributes: { retry: 2 },
      ingestPipeline: "custom/1",
    });
    expect(record.attributes).toEqual({ retry: 2 });
    expect(record.ingest_pipeline).toBe("custom/1");
  });
});
