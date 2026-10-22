import { describe, it, expect } from "vitest";
import {
  parseDecimal,
  formatPrice,
  formatRating,
  toCents,
  fromCents,
  estimateSubtotal,
  percentOfCents,
} from "@/lib/utils/money";

describe("parseDecimal", () => {
  it("parses a decimal string to a number", () => {
    expect(parseDecimal("120.50")).toBe(120.5);
  });
});

describe("toCents", () => {
  it("adds decimal strings without float drift", () => {
    expect(toCents("0.1") + toCents("0.2")).toBe(30);
  });

  it("parses a two-decimal string exactly", () => {
    expect(toCents("33.33")).toBe(3333);
  });

  it("pads a single-decimal string", () => {
    expect(toCents("120.5")).toBe(12050);
  });

  it("converts numbers via toFixed(2)", () => {
    expect(toCents(33.33)).toBe(3333);
  });

  it("rounds sub-cent strings half-up like the server", () => {
    expect(toCents("10.005")).toBe(1001);
  });
});

describe("fromCents", () => {
  it("converts integer cents back to dollars", () => {
    expect(fromCents(30)).toBe(0.3);
    expect(fromCents(9999)).toBe(99.99);
  });
});

describe("estimateSubtotal", () => {
  it("multiplies nights by price in cents", () => {
    expect(estimateSubtotal(3, "33.33")).toBe(99.99);
  });
});

describe("percentOfCents", () => {
  it("rounds 50% of 333.33 half-up to 166.67", () => {
    expect(fromCents(percentOfCents(toCents("333.33"), 50))).toBe(166.67);
  });

  it("rounds 25% of 10.01 (2.5025) to 2.50", () => {
    expect(fromCents(percentOfCents(toCents("10.01"), 25))).toBe(2.5);
  });
});

describe("formatPrice", () => {
  it("renders whole number strings without cents", () => {
    expect(formatPrice("120")).toBe("$120");
  });

  it("renders whole number values without cents, with thousands separators", () => {
    expect(formatPrice(1500)).toBe("$1,500");
  });

  it("renders fractional strings with 2 decimals", () => {
    expect(formatPrice("120.5")).toBe("$120.50");
  });
});

describe("formatRating", () => {
  it("returns null for null input", () => {
    expect(formatRating(null)).toBeNull();
  });

  it("formats a string rating to 2 decimals", () => {
    expect(formatRating("4.5")).toBe("4.50");
  });

  it("formats a whole number rating to 2 decimals", () => {
    expect(formatRating(5)).toBe("5.00");
  });
});
