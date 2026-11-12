import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@prisma/client";

vi.mock("../../shared/lib/prisma.js", () => ({
  prisma: mockDeep<PrismaClient>(),
}));

vi.mock("../../shared/lib/stripe.js", () => ({
  stripe: {
    webhooks: {
      constructEvent: vi.fn(),
    },
    refunds: {
      create: vi.fn(),
    },
    paymentIntents: {
      capture: vi.fn(),
      cancel: vi.fn(),
      retrieve: vi.fn(),
    },
  },
}));

vi.mock("../../shared/lib/ops-alert.js", () => ({
  sendOpsAlert: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../shared/lib/cache.js", () => ({
  cacheInvalidateNamespace: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("timers/promises", () => ({
  setTimeout: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../shared/queues/email.queue.js", () => ({
  emailQueue: {
    add: vi.fn(),
  },
}));

vi.mock("../../config/env.js", () => ({
  env: {
    STRIPE_WEBHOOK_SECRET: "test-webhook-secret",
  },
}));

import { prisma } from "../../shared/lib/prisma.js";
import { stripe } from "../../shared/lib/stripe.js";
import { emailQueue } from "../../shared/queues/email.queue.js";
import { sendOpsAlert } from "../../shared/lib/ops-alert.js";
import { PaymentWebhookService } from "../../modules/payments/payment.webhook.service.js";

const mockSendOpsAlert = sendOpsAlert as ReturnType<typeof vi.fn>;

const mockPrisma = prisma as unknown as DeepMockProxy<PrismaClient>;
const mockStripe = stripe as unknown as {
  webhooks: { constructEvent: ReturnType<typeof vi.fn> };
  refunds: { create: ReturnType<typeof vi.fn> };
  paymentIntents: {
    capture: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    retrieve: ReturnType<typeof vi.fn>;
  };
};
const mockEmailQueue = emailQueue as unknown as {
  add: ReturnType<typeof vi.fn>;
};

function makeStripeEvent(id: string, type: string, dataObject: object) {
  return { id, type, data: { object: dataObject } };
}

describe("PaymentWebhookService.handleStripeWebhook", () => {
  beforeEach(() => {
    mockReset(mockPrisma);
    vi.clearAllMocks();
  });

  it("returns success immediately when event was already processed", async () => {
    const event = makeStripeEvent("evt_dup", "payment_intent.succeeded", {});
    mockStripe.webhooks.constructEvent.mockReturnValue(event);
    (mockPrisma.processedStripeEvent.findUnique as any).mockResolvedValue({
      id: "seen",
      eventId: "evt_dup",
      eventType: "payment_intent.succeeded",
      createdAt: new Date(),
    });

    const result = await PaymentWebhookService.handleStripeWebhook("raw", "sig");

    expect(result).toEqual({ success: true });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockEmailQueue.add).not.toHaveBeenCalled();
  });

  it("treats concurrent P2002 on processedStripeEvent.create as success (real DB work done)", async () => {
    // payment_intent.succeeded with bookingId → handler does real DB work,
    // then processedStripeEvent.create throws P2002 (concurrent delivery) → must not rethrow.
    const event = makeStripeEvent("evt_race", "payment_intent.succeeded", {
      id: "pi_race",
      metadata: { bookingId: "booking-race" },
      amount_received: 10000,
      currency: "usd",
    });
    mockStripe.webhooks.constructEvent.mockReturnValue(event);
    (mockPrisma.processedStripeEvent.findUnique as any).mockResolvedValue(null);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    (mockPrisma.payment.findUnique as any).mockResolvedValue({
      id: "payment-race",
      status: "PENDING",
      metadata: null,
    });
    (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
    (mockPrisma.booking.findUnique as any).mockResolvedValue(null);
    (mockPrisma.processedStripeEvent.create as any).mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "5.0.0",
      }),
    );

    const result = await PaymentWebhookService.handleStripeWebhook("raw", "sig");

    expect(result).toEqual({ success: true });
    expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "CONFIRMED" } }),
    );
  });

  it("enqueues guest and host emails with correct jobIds for payment_intent.succeeded", async () => {
    const eventId = "evt_pay_ok";
    const event = makeStripeEvent(eventId, "payment_intent.succeeded", {
      id: "pi_test_ok",
      metadata: { bookingId: "booking-1" },
      amount_received: 30000,
      currency: "usd",
    });
    mockStripe.webhooks.constructEvent.mockReturnValue(event);
    (mockPrisma.processedStripeEvent.findUnique as any).mockResolvedValue(null);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    (mockPrisma.payment.findUnique as any).mockResolvedValue({
      id: "payment-1",
      status: "PENDING",
      metadata: null,
    });
    (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
    (mockPrisma.booking.findUnique as any).mockResolvedValue({
      id: "booking-1",
      checkIn: new Date(),
      checkOut: new Date(),
      user: { email: "guest@test.com", firstName: "Guest", lastName: "User" },
      property: {
        title: "Beach House",
        owner: { email: "host@test.com", firstName: "Host" },
      },
    });
    (mockPrisma.processedStripeEvent.create as any).mockResolvedValue({});

    await PaymentWebhookService.handleStripeWebhook("raw", "sig");

    expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SUCCESS" }),
      }),
    );
    expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", status: { in: ["PENDING", "CONFIRMED"] } },
        data: { status: "CONFIRMED" },
      }),
    );
    expect(mockEmailQueue.add).toHaveBeenCalledWith("payment-success-guest", expect.any(Object), {
      jobId: `payment-success-guest-${eventId}`,
    });
    expect(mockEmailQueue.add).toHaveBeenCalledWith("payment-success-host", expect.any(Object), {
      jobId: `payment-success-host-${eventId}`,
    });
  });

  describe("amount_capturable_updated (confirm race)", () => {
    const AUTH_BOOKING = {
      id: "booking-race",
      propertyId: "property-1",
      checkIn: new Date("2026-08-10"),
      checkOut: new Date("2026-08-13"),
      totalPrice: new Prisma.Decimal("300.00"),
      user: { email: "guest@test.com", firstName: "Guest" },
      property: { title: "Beach House" },
    };

    function authEvent(eventId = "evt_auth", amount = 30000) {
      const event = makeStripeEvent(eventId, "payment_intent.amount_capturable_updated", {
        id: "pi_auth",
        amount,
        metadata: { bookingId: "booking-race" },
      });
      mockStripe.webhooks.constructEvent.mockReturnValue(event);
      (mockPrisma.processedStripeEvent.findUnique as any).mockResolvedValue(null);
      (mockPrisma.processedStripeEvent.create as any).mockResolvedValue({});
      mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    }

    it("captures and confirms when no confirmed booking overlaps", async () => {
      authEvent();
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      (mockPrisma.booking.count as any).mockResolvedValue(0);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      mockStripe.paymentIntents.capture.mockResolvedValue({ id: "pi_auth" });

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockStripe.paymentIntents.capture).toHaveBeenCalledWith(
        "pi_auth",
        {},
        { idempotencyKey: "capture_pi_auth" },
      );
      expect(mockStripe.paymentIntents.cancel).not.toHaveBeenCalled();
      expect(mockEmailQueue.add).not.toHaveBeenCalled();
    });

    // adapter-pg throws this raw (no P2034 wrapper) when 40001 aborts a read inside the tx.
    function rawWriteConflict() {
      return Object.assign(new Error("TransactionWriteConflict"), {
        name: "DriverAdapterError",
        cause: { kind: "TransactionWriteConflict" },
      });
    }

    it("retries the race tx on a raw adapter write conflict", async () => {
      authEvent("evt_raw_conflict");
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      (mockPrisma.booking.count as any).mockResolvedValue(0);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      mockStripe.paymentIntents.capture.mockResolvedValue({ id: "pi_auth" });
      (mockPrisma.$transaction as any)
        .mockRejectedValueOnce(rawWriteConflict())
        .mockImplementation(async (cb: any) => cb(mockPrisma));

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
      expect(mockStripe.paymentIntents.capture).toHaveBeenCalledTimes(1);
    });

    it("rethrows a raw conflict once retries run out so Stripe redelivers", async () => {
      authEvent("evt_raw_exhausted");
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      (mockPrisma.$transaction as any).mockRejectedValue(rawWriteConflict());

      await expect(PaymentWebhookService.handleStripeWebhook("raw", "sig")).rejects.toMatchObject({
        name: "DriverAdapterError",
      });

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(5);
      expect(mockStripe.paymentIntents.capture).not.toHaveBeenCalled();
      expect(mockStripe.paymentIntents.cancel).not.toHaveBeenCalled();
      expect(mockPrisma.processedStripeEvent.create).not.toHaveBeenCalled();
    });

    it("keeps the booking when the capture call loses to a duplicate event", async () => {
      // Stripe delivers amount_capturable_updated more than once for the same
      // authorization (seen twice, a second apart, with Cash App Pay). One
      // handler captures, the other's capture call errors — and rolling back
      // there cancelled a paid booking and refunded the guest.
      authEvent("evt_dup");
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      (mockPrisma.booking.count as any).mockResolvedValue(0);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      mockStripe.paymentIntents.capture.mockRejectedValue(
        new Error("PaymentIntent has already been captured"),
      );
      mockStripe.paymentIntents.retrieve.mockResolvedValue({
        id: "pi_auth",
        status: "succeeded",
        amount_received: 30000,
      });

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockStripe.paymentIntents.cancel).not.toHaveBeenCalled();
      expect(mockPrisma.booking.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: "CANCELLED" }),
        }),
      );
      expect(mockSendOpsAlert).not.toHaveBeenCalled();
    });

    it("retries the capture once when the authorization is still open", async () => {
      authEvent("evt_retry");
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      (mockPrisma.booking.count as any).mockResolvedValue(0);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      // First call loses to a concurrent duplicate, second one goes through.
      mockStripe.paymentIntents.capture
        .mockRejectedValueOnce(new Error("idempotent request in progress"))
        .mockResolvedValueOnce({ id: "pi_auth" });
      mockStripe.paymentIntents.retrieve.mockResolvedValue({
        id: "pi_auth",
        status: "requires_capture",
        amount_received: 0,
      });

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockStripe.paymentIntents.capture).toHaveBeenCalledTimes(2);
      expect(mockStripe.paymentIntents.cancel).not.toHaveBeenCalled();
      expect(mockSendOpsAlert).not.toHaveBeenCalled();
    });

    it("still releases the booking when the money really was not captured", async () => {
      authEvent("evt_capture_failed");
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      (mockPrisma.booking.count as any).mockResolvedValue(0);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
      mockStripe.paymentIntents.capture.mockRejectedValue(new Error("card declined"));
      mockStripe.paymentIntents.retrieve.mockResolvedValue({
        id: "pi_auth",
        status: "requires_capture",
        amount_received: 0,
      });
      mockStripe.paymentIntents.cancel.mockResolvedValue({ id: "pi_auth" });

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith({
        where: { id: "booking-race", status: "CONFIRMED" },
        data: { status: "CANCELLED", cancelledBy: "SYSTEM", payoutStatus: "CANCELLED" },
      });
      expect(mockStripe.paymentIntents.cancel).toHaveBeenCalled();
      expect(mockSendOpsAlert).toHaveBeenCalled();
    });

    it("voids the authorization and releases the booking when the race is lost", async () => {
      authEvent("evt_lost");
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      // An overlapping CONFIRMED booking already exists.
      (mockPrisma.booking.count as any).mockResolvedValue(1);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
      mockStripe.paymentIntents.cancel.mockResolvedValue({ id: "pi_auth" });

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockStripe.paymentIntents.capture).not.toHaveBeenCalled();
      expect(mockStripe.paymentIntents.cancel).toHaveBeenCalledWith(
        "pi_auth",
        {},
        { idempotencyKey: "void_pi_auth" },
      );
      expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith({
        where: { id: "booking-race", status: "PENDING" },
        data: { status: "CANCELLED", cancelledBy: "SYSTEM", payoutStatus: "CANCELLED" },
      });
      expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith({
        where: { bookingId: "booking-race", status: "PENDING" },
        data: { status: "FAILED" },
      });
      expect(mockEmailQueue.add).toHaveBeenCalledWith(
        "booking-dates-taken-guest",
        expect.objectContaining({ bookingId: "booking-race", guestEmail: "guest@test.com" }),
        { jobId: "dates-taken-evt_lost" },
      );
    });

    it("voids without emailing when the booking was already released", async () => {
      authEvent("evt_gone");
      (mockPrisma.booking.findUnique as any)
        .mockResolvedValueOnce(AUTH_BOOKING)
        // In-tx status recheck: cancelled by guest/expiry meanwhile.
        .mockResolvedValueOnce({ status: "CANCELLED" });
      (mockPrisma.booking.count as any).mockResolvedValue(0);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 0 });
      (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
      mockStripe.paymentIntents.cancel.mockResolvedValue({ id: "pi_auth" });

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockStripe.paymentIntents.capture).not.toHaveBeenCalled();
      expect(mockStripe.paymentIntents.cancel).toHaveBeenCalled();
      expect(mockEmailQueue.add).not.toHaveBeenCalled();
    });

    it("voids a stale-amount authorization and keeps the booking payable", async () => {
      // Booking repriced after the intent was created: authorized 100.00,
      // booking now costs 300.00.
      authEvent("evt_stale", 10000);
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
      mockStripe.paymentIntents.cancel.mockResolvedValue({ id: "pi_auth" });

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockStripe.paymentIntents.capture).not.toHaveBeenCalled();
      expect(mockStripe.paymentIntents.cancel).toHaveBeenCalled();
      expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith({
        where: { bookingId: "booking-race", status: "PENDING" },
        data: { status: "FAILED" },
      });
      // Booking is NOT released: guest can retry at the correct price.
      expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
      expect(mockEmailQueue.add).not.toHaveBeenCalled();
    });

    it("rolls back the confirm and releases the booking when capture fails", async () => {
      authEvent("evt_capfail");
      (mockPrisma.booking.findUnique as any).mockResolvedValue(AUTH_BOOKING);
      (mockPrisma.booking.count as any).mockResolvedValue(0);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
      mockStripe.paymentIntents.capture.mockRejectedValue(new Error("card_declined"));
      mockStripe.paymentIntents.cancel.mockResolvedValue({ id: "pi_auth" });

      await PaymentWebhookService.handleStripeWebhook("raw", "sig");

      expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith({
        where: { id: "booking-race", status: "CONFIRMED" },
        data: { status: "CANCELLED", cancelledBy: "SYSTEM", payoutStatus: "CANCELLED" },
      });
      expect(mockStripe.paymentIntents.cancel).toHaveBeenCalled();
      expect(mockSendOpsAlert).toHaveBeenCalled();
    });
  });

  it("refunds a late payment instead of confirming a cancelled booking", async () => {
    const event = makeStripeEvent("evt_late_pay", "payment_intent.succeeded", {
      id: "pi_late",
      metadata: { bookingId: "booking-expired" },
      amount_received: 4800,
      currency: "usd",
    });
    mockStripe.webhooks.constructEvent.mockReturnValue(event);
    (mockPrisma.processedStripeEvent.findUnique as any).mockResolvedValue(null);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    (mockPrisma.payment.findUnique as any).mockResolvedValue({
      id: "payment-expired",
      status: "PENDING",
      metadata: null,
    });
    // Booking was cancelled (e.g. unpaid-expiry sweep) before the event landed.
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 0 });
    (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
    mockStripe.refunds.create.mockResolvedValue({ id: "re_late_1" });
    (mockPrisma.processedStripeEvent.create as any).mockResolvedValue({});

    const result = await PaymentWebhookService.handleStripeWebhook("raw", "sig");

    expect(result).toEqual({ success: true });
    expect(mockStripe.refunds.create).toHaveBeenCalledWith(
      { payment_intent: "pi_late" },
      { idempotencyKey: "late_payment_refund_pi_late" },
    );
    expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith({
      where: { id: "payment-expired", status: "SUCCESS" },
      data: { status: "REFUND_PROCESSING" },
    });
    // No confirmation emails for a booking that was never confirmed.
    expect(mockEmailQueue.add).not.toHaveBeenCalled();
    // Event is still recorded as processed.
    expect(mockPrisma.processedStripeEvent.create).toHaveBeenCalled();
  });

  it("enqueues host email with correct jobId for charge.refunded", async () => {
    const eventId = "evt_charge_refund";
    const event = makeStripeEvent(eventId, "charge.refunded", {
      id: "ch_test_123",
      payment_intent: "pi_test_refund",
      amount_refunded: 30000,
    });
    mockStripe.webhooks.constructEvent.mockReturnValue(event);
    (mockPrisma.processedStripeEvent.findUnique as any).mockResolvedValue(null);
    (mockPrisma.payment.findFirst as any).mockResolvedValue({
      id: "payment-2",
      bookingId: "booking-2",
      status: "SUCCESS",
      amount: new Prisma.Decimal("300.00"),
      currency: "USD",
      metadata: null,
      booking: {
        checkIn: new Date(),
        checkOut: new Date(),
        user: { firstName: "Guest", lastName: "User" },
        property: {
          title: "Mountain Cabin",
          owner: { email: "host@test.com", firstName: "Host" },
        },
      },
    });
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    (mockPrisma.payment.update as any).mockResolvedValue({});
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
    (mockPrisma.processedStripeEvent.create as any).mockResolvedValue({});

    await PaymentWebhookService.handleStripeWebhook("raw", "sig");

    expect(mockPrisma.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "REFUNDED" }),
      }),
    );
    expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith({
      where: { id: "booking-2", status: { not: "COMPLETED" } },
      data: { status: "CANCELLED" },
    });
    expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith({
      where: { id: "booking-2", payoutStatus: { notIn: ["PAID_OUT", "PROCESSING"] } },
      data: { payoutStatus: "CANCELLED" },
    });
    expect(mockSendOpsAlert).not.toHaveBeenCalled();
    expect(mockEmailQueue.add).toHaveBeenCalledTimes(1);
    expect(mockEmailQueue.add).toHaveBeenCalledWith("refund-processed-host", expect.any(Object), {
      jobId: `refund-processed-host-${eventId}`,
    });
  });

  // Stripe does not order or dedupe across event types: a late or redelivered
  // event must never walk a payment backwards.
  describe("out-of-order delivery", () => {
    function armEvent(type: string, dataObject: object, eventId = "evt_ooo") {
      mockStripe.webhooks.constructEvent.mockReturnValue(
        makeStripeEvent(eventId, type, dataObject),
      );
      (mockPrisma.processedStripeEvent.findUnique as any).mockResolvedValue(null);
      (mockPrisma.processedStripeEvent.create as any).mockResolvedValue({});
      mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    }

    /**
     * Minimal in-memory booking row: honours the `not` preconditions the
     * handler is expected to send, and applies an unguarded `update` as-is,
     * so a missing guard shows up as a mutated row.
     */
    function fakeBookingRow(row: { status: string; payoutStatus: string }) {
      const matches = (where: any) =>
        (where.status?.not === undefined || row.status !== where.status.not) &&
        (where.payoutStatus?.not === undefined || row.payoutStatus !== where.payoutStatus.not) &&
        (where.payoutStatus?.notIn === undefined ||
          !where.payoutStatus.notIn.includes(row.payoutStatus));
      (mockPrisma.booking.updateMany as any).mockImplementation(async ({ where, data }: any) => {
        if (!matches(where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      });
      (mockPrisma.booking.update as any).mockImplementation(async ({ data }: any) => {
        Object.assign(row, data);
        return row;
      });
      return row;
    }

    describe("payment_intent.payment_failed", () => {
      const failedIntent = { id: "pi_late_fail", metadata: { bookingId: "booking-ooo" } };

      it.each(["SUCCESS", "REFUND_PROCESSING", "REFUNDED"])(
        "leaves a %s payment alone",
        async (status) => {
          armEvent("payment_intent.payment_failed", failedIntent);
          (mockPrisma.payment.findUnique as any).mockResolvedValue({
            id: "payment-ooo",
            status,
            metadata: null,
          });

          await PaymentWebhookService.handleStripeWebhook("raw", "sig");

          expect(mockPrisma.payment.update).not.toHaveBeenCalled();
          expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
        },
      );

      it.each(["PENDING", "FAILED"])(
        "still records the failure on a %s payment",
        async (status) => {
          armEvent("payment_intent.payment_failed", failedIntent);
          (mockPrisma.payment.findUnique as any).mockResolvedValue({
            id: "payment-ooo",
            status,
            metadata: null,
          });
          (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });

          await PaymentWebhookService.handleStripeWebhook("raw", "sig");

          // The precondition rides on the write itself, so a concurrent
          // success between the read and the write cannot be overwritten.
          expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith({
            where: { id: "payment-ooo", status: { in: ["PENDING", "FAILED"] } },
            data: expect.objectContaining({ status: "FAILED", transactionId: "pi_late_fail" }),
          });
        },
      );
    });

    describe("payment_intent.succeeded", () => {
      const succeededIntent = {
        id: "pi_redelivered",
        metadata: { bookingId: "booking-ooo" },
        amount_received: 30000,
        currency: "usd",
      };

      it.each(["REFUND_PROCESSING", "REFUNDED"])(
        "does not revive a %s payment or confirm its booking",
        async (status) => {
          armEvent("payment_intent.succeeded", succeededIntent);
          (mockPrisma.payment.findUnique as any).mockResolvedValue({
            id: "payment-ooo",
            status,
            metadata: null,
          });

          await PaymentWebhookService.handleStripeWebhook("raw", "sig");

          expect(mockPrisma.payment.update).not.toHaveBeenCalled();
          expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
          expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
          expect(mockStripe.refunds.create).not.toHaveBeenCalled();
          expect(mockEmailQueue.add).not.toHaveBeenCalled();
        },
      );

      it("stays idempotent for an already SUCCESS payment: no status write, booking still confirmed", async () => {
        armEvent("payment_intent.succeeded", succeededIntent, "evt_redelivered");
        (mockPrisma.payment.findUnique as any).mockResolvedValue({
          id: "payment-ooo",
          status: "SUCCESS",
          metadata: null,
        });
        (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
        (mockPrisma.booking.findUnique as any).mockResolvedValue({
          id: "booking-ooo",
          checkIn: new Date(),
          checkOut: new Date(),
          user: { email: "guest@test.com", firstName: "Guest", lastName: "User" },
          property: { title: "Beach House", owner: { email: "host@test.com", firstName: "Host" } },
        });

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(mockPrisma.payment.update).not.toHaveBeenCalled();
        expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
        expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith({
          where: { id: "booking-ooo", status: { in: ["PENDING", "CONFIRMED"] } },
          data: { status: "CONFIRMED" },
        });
        expect(mockEmailQueue.add).toHaveBeenCalledWith(
          "payment-success-guest",
          expect.any(Object),
          { jobId: "payment-success-guest-evt_redelivered" },
        );
      });

      it.each(["PENDING", "FAILED"])("moves a %s payment to SUCCESS", async (status) => {
        armEvent("payment_intent.succeeded", succeededIntent);
        (mockPrisma.payment.findUnique as any).mockResolvedValue({
          id: "payment-ooo",
          status,
          metadata: null,
        });
        (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
        (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
        (mockPrisma.booking.findUnique as any).mockResolvedValue(null);

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith({
          where: { id: "payment-ooo", status: { in: ["PENDING", "FAILED"] } },
          data: expect.objectContaining({ status: "SUCCESS", transactionId: "pi_redelivered" }),
        });
        expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: { status: "CONFIRMED" } }),
        );
      });
    });

    describe("payment_intent.amount_capturable_updated", () => {
      const BOOKING = {
        id: "booking-ooo",
        propertyId: "property-1",
        checkIn: new Date("2026-08-10"),
        checkOut: new Date("2026-08-13"),
        totalPrice: new Prisma.Decimal("300.00"),
        user: { email: "guest@test.com", firstName: "Guest" },
        property: { title: "Beach House" },
      };
      const authorizedIntent = {
        id: "pi_first_try",
        amount: 30000,
        metadata: { bookingId: "booking-ooo" },
      };

      it("voids an authorization that is not the booking's current intent", async () => {
        // The guest retried: the payment row now points at a newer intent, so
        // this older authorization must not be captured as well.
        armEvent("payment_intent.amount_capturable_updated", authorizedIntent);
        (mockPrisma.booking.findUnique as any).mockResolvedValue(BOOKING);
        (mockPrisma.payment.findUnique as any).mockResolvedValue({
          transactionId: "pi_second_try",
        });
        (mockPrisma.booking.count as any).mockResolvedValue(0);
        (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
        mockStripe.paymentIntents.cancel.mockResolvedValue({ id: "pi_first_try" });

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(mockStripe.paymentIntents.cancel).toHaveBeenCalledWith(
          "pi_first_try",
          {},
          { idempotencyKey: "void_pi_first_try" },
        );
        expect(mockStripe.paymentIntents.capture).not.toHaveBeenCalled();
        expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
        expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
      });

      it("captures when the payment row points at this intent", async () => {
        armEvent("payment_intent.amount_capturable_updated", authorizedIntent);
        (mockPrisma.booking.findUnique as any).mockResolvedValue(BOOKING);
        (mockPrisma.payment.findUnique as any).mockResolvedValue({
          transactionId: "pi_first_try",
        });
        (mockPrisma.booking.count as any).mockResolvedValue(0);
        (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
        mockStripe.paymentIntents.capture.mockResolvedValue({ id: "pi_first_try" });

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(mockStripe.paymentIntents.capture).toHaveBeenCalledTimes(1);
        expect(mockStripe.paymentIntents.cancel).not.toHaveBeenCalled();
      });
    });

    describe("charge.refunded", () => {
      function paymentRow(overrides: Record<string, unknown> = {}) {
        return {
          id: "payment-ref",
          bookingId: "booking-ref",
          status: "SUCCESS",
          amount: new Prisma.Decimal("300.00"),
          refundedAmount: null,
          currency: "USD",
          metadata: null,
          booking: {
            checkIn: new Date(),
            checkOut: new Date(),
            user: { firstName: "Guest", lastName: "User" },
            property: {
              title: "Mountain Cabin",
              owner: { email: "host@test.com", firstName: "Host" },
            },
          },
          ...overrides,
        };
      }
      const refundCharge = (amountRefunded: number) => ({
        id: "ch_ref",
        payment_intent: "pi_ref",
        amount_refunded: amountRefunded,
      });

      it("stores the refunded amount on a full refund", async () => {
        armEvent("charge.refunded", refundCharge(30000));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(paymentRow());
        (mockPrisma.payment.update as any).mockResolvedValue({});
        fakeBookingRow({ status: "CONFIRMED", payoutStatus: "PENDING" });

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        const call = (mockPrisma.payment.update as any).mock.calls[0][0];
        expect(call.data.status).toBe("REFUNDED");
        expect(call.data.refundedAmount.toString()).toBe("300");
      });

      it("stores a 1665-cent refund as exactly 16.65", async () => {
        armEvent("charge.refunded", refundCharge(1665));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(paymentRow());
        (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
        (mockPrisma.payment.update as any).mockResolvedValue({});

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        const writes = [
          ...(mockPrisma.payment.update as any).mock.calls,
          ...(mockPrisma.payment.updateMany as any).mock.calls,
        ].map(([args]) => args);
        expect(writes[0].data.refundedAmount.toString()).toBe("16.65");
      });

      it("raises refundedAmount on a larger partial refund without touching status", async () => {
        armEvent("charge.refunded", refundCharge(10000));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(
          paymentRow({ refundedAmount: new Prisma.Decimal("50.00") }),
        );
        (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
        (mockPrisma.payment.update as any).mockResolvedValue({});

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        const writes = [
          ...(mockPrisma.payment.update as any).mock.calls,
          ...(mockPrisma.payment.updateMany as any).mock.calls,
        ].map(([args]) => args);
        expect(writes).toHaveLength(1);
        expect(Object.keys(writes[0].data)).toEqual(["refundedAmount"]);
        expect(writes[0].data.refundedAmount.toString()).toBe("100");
        expect(mockPrisma.booking.update).not.toHaveBeenCalled();
        expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
        expect(mockEmailQueue.add).not.toHaveBeenCalled();
      });

      it.each([
        ["a smaller", 4000],
        ["an equal", 5000],
      ])("ignores %s partial refund than the stored one", async (_label, cents) => {
        armEvent("charge.refunded", refundCharge(cents));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(
          paymentRow({ refundedAmount: new Prisma.Decimal("50.00") }),
        );

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(mockPrisma.payment.update).not.toHaveBeenCalled();
        expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
      });

      it("records a first partial refund when nothing is stored yet", async () => {
        armEvent("charge.refunded", refundCharge(2500));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(paymentRow());
        (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
        (mockPrisma.payment.update as any).mockResolvedValue({});

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        const writes = [
          ...(mockPrisma.payment.update as any).mock.calls,
          ...(mockPrisma.payment.updateMany as any).mock.calls,
        ].map(([args]) => args);
        expect(writes).toHaveLength(1);
        expect(writes[0].data.refundedAmount.toString()).toBe("25");
      });

      it("does not cancel a COMPLETED booking, but still cancels its open payout, and alerts", async () => {
        armEvent("charge.refunded", refundCharge(30000));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(paymentRow());
        (mockPrisma.payment.update as any).mockResolvedValue({});
        const row = fakeBookingRow({ status: "COMPLETED", payoutStatus: "READY" });

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(row.status).toBe("COMPLETED");
        expect(row.payoutStatus).toBe("CANCELLED");
        expect(mockSendOpsAlert).toHaveBeenCalledTimes(1);
      });

      it("does not touch a PAID_OUT payout and alerts", async () => {
        armEvent("charge.refunded", refundCharge(30000));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(paymentRow());
        (mockPrisma.payment.update as any).mockResolvedValue({});
        const row = fakeBookingRow({ status: "COMPLETED", payoutStatus: "PAID_OUT" });

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(row.status).toBe("COMPLETED");
        expect(row.payoutStatus).toBe("PAID_OUT");
        expect(mockSendOpsAlert).toHaveBeenCalledTimes(1);
        expect(mockSendOpsAlert).toHaveBeenCalledWith(
          expect.objectContaining({
            context: expect.objectContaining({ bookingId: "booking-ref" }),
          }),
        );
      });

      it("does not cancel a payout that is being sent to the host, and alerts", async () => {
        armEvent("charge.refunded", refundCharge(30000));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(paymentRow());
        (mockPrisma.payment.update as any).mockResolvedValue({});
        const row = fakeBookingRow({ status: "COMPLETED", payoutStatus: "PROCESSING" });

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(row.payoutStatus).toBe("PROCESSING");
        expect(mockSendOpsAlert).toHaveBeenCalledTimes(1);
        expect(mockSendOpsAlert).toHaveBeenCalledWith(
          expect.objectContaining({
            context: expect.objectContaining({ bookingId: "booking-ref", payoutKept: true }),
          }),
        );
      });

      it("cancels a CONFIRMED booking and its payout without alerting", async () => {
        armEvent("charge.refunded", refundCharge(30000));
        (mockPrisma.payment.findFirst as any).mockResolvedValue(paymentRow());
        (mockPrisma.payment.update as any).mockResolvedValue({});
        const row = fakeBookingRow({ status: "CONFIRMED", payoutStatus: "READY" });

        await PaymentWebhookService.handleStripeWebhook("raw", "sig");

        expect(row.status).toBe("CANCELLED");
        expect(row.payoutStatus).toBe("CANCELLED");
        expect(mockSendOpsAlert).not.toHaveBeenCalled();
      });
    });
  });
});
