import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Prisma } from "@prisma/client";
import {
  calculateRefundPolicy,
  computeRefundAmount,
  toStripeCents,
} from "../../modules/payments/payment.helpers.js";

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

describe("calculateRefundPolicy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-30T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns 100% refund when check-in is strictly more than 48h away", () => {
    const checkIn = new Date(Date.now() + 72 * HOUR);

    const policy = calculateRefundPolicy(checkIn);

    expect(policy).toMatchObject({
      refundPercent: 100,
      daysUntilCheckIn: 3,
      isAutoApprove: false,
      hoursUntilCheckIn: 72,
      msUntilCheckIn: 72 * HOUR,
    });
  });

  it("returns 50% refund at exactly 48h (boundary - not strictly greater)", () => {
    const checkIn = new Date(Date.now() + 48 * HOUR);

    const policy = calculateRefundPolicy(checkIn);

    expect(policy).toMatchObject({
      refundPercent: 50,
      daysUntilCheckIn: 2,
      isAutoApprove: false,
      hoursUntilCheckIn: 48,
      msUntilCheckIn: 48 * HOUR,
    });
  });

  it("returns 0% refund when less than 24h remain", () => {
    const checkIn = new Date(Date.now() + 23 * HOUR + 59 * MINUTE);

    const policy = calculateRefundPolicy(checkIn);

    const expectedMs = 23 * HOUR + 59 * MINUTE;
    expect(policy).toMatchObject({
      refundPercent: 0,
      daysUntilCheckIn: 1,
      isAutoApprove: false,
      msUntilCheckIn: expectedMs,
    });
    expect(policy.hoursUntilCheckIn).toBeCloseTo(expectedMs / HOUR, 5);
  });

  it("handles negative time (check-in in the past) as 0-day, 0% refund", () => {
    const checkIn = new Date(Date.now() - 2 * HOUR);

    const policy = calculateRefundPolicy(checkIn);

    expect(policy).toMatchObject({
      refundPercent: 0,
      daysUntilCheckIn: 0,
      isAutoApprove: false,
      msUntilCheckIn: -2 * HOUR,
      hoursUntilCheckIn: -2,
    });
  });

  it("marks isAutoApprove true when check-in is more than 7 days away", () => {
    const checkIn = new Date(Date.now() + 8 * 24 * HOUR);

    const policy = calculateRefundPolicy(checkIn);

    expect(policy).toMatchObject({
      isAutoApprove: true,
      refundPercent: 100,
      daysUntilCheckIn: 8,
      hoursUntilCheckIn: 192,
      msUntilCheckIn: 8 * 24 * HOUR,
    });
  });

  it("marks isAutoApprove false when check-in is exactly 7 days away", () => {
    const checkIn = new Date(Date.now() + 7 * 24 * HOUR);

    const policy = calculateRefundPolicy(checkIn);

    expect(policy).toMatchObject({
      isAutoApprove: false,
      refundPercent: 100,
      daysUntilCheckIn: 7,
      hoursUntilCheckIn: 168,
      msUntilCheckIn: 7 * 24 * HOUR,
    });
  });

  it("keeps isAutoApprove false under 7 days with ceil rounding", () => {
    const checkIn = new Date(Date.now() + 5 * 24 * HOUR + HOUR);

    const policy = calculateRefundPolicy(checkIn);

    expect(policy).toMatchObject({
      daysUntilCheckIn: 6,
      isAutoApprove: false,
      refundPercent: 100,
      hoursUntilCheckIn: 121,
      msUntilCheckIn: 5 * 24 * HOUR + HOUR,
    });
  });
});

describe("computeRefundAmount", () => {
  it("rounds 50% of 333.33 up to 166.67", () => {
    const amount = computeRefundAmount(new Prisma.Decimal("333.33"), 50);

    expect(amount.toFixed(2)).toBe("166.67");
    expect(toStripeCents(amount)).toBe(16667);
  });

  it("returns zero for 0%", () => {
    const amount = computeRefundAmount(new Prisma.Decimal("333.33"), 0);

    expect(amount.toFixed(2)).toBe("0.00");
    expect(toStripeCents(amount)).toBe(0);
  });

  it("returns the full total for 100%", () => {
    const amount = computeRefundAmount(new Prisma.Decimal("333.33"), 100);

    expect(amount.toFixed(2)).toBe("333.33");
    expect(toStripeCents(amount)).toBe(33333);
  });

  it("rounds a half cent up (0.005 -> 0.01)", () => {
    // 50% of 0.01 is 0.005: HALF_UP gives 0.01, banker's rounding would give 0.00.
    expect(computeRefundAmount(new Prisma.Decimal("0.01"), 50).toFixed(2)).toBe("0.01");
    // 50% of 10.01 is 5.005, which float math lands below the half and rounds down.
    expect(computeRefundAmount(new Prisma.Decimal("10.01"), 50).toFixed(2)).toBe("5.01");
  });
});

describe("toStripeCents", () => {
  it("converts without float drift", () => {
    // 1.15 * 100 is 114.99999999999999 in floats; Math.round hides it, truncation would not.
    expect(toStripeCents(new Prisma.Decimal("1.15"))).toBe(115);
    expect(toStripeCents(new Prisma.Decimal("0.29"))).toBe(29);
  });
});
