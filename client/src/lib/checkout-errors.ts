import { ApiError } from "@/lib/api/unwrap";

const GENERIC = "We couldn't set up your payment. Please try again.";
const DATES_TAKEN = "These dates are no longer available. Pick different dates.";
const PROVIDER_DOWN = "Payment setup is unavailable right now. Please try again in a moment.";

// Exact server messages (booking.service, payment.intent.service) mapped to
// copy a guest can act on.
const BY_MESSAGE: Record<string, string> = {
  "Property not available for selected dates": DATES_TAKEN,
  "These dates were just booked by another guest": DATES_TAKEN,
  "Property not available": "This listing is no longer available.",
  "Check-in cannot be in the past": "Check-in is in the past. Pick new dates.",
  "Booking not found": "We couldn't find this booking.",
  "Not authorized to view this booking": "We couldn't find this booking.",
  "Not authorized": "We couldn't find this booking.",
  "Only pending bookings can be paid": "This booking can no longer be paid.",
  "Booking is already paid": "This booking is already paid.",
  "Payment provider error": PROVIDER_DOWN,
  "Failed to create payment intent": PROVIDER_DOWN,
  "Stripe is not configured": PROVIDER_DOWN,
};

// The server wrote these for guests already, or they carry a number.
const PASS_THROUGH = [
  /^Maximum stay is \d+ nights$/,
  /^Maximum \d+ guests allowed$/,
  /^Cannot book your own property$/,
  /^You already have an unpaid booking for these dates\./,
  /^Booking could not be completed due to high demand\./,
];

export function checkoutErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "EMAIL_NOT_VERIFIED") {
      return "Verify your email to continue, then try again.";
    }
    const mapped = BY_MESSAGE[err.message];
    if (mapped) return mapped;
    if (PASS_THROUGH.some((re) => re.test(err.message))) return err.message;
    return GENERIC;
  }
  // fetch rejects with a TypeError when the request never reached the server.
  if (err instanceof TypeError) {
    return "We couldn't reach the server. Check your connection and try again.";
  }
  return GENERIC;
}
