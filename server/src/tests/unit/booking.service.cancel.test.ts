import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@prisma/client";

vi.mock("../../shared/lib/prisma.js", () => ({
  prisma: mockDeep<PrismaClient>(),
}));

vi.mock("../../shared/lib/stripe.js", () => ({
  stripe: {
    refunds: {
      create: vi.fn(),
    },
  },
}));

vi.mock("../../shared/queues/email.queue.js", () => ({
  emailQueue: {
    add: vi.fn(),
  },
}));

vi.mock("../../shared/lib/ops-alert.js", () => ({
  sendOpsAlert: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../shared/lib/cache.js", () => ({
  cacheInvalidateNamespace: vi.fn().mockResolvedValue(undefined),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  cacheDel: vi.fn(),
}));

vi.mock("timers/promises", () => ({
  setTimeout: vi.fn().mockResolvedValue(undefined),
}));

import { prisma } from "../../shared/lib/prisma.js";
import { stripe } from "../../shared/lib/stripe.js";
import { emailQueue } from "../../shared/queues/email.queue.js";
import { sendOpsAlert } from "../../shared/lib/ops-alert.js";
import { BookingService } from "../../modules/bookings/booking.service.js";

const mockPrisma = prisma as unknown as DeepMockProxy<PrismaClient>;
const mockStripe = stripe as unknown as {
  refunds: { create: ReturnType<typeof vi.fn> };
};
const mockEmailQueue = emailQueue as unknown as {
  add: ReturnType<typeof vi.fn>;
};
const mockSendOpsAlert = sendOpsAlert as ReturnType<typeof vi.fn>;

describe("BookingService.cancel", () => {
  beforeEach(() => {
    mockReset(mockPrisma);
    vi.clearAllMocks();
  });

  it("issues Stripe refund for paid booking and marks payment REFUNDED", async () => {
    const now = Date.now();

    const booking = {
      id: "booking-1",
      userId: "guest-1",
      propertyId: "property-1",
      checkIn: new Date(now + 10 * 24 * 60 * 60 * 1000),
      checkOut: new Date(now + 13 * 24 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("300.00"),
      status: "CONFIRMED",
      payoutStatus: "PENDING",
      property: {
        id: "property-1",
        ownerId: "host-1",
        title: "Test Property",
      },
      user: { email: "guest@test.com" },
      payment: {
        id: "payment-1",
        bookingId: "booking-1",
        amount: new Prisma.Decimal("300.00"),
        currency: "USD",
        status: "SUCCESS",
        transactionId: "pi_test_123",
        metadata: null,
      },
    } as any;

    const cancelledBooking = {
      ...booking,
      status: "CANCELLED",
      payoutStatus: "CANCELLED",
    } as any;

    mockPrisma.booking.findUnique.mockResolvedValue(booking);
    (mockPrisma.payment.updateMany as any)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    mockStripe.refunds.create.mockResolvedValue({ id: "re_cancel_1" } as any);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    mockPrisma.booking.update.mockResolvedValue(cancelledBooking);
    (mockPrisma.user.findFirst as any)
      .mockResolvedValueOnce({
        email: "guest@test.com",
        firstName: "Guest",
        lastName: "User",
      })
      .mockResolvedValueOnce({
        email: "host@test.com",
        firstName: "Host",
      });
    mockEmailQueue.add.mockResolvedValue(undefined as never);

    const result = await BookingService.cancel("booking-1", "guest-1", "USER");

    expect(result.booking.status).toBe("CANCELLED");
    expect(result.cancellation).toBeDefined();
    expect(result.cancellation!.refundPercent).toBe(100);
    expect(mockStripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_intent: "pi_test_123",
      }),
      expect.objectContaining({
        idempotencyKey: "booking_cancel_refund_payment-1",
      }),
    );
    expect(mockPrisma.payment.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({ status: "REFUND_PROCESSING" }),
      }),
    );
    expect(mockPrisma.payment.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({ status: "REFUNDED" }),
      }),
    );
    expect(mockPrisma.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: "CANCELLED", cancelledBy: "GUEST", payoutStatus: "CANCELLED" },
      }),
    );
    // Fire-and-forget email chain needs a few microtask ticks to settle.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockEmailQueue.add).toHaveBeenCalledWith(
      "booking-cancelled-guest",
      expect.objectContaining({ guestEmail: "guest@test.com", guestFirstName: "Guest" }),
    );
    expect(mockEmailQueue.add).toHaveBeenCalledWith(
      "booking-cancelled-host",
      expect.objectContaining({ hostEmail: "host@test.com", hostFirstName: "Host" }),
    );
  });

  it.each(["PAID_OUT", "PROCESSING"] as const)(
    "refuses a refunding cancel when the host payout is %s",
    async (payoutStatus) => {
      const now = Date.now();
      mockPrisma.booking.findUnique.mockResolvedValue({
        id: "booking-1",
        userId: "guest-1",
        propertyId: "property-1",
        checkIn: new Date(now + 10 * 24 * 60 * 60 * 1000),
        checkOut: new Date(now + 13 * 24 * 60 * 60 * 1000),
        totalPrice: new Prisma.Decimal("300.00"),
        status: "CONFIRMED",
        payoutStatus,
        property: { id: "property-1", ownerId: "host-1", title: "Test Property" },
        user: { email: "guest@test.com" },
        payment: {
          id: "payment-1",
          bookingId: "booking-1",
          amount: new Prisma.Decimal("300.00"),
          currency: "USD",
          status: "SUCCESS",
          transactionId: "pi_test_123",
          metadata: null,
        },
      } as any);

      await expect(BookingService.cancel("booking-1", "guest-1", "USER")).rejects.toMatchObject({
        statusCode: 400,
        message: "Cannot cancel booking with refund after host payout was disbursed",
      });
      expect(mockStripe.refunds.create).not.toHaveBeenCalled();
    },
  );

  it("retries DB finalization and succeeds on second attempt when first throws", async () => {
    const now = Date.now();

    const booking = {
      id: "booking-retry",
      userId: "guest-1",
      propertyId: "property-1",
      checkIn: new Date(now + 10 * 24 * 60 * 60 * 1000),
      checkOut: new Date(now + 13 * 24 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("300.00"),
      status: "CONFIRMED",
      payoutStatus: "PENDING",
      property: { id: "property-1", ownerId: "host-1", title: "Test Property" },
      user: { email: "guest@test.com" },
      payment: {
        id: "payment-retry",
        bookingId: "booking-retry",
        amount: new Prisma.Decimal("300.00"),
        currency: "USD",
        status: "SUCCESS",
        transactionId: "pi_retry",
        metadata: null,
      },
    } as any;

    const cancelledBooking = { ...booking, status: "CANCELLED", payoutStatus: "CANCELLED" } as any;

    mockPrisma.booking.findUnique.mockResolvedValue(booking);
    (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
    mockStripe.refunds.create.mockResolvedValue({ id: "re_retry" } as any);
    (mockPrisma.$transaction as any)
      .mockRejectedValueOnce(new Error("DB transient error"))
      .mockImplementation(async (cb: any) => cb(mockPrisma));
    mockPrisma.booking.update.mockResolvedValue(cancelledBooking);
    (mockPrisma.user.findUnique as any)
      .mockResolvedValueOnce({ email: "guest@test.com", firstName: "Guest", lastName: "User" })
      .mockResolvedValueOnce({ email: "host@test.com", firstName: "Host" });
    mockEmailQueue.add.mockResolvedValue(undefined as never);

    const result = await BookingService.cancel("booking-retry", "guest-1", "USER");

    expect(result.booking.status).toBe("CANCELLED");
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
    expect(mockStripe.refunds.create).toHaveBeenCalledTimes(1);
    expect(mockSendOpsAlert).not.toHaveBeenCalled();
  });

  it("fires ops alert and throws 500 when DB finalization fails all retries", async () => {
    const now = Date.now();

    const booking = {
      id: "booking-exhausted",
      userId: "guest-1",
      propertyId: "property-1",
      checkIn: new Date(now + 10 * 24 * 60 * 60 * 1000),
      checkOut: new Date(now + 13 * 24 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("300.00"),
      status: "CONFIRMED",
      payoutStatus: "PENDING",
      property: { id: "property-1", ownerId: "host-1", title: "Test Property" },
      user: { email: "guest@test.com" },
      payment: {
        id: "payment-exhausted",
        bookingId: "booking-exhausted",
        amount: new Prisma.Decimal("300.00"),
        currency: "USD",
        status: "SUCCESS",
        transactionId: "pi_exhausted",
        metadata: null,
      },
    } as any;

    mockPrisma.booking.findUnique.mockResolvedValue(booking);
    (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
    mockStripe.refunds.create.mockResolvedValue({ id: "re_exhausted" } as any);
    (mockPrisma.$transaction as any).mockRejectedValue(new Error("DB down"));

    await expect(
      BookingService.cancel("booking-exhausted", "guest-1", "USER"),
    ).rejects.toMatchObject({ statusCode: 500 });

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(3);
    expect(mockSendOpsAlert).toHaveBeenCalledOnce();
    expect(mockSendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          bookingId: "booking-exhausted",
          paymentId: "payment-exhausted",
          stripeRefundId: "re_exhausted",
          idempotencyKey: "booking_cancel_refund_payment-exhausted",
        }),
      }),
    );
  });

  it("does not call Stripe when cancellation window has 0% refund", async () => {
    const now = Date.now();

    const booking = {
      id: "booking-2",
      userId: "guest-2",
      propertyId: "property-2",
      checkIn: new Date(now + 6 * 60 * 60 * 1000),
      checkOut: new Date(now + 30 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("200.00"),
      status: "CONFIRMED",
      payoutStatus: "PENDING",
      property: {
        id: "property-2",
        ownerId: "host-2",
        title: "Another Property",
      },
      user: { email: "guest@test.com" },
      payment: {
        id: "payment-2",
        bookingId: "booking-2",
        amount: new Prisma.Decimal("200.00"),
        currency: "USD",
        status: "SUCCESS",
        transactionId: "pi_test_456",
        metadata: null,
      },
    } as any;

    const cancelledBooking = {
      ...booking,
      status: "CANCELLED",
      payoutStatus: "READY",
    } as any;

    mockPrisma.booking.findUnique.mockResolvedValue(booking);
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
    mockPrisma.booking.findUniqueOrThrow.mockResolvedValue(cancelledBooking);
    (mockPrisma.user.findFirst as any)
      .mockResolvedValueOnce({
        email: "guest2@test.com",
        firstName: "Guest2",
        lastName: "User2",
      })
      .mockResolvedValueOnce({
        email: "host2@test.com",
        firstName: "Host2",
      });
    mockEmailQueue.add.mockResolvedValue(undefined as never);

    const result = await BookingService.cancel("booking-2", "guest-2", "USER");

    expect(result.booking.status).toBe("CANCELLED");
    expect(result.cancellation).toBeDefined();
    expect(result.cancellation!.refundPercent).toBe(0);
    expect(mockStripe.refunds.create).not.toHaveBeenCalled();
    expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
    // No refund issued: the host is still owed the full captured amount, so
    // the payout must stay alive (READY), not be cancelled.
    expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith({
      where: { id: "booking-2", status: "CONFIRMED" },
      data: { status: "CANCELLED", cancelledBy: "GUEST", payoutStatus: "READY" },
    });
    // Fire-and-forget email chain needs a few microtask ticks to settle.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockEmailQueue.add).toHaveBeenCalledWith(
      "booking-cancelled-guest",
      expect.objectContaining({ guestEmail: "guest2@test.com", guestFirstName: "Guest2" }),
    );
    expect(mockEmailQueue.add).toHaveBeenCalledWith(
      "booking-cancelled-host",
      expect.objectContaining({ hostEmail: "host2@test.com", hostFirstName: "Host2" }),
    );
  });

  it("partial (50%) refund keeps payout READY and records refundedAmount", async () => {
    const now = Date.now();

    // 30h before check-in falls in the 24-48h partial-refund window (50%).
    const booking = {
      id: "booking-partial",
      userId: "guest-3",
      propertyId: "property-3",
      checkIn: new Date(now + 30 * 60 * 60 * 1000),
      checkOut: new Date(now + 54 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("200.00"),
      status: "CONFIRMED",
      payoutStatus: "PENDING",
      property: { id: "property-3", ownerId: "host-3", title: "Partial Property" },
      user: { email: "guest@test.com" },
      payment: {
        id: "payment-3",
        bookingId: "booking-partial",
        amount: new Prisma.Decimal("200.00"),
        currency: "USD",
        status: "SUCCESS",
        transactionId: "pi_partial_1",
        metadata: null,
      },
    } as any;

    const cancelledBooking = { ...booking, status: "CANCELLED", payoutStatus: "READY" } as any;

    mockPrisma.booking.findUnique.mockResolvedValue(booking);
    (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
    mockStripe.refunds.create.mockResolvedValue({ id: "re_partial_1" } as any);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    mockPrisma.booking.update.mockResolvedValue(cancelledBooking);
    (mockPrisma.user.findFirst as any)
      .mockResolvedValueOnce({ email: "guest3@test.com", firstName: "Guest3", lastName: "User3" })
      .mockResolvedValueOnce({ email: "host3@test.com", firstName: "Host3" });
    mockEmailQueue.add.mockResolvedValue(undefined as never);

    const result = await BookingService.cancel("booking-partial", "guest-3", "USER");

    expect(result.cancellation!.refundPercent).toBe(50);
    // Guest is refunded half (100.00 → 10000 cents).
    expect(mockStripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 10000 }),
      expect.objectContaining({ idempotencyKey: "booking_cancel_refund_payment-3" }),
    );
    // Payment records the refunded share so disbursement can net it out.
    expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "REFUNDED" }),
      }),
    );
    const finalizeCall = (mockPrisma.payment.updateMany as any).mock.calls.find(
      ([arg]: any) => arg.data.status === "REFUNDED",
    )[0];
    expect(finalizeCall.data.refundedAmount.toFixed(2)).toBe("100.00");
    // Host is still owed the retained 50%, so the payout stays alive.
    expect(mockPrisma.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "CANCELLED", payoutStatus: "READY" }),
      }),
    );
  });

  it("rounds the Stripe amount and stored refund from the same decimal", async () => {
    const now = Date.now();

    const booking = {
      id: "booking-cents",
      userId: "guest-1",
      propertyId: "property-1",
      checkIn: new Date(now + 30 * 60 * 60 * 1000),
      checkOut: new Date(now + 54 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("333.33"),
      status: "CONFIRMED",
      payoutStatus: "PENDING",
      property: { id: "property-1", ownerId: "host-1", title: "Test Property" },
      user: { email: "guest@test.com" },
      payment: {
        id: "payment-cents",
        bookingId: "booking-cents",
        amount: new Prisma.Decimal("333.33"),
        currency: "USD",
        status: "SUCCESS",
        transactionId: "pi_cents",
        metadata: null,
      },
    } as any;

    mockPrisma.booking.findUnique.mockResolvedValue(booking);
    (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
    mockStripe.refunds.create.mockResolvedValue({ id: "re_cents" } as any);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    mockPrisma.booking.update.mockResolvedValue({ ...booking, status: "CANCELLED" } as any);
    mockEmailQueue.add.mockResolvedValue(undefined as never);

    const result = await BookingService.cancel("booking-cents", "guest-1", "USER");

    expect(mockStripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 16667 }),
      expect.anything(),
    );
    const finalizeCall = (mockPrisma.payment.updateMany as any).mock.calls.find(
      ([arg]: any) => arg.data.status === "REFUNDED",
    )[0];
    expect(finalizeCall.data.refundedAmount.toFixed(2)).toBe("166.67");
    expect(result.cancellation!.refundAmount).toBe(166.67);
  });

  it("replays the refund with the same idempotency key when payment is stuck in REFUND_PROCESSING", async () => {
    const now = Date.now();

    const booking = {
      id: "booking-recover",
      userId: "guest-1",
      propertyId: "property-1",
      checkIn: new Date(now + 10 * 24 * 60 * 60 * 1000),
      checkOut: new Date(now + 13 * 24 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("300.00"),
      status: "CONFIRMED",
      payoutStatus: "PENDING",
      property: { id: "property-1", ownerId: "host-1", title: "Test Property" },
      user: { email: "guest@test.com" },
      payment: {
        id: "payment-recover",
        bookingId: "booking-recover",
        amount: new Prisma.Decimal("300.00"),
        currency: "USD",
        status: "REFUND_PROCESSING",
        transactionId: "pi_recover",
        metadata: null,
      },
    } as any;

    mockPrisma.booking.findUnique.mockResolvedValue(booking);
    // SUCCESS -> REFUND_PROCESSING guard misses (already processing), finalize hits.
    (mockPrisma.payment.updateMany as any)
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    (mockPrisma.payment.findUnique as any).mockResolvedValue({ status: "REFUND_PROCESSING" });
    mockStripe.refunds.create.mockResolvedValue({ id: "re_recover" } as any);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    mockPrisma.booking.update.mockResolvedValue({
      ...booking,
      status: "CANCELLED",
      payoutStatus: "CANCELLED",
    } as any);
    mockEmailQueue.add.mockResolvedValue(undefined as never);

    const result = await BookingService.cancel("booking-recover", "guest-1", "USER");

    expect(result.booking.status).toBe("CANCELLED");
    expect(mockStripe.refunds.create).toHaveBeenCalledTimes(1);
    expect(mockStripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: "pi_recover", amount: 30000 }),
      { idempotencyKey: "booking_cancel_refund_payment-recover" },
    );
    expect(mockPrisma.payment.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "REFUNDED" }),
      }),
    );
    expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
  });

  it("falls into the refund path when an unpaid cancel loses the race to a confirm", async () => {
    const now = Date.now();

    const unpaid = {
      id: "booking-race",
      userId: "guest-1",
      propertyId: "property-1",
      checkIn: new Date(now + 10 * 24 * 60 * 60 * 1000),
      checkOut: new Date(now + 13 * 24 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("300.00"),
      status: "PENDING",
      payoutStatus: "PENDING",
      property: { id: "property-1", ownerId: "host-1", title: "Test Property" },
      user: { email: "guest@test.com" },
      payment: {
        id: "payment-race",
        bookingId: "booking-race",
        amount: new Prisma.Decimal("300.00"),
        currency: "USD",
        status: "PENDING",
        transactionId: "pi_race",
        metadata: null,
      },
    } as any;
    const confirmed = {
      ...unpaid,
      status: "CONFIRMED",
      payment: { ...unpaid.payment, status: "SUCCESS" },
    } as any;

    mockPrisma.booking.findUnique.mockResolvedValueOnce(unpaid).mockResolvedValueOnce(confirmed);
    // The webhook confirmed the booking between our read and our write.
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 0 });
    (mockPrisma.payment.updateMany as any).mockResolvedValue({ count: 1 });
    mockStripe.refunds.create.mockResolvedValue({ id: "re_race" } as any);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    mockPrisma.booking.update.mockResolvedValue({
      ...confirmed,
      status: "CANCELLED",
      payoutStatus: "CANCELLED",
    } as any);
    mockEmailQueue.add.mockResolvedValue(undefined as never);

    const result = await BookingService.cancel("booking-race", "guest-1", "USER");

    expect(mockPrisma.booking.updateMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "booking-race", status: "PENDING" } }),
    );
    expect(mockStripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: "pi_race", amount: 30000 }),
      { idempotencyKey: "booking_cancel_refund_payment-race" },
    );
    expect(result.booking.status).toBe("CANCELLED");
    expect(result.cancellation!.refundPercent).toBe(100);
  });

  it("returns an already-cancelled booking when the racing write was another cancel", async () => {
    const now = Date.now();

    const unpaid = {
      id: "booking-double",
      userId: "guest-1",
      propertyId: "property-1",
      checkIn: new Date(now + 10 * 24 * 60 * 60 * 1000),
      checkOut: new Date(now + 13 * 24 * 60 * 60 * 1000),
      totalPrice: new Prisma.Decimal("300.00"),
      status: "PENDING",
      payoutStatus: "PENDING",
      property: { id: "property-1", ownerId: "host-1", title: "Test Property" },
      user: { email: "guest@test.com" },
      payment: null,
    } as any;

    mockPrisma.booking.findUnique
      .mockResolvedValueOnce(unpaid)
      .mockResolvedValueOnce({ ...unpaid, status: "CANCELLED" } as any);
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 0 });

    const result = await BookingService.cancel("booking-double", "guest-1", "USER");

    expect(result.booking.status).toBe("CANCELLED");
    expect(result.cancellation).toBeNull();
    expect(mockStripe.refunds.create).not.toHaveBeenCalled();
  });
});
