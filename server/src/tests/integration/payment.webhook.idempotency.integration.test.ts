import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

const testDoubles = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  emailAdd: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../shared/lib/stripe.js", () => ({
  stripe: {
    webhooks: { constructEvent: testDoubles.constructEvent },
  },
}));

vi.mock("../../shared/queues/email.queue.js", () => ({
  emailQueue: { add: testDoubles.emailAdd },
}));

import type { PaymentWebhookService as PaymentWebhookServiceType } from "../../modules/payments/payment.webhook.service.js";

let prisma: PrismaClient;
let PaymentWebhookService: typeof PaymentWebhookServiceType;

function makePaymentIntentEvent(eventId: string, bookingId: string) {
  return {
    id: eventId,
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: `pi_${eventId}`,
        object: "payment_intent",
        amount: 30000,
        amount_received: 30000,
        currency: "usd",
        status: "succeeded",
        metadata: { bookingId },
      },
    },
  };
}

async function seedPaidBooking(overrides: {
  bookingStatus: "PENDING" | "CONFIRMED" | "COMPLETED";
  payoutStatus?: "PENDING" | "READY" | "PAID_OUT";
  paymentStatus: "PENDING" | "SUCCESS" | "REFUND_PROCESSING" | "REFUNDED";
  paymentIntentId: string;
}) {
  const stamp = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
  const owner = await prisma.user.create({
    data: {
      email: `owner-${stamp}@test.dev`,
      passwordHash: "hash",
      firstName: "Owner",
      lastName: "Webhook",
      role: "USER",
    },
  });
  const guest = await prisma.user.create({
    data: {
      email: `guest-${stamp}@test.dev`,
      passwordHash: "hash",
      firstName: "Guest",
      lastName: "Webhook",
      role: "USER",
    },
  });
  const property = await prisma.property.create({
    data: {
      ownerId: owner.id,
      title: "Webhook Guard Property",
      description: "Test property for webhook status guards.",
      type: "APARTMENT",
      city: "Kyiv",
      country: "Ukraine",
      street: "Test St",
      houseNumber: "1",
      pricePerNight: 100,
      maxGuests: 2,
    },
  });
  const checkIn = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
  const checkOut = new Date(checkIn.getTime() + 3 * 24 * 60 * 60 * 1000);
  const booking = await prisma.booking.create({
    data: {
      propertyId: property.id,
      userId: guest.id,
      checkIn,
      checkOut,
      guests: 1,
      totalPrice: 300,
      status: overrides.bookingStatus,
      payoutStatus: overrides.payoutStatus ?? "PENDING",
    },
  });
  const payment = await prisma.payment.create({
    data: {
      bookingId: booking.id,
      amount: 300,
      currency: "USD",
      provider: "STRIPE",
      status: overrides.paymentStatus,
      transactionId: overrides.paymentIntentId,
    },
  });
  return { booking, payment };
}

describe("Stripe webhook idempotency integration", () => {
  beforeAll(async () => {
    const [{ prisma: prismaClient }, { PaymentWebhookService: svc }] = await Promise.all([
      import("../../shared/lib/prisma.js"),
      import("../../modules/payments/payment.webhook.service.js"),
    ]);
    prisma = prismaClient;
    PaymentWebhookService = svc;
  });

  beforeEach(async () => {
    testDoubles.constructEvent.mockReset();
    testDoubles.emailAdd.mockClear();

    await prisma.processedStripeEvent.deleteMany();
    await prisma.payment.deleteMany();
    await prisma.booking.deleteMany();
    await prisma.property.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.user.deleteMany();
  });

  afterEach(async () => {
    await prisma.processedStripeEvent.deleteMany();
    await prisma.payment.deleteMany();
    await prisma.booking.deleteMany();
    await prisma.property.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.user.deleteMany();
  });

  it("replaying same webhook event creates no duplicate Payment row or email job", async () => {
    // Seed: user (owner) + property + guest + booking.
    const owner = await prisma.user.create({
      data: {
        email: `owner-${Date.now()}@test.dev`,
        passwordHash: "hash",
        firstName: "Owner",
        lastName: "Webhook",
        role: "USER",
      },
    });

    const guest = await prisma.user.create({
      data: {
        email: `guest-${Date.now()}@test.dev`,
        passwordHash: "hash",
        firstName: "Guest",
        lastName: "Webhook",
        role: "USER",
      },
    });

    const property = await prisma.property.create({
      data: {
        ownerId: owner.id,
        title: "Webhook Test Property",
        description: "Test property for webhook idempotency.",
        type: "APARTMENT",
        city: "Kyiv",
        country: "Ukraine",
        street: "Test St",
        houseNumber: "1",
        pricePerNight: 100,
        maxGuests: 2,
      },
    });

    const checkIn = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    checkIn.setUTCHours(14, 0, 0, 0);
    const checkOut = new Date(checkIn);
    checkOut.setUTCDate(checkOut.getUTCDate() + 3);
    checkOut.setUTCHours(12, 0, 0, 0);

    const booking = await prisma.booking.create({
      data: {
        propertyId: property.id,
        userId: guest.id,
        checkIn,
        checkOut,
        guests: 1,
        totalPrice: 300,
        status: "PENDING",
      },
    });

    const eventId = `evt_idem_${Date.now()}`;
    const stripeEvent = makePaymentIntentEvent(eventId, booking.id);
    testDoubles.constructEvent.mockReturnValue(stripeEvent);

    // First delivery — handler runs, payment + processedStripeEvent rows created.
    const first = await PaymentWebhookService.handleStripeWebhook("raw-body", "sig");
    expect(first).toEqual({ success: true });

    const paymentCountAfterFirst = await prisma.payment.count({ where: { bookingId: booking.id } });
    expect(paymentCountAfterFirst).toBe(1);

    const dedupCountAfterFirst = await prisma.processedStripeEvent.count({
      where: { eventId },
    });
    expect(dedupCountAfterFirst).toBe(1);

    const emailCallsAfterFirst = testDoubles.emailAdd.mock.calls.length;
    expect(emailCallsAfterFirst).toBeGreaterThanOrEqual(1);

    // Second delivery (replay) — early-returns at dedup check, no side effects.
    const second = await PaymentWebhookService.handleStripeWebhook("raw-body", "sig");
    expect(second).toEqual({ success: true });

    const paymentCountAfterSecond = await prisma.payment.count({
      where: { bookingId: booking.id },
    });
    expect(paymentCountAfterSecond).toBe(1);

    const dedupCountAfterSecond = await prisma.processedStripeEvent.count({
      where: { eventId },
    });
    expect(dedupCountAfterSecond).toBe(1);

    // No new email jobs enqueued on replay.
    expect(testDoubles.emailAdd.mock.calls.length).toBe(emailCallsAfterFirst);
  });

  it("a redelivered success after a refund leaves the payment REFUNDED and the booking unconfirmed", async () => {
    const { booking, payment } = await seedPaidBooking({
      bookingStatus: "PENDING",
      paymentStatus: "REFUNDED",
      paymentIntentId: "pi_ooo_refunded",
    });
    const event = makePaymentIntentEvent("evt_ooo_success", booking.id);
    event.data.object.id = "pi_ooo_refunded";
    testDoubles.constructEvent.mockReturnValue(event);

    await PaymentWebhookService.handleStripeWebhook("raw-body", "sig");

    const after = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const bookingAfter = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
    expect(after.status).toBe("REFUNDED");
    expect(bookingAfter.status).toBe("PENDING");
    expect(testDoubles.emailAdd).not.toHaveBeenCalled();
  });

  it("a late payment_failed does not overwrite a SUCCESS payment", async () => {
    const { booking, payment } = await seedPaidBooking({
      bookingStatus: "CONFIRMED",
      paymentStatus: "SUCCESS",
      paymentIntentId: "pi_ooo_ok",
    });
    testDoubles.constructEvent.mockReturnValue({
      id: "evt_ooo_failed",
      type: "payment_intent.payment_failed",
      data: { object: { id: "pi_ooo_old_attempt", metadata: { bookingId: booking.id } } },
    });

    await PaymentWebhookService.handleStripeWebhook("raw-body", "sig");

    const after = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(after.status).toBe("SUCCESS");
    expect(after.transactionId).toBe("pi_ooo_ok");
  });

  it("charge.refunded keeps a COMPLETED booking and a PAID_OUT payout, and records the refund", async () => {
    const { booking, payment } = await seedPaidBooking({
      bookingStatus: "COMPLETED",
      payoutStatus: "PAID_OUT",
      paymentStatus: "SUCCESS",
      paymentIntentId: "pi_ooo_paid_out",
    });
    testDoubles.constructEvent.mockReturnValue({
      id: "evt_ooo_refund",
      type: "charge.refunded",
      data: {
        object: { id: "ch_ooo", payment_intent: "pi_ooo_paid_out", amount_refunded: 30000 },
      },
    });

    await PaymentWebhookService.handleStripeWebhook("raw-body", "sig");

    const after = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const bookingAfter = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
    expect(after.status).toBe("REFUNDED");
    expect(after.refundedAmount?.toString()).toBe("300");
    expect(bookingAfter.status).toBe("COMPLETED");
    expect(bookingAfter.payoutStatus).toBe("PAID_OUT");
  });

  it("a partial charge.refunded only raises refundedAmount", async () => {
    const { booking, payment } = await seedPaidBooking({
      bookingStatus: "CONFIRMED",
      paymentStatus: "SUCCESS",
      paymentIntentId: "pi_ooo_partial",
    });
    const send = async (eventId: string, cents: number) => {
      testDoubles.constructEvent.mockReturnValue({
        id: eventId,
        type: "charge.refunded",
        data: {
          object: { id: "ch_partial", payment_intent: "pi_ooo_partial", amount_refunded: cents },
        },
      });
      await PaymentWebhookService.handleStripeWebhook("raw-body", "sig");
    };

    await send("evt_partial_1", 10000);
    await send("evt_partial_2", 5000); // out-of-order older total must not shrink it

    const after = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const bookingAfter = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
    expect(after.status).toBe("SUCCESS");
    expect(after.refundedAmount?.toString()).toBe("100");
    expect(bookingAfter.status).toBe("CONFIRMED");
  });
});
