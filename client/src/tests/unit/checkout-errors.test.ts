import { describe, it, expect } from "vitest";
import { checkoutErrorMessage } from "@/lib/checkout-errors";
import { ApiError } from "@/lib/api/unwrap";

describe("checkoutErrorMessage", () => {
  it("maps date conflicts from booking creation and intent creation", () => {
    const a = checkoutErrorMessage(new ApiError("Property not available for selected dates"));
    const b = checkoutErrorMessage(new ApiError("These dates were just booked by another guest"));
    expect(a).toMatch(/no longer available/i);
    expect(b).toMatch(/no longer available/i);
  });

  it("maps by error code before message", () => {
    const err = new ApiError("Please verify your email to continue.", "EMAIL_NOT_VERIFIED");
    expect(checkoutErrorMessage(err)).toMatch(/verify your email/i);
  });

  it("maps provider failures", () => {
    expect(checkoutErrorMessage(new ApiError("Payment provider error"))).toMatch(
      /payment setup is unavailable/i,
    );
    expect(checkoutErrorMessage(new ApiError("Stripe is not configured"))).toMatch(
      /payment setup is unavailable/i,
    );
  });

  it("keeps already user-facing server messages", () => {
    const msg = "Maximum 4 guests allowed";
    expect(checkoutErrorMessage(new ApiError(msg))).toBe(msg);
  });

  it("falls back to a generic message for unknown or non-Error input", () => {
    expect(checkoutErrorMessage(new ApiError("Request failed (500)"))).toMatch(/couldn.t set up/i);
    expect(checkoutErrorMessage(new TypeError("Failed to fetch"))).toMatch(/connection/i);
    expect(checkoutErrorMessage("boom")).toMatch(/couldn.t set up/i);
  });

  it("never emits an em dash", () => {
    const samples = [
      "Property not available for selected dates",
      "Payment provider error",
      "Request failed (500)",
    ];
    for (const s of samples) expect(checkoutErrorMessage(new ApiError(s))).not.toContain("—");
  });
});
