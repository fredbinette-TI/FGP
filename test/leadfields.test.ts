import { describe, expect, it } from "vitest";
import { coerceLeadValue, extractLeadFields } from "../src/leadfields.js";

describe("coerceLeadValue", () => {
  it("accepts a non-negative integer / float", () => {
    expect(coerceLeadValue(5000)).toBe(5000);
    expect(coerceLeadValue(42.5)).toBe(42.5);
    expect(coerceLeadValue(0)).toBe(0);
  });

  it("accepts a numeric string (the GET-beacon form)", () => {
    expect(coerceLeadValue("5000")).toBe(5000);
    expect(coerceLeadValue("42.5")).toBe(42.5);
    expect(coerceLeadValue("0")).toBe(0);
    expect(coerceLeadValue("  12  ")).toBe(12); // trimmed
  });

  it("rejects a negative value", () => {
    expect(coerceLeadValue(-1)).toBeNull();
    expect(coerceLeadValue("-5")).toBeNull();
  });

  it("rejects non-finite values", () => {
    expect(coerceLeadValue(Number.NaN)).toBeNull();
    expect(coerceLeadValue(Number.POSITIVE_INFINITY)).toBeNull();
    expect(coerceLeadValue("Infinity")).toBeNull();
    expect(coerceLeadValue("NaN")).toBeNull();
  });

  it("rejects a non-numeric / empty string", () => {
    expect(coerceLeadValue("abc")).toBeNull();
    expect(coerceLeadValue("")).toBeNull();
    expect(coerceLeadValue("   ")).toBeNull();
    expect(coerceLeadValue("12px")).toBeNull();
  });

  it("rejects other types (boolean / array / object / null / undefined)", () => {
    expect(coerceLeadValue(true)).toBeNull();
    expect(coerceLeadValue(false)).toBeNull();
    expect(coerceLeadValue([])).toBeNull();
    expect(coerceLeadValue([5])).toBeNull();
    expect(coerceLeadValue({})).toBeNull();
    expect(coerceLeadValue(null)).toBeNull();
    expect(coerceLeadValue(undefined)).toBeNull();
  });
});

describe("extractLeadFields", () => {
  it("passes a plain listing / vehicle object through and coerces lead_value", () => {
    const listing = { id: "L1", price: 42999 };
    const vehicle = { make: "Acme", model: "X", year: 2024, vin: "VIN123" };
    expect(extractLeadFields({ lead_value: 5000, listing, vehicle })).toEqual({
      lead_value: 5000,
      listing,
      vehicle,
    });
  });

  it("nulls listing / vehicle when not a plain object (array / scalar)", () => {
    expect(
      extractLeadFields({ listing: [1, 2], vehicle: "car" }),
    ).toEqual({ lead_value: null, listing: null, vehicle: null });
  });

  it("defaults all three to null when absent", () => {
    expect(extractLeadFields({})).toEqual({
      lead_value: null,
      listing: null,
      vehicle: null,
    });
  });

  it("returns all null for a non-object body (array / scalar / null)", () => {
    expect(extractLeadFields([1, 2, 3])).toEqual({
      lead_value: null,
      listing: null,
      vehicle: null,
    });
    expect(extractLeadFields(null)).toEqual({
      lead_value: null,
      listing: null,
      vehicle: null,
    });
    expect(extractLeadFields("x")).toEqual({
      lead_value: null,
      listing: null,
      vehicle: null,
    });
  });

  it("falls back to the query string per-field (GET beacon)", () => {
    const fields = extractLeadFields(
      {},
      { lead_value: "1234", listing: { id: "L1" }, vehicle: { make: "Acme" } },
    );
    expect(fields).toEqual({
      lead_value: 1234,
      listing: { id: "L1" },
      vehicle: { make: "Acme" },
    });
  });

  it("prefers the body over the query when both carry a field", () => {
    const fields = extractLeadFields(
      { lead_value: 10, listing: { id: "body" } },
      { lead_value: "999", listing: { id: "query" }, vehicle: { make: "Q" } },
    );
    expect(fields.lead_value).toBe(10);
    expect(fields.listing).toEqual({ id: "body" });
    // vehicle only in the query → the fallback still fills it.
    expect(fields.vehicle).toEqual({ make: "Q" });
  });

  it("never throws on hostile input", () => {
    expect(() => extractLeadFields(undefined)).not.toThrow();
    expect(() => extractLeadFields(12345)).not.toThrow();
  });
});
