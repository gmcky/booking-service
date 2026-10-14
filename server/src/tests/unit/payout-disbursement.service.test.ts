import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@prisma/client";

vi.mock("../../shared/lib/prisma.js", () => ({
  prisma: mockDeep<PrismaClient>(),
}));

import { prisma } from "../../shared/lib/prisma.js";
vi.mock("../../shared/lib/ops-alert.js", () => ({ sendOpsAlert: vi.fn() }));

import { sendOpsAlert } from "../../shared/lib/ops-alert.js";
import { disburseReadyPayouts } from "../../shared/lib/payout-disbursement.service.js";

const mockPrisma = prisma as unknown as DeepMockProxy<PrismaClient>;

type BookingRow = {
  id: string;
  payment: {
    id: string;
    amount: Prisma.Decimal;
    refundedAmount: Prisma.Decimal | null;
    currency: string;
    metadata: Prisma.JsonValue | null;
  } | null;
  property: { ownerId: string };
};

function buildBooking(overrides: Partial<BookingRow> = {}): BookingRow {
  return {
    id: "booking-1",
    payment: {
      id: "payment-1",
      amount: new Prisma.Decimal("300.00"),
      refundedAmount: null,
      currency: "USD",
      metadata: null,
    },
    property: { ownerId: "host-1" },
    ...overrides,
  };
}

describe("disburseReadyPayouts", () => {
  beforeEach(() => {
    mockReset(mockPrisma);
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
  });

  it("queries completed stays and cancelled-with-remainder bookings", async () => {
    mockPrisma.booking.findMany.mockResolvedValue([]);

    await disburseReadyPayouts();

    expect(mockPrisma.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          payoutStatus: "READY",
          OR: [
            { status: "COMPLETED", payment: { is: { status: "SUCCESS" } } },
            {
              status: "CANCELLED",
              payment: { is: { status: { in: ["SUCCESS", "REFUNDED"] } } },
            },
          ],
        },
      }),
    );
  });

  it("pays the full amount when nothing was refunded", async () => {
    mockPrisma.booking.findMany.mockResolvedValue([buildBooking()] as any);
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });

    const stats = await disburseReadyPayouts();

    expect(stats.paidOut).toBe(1);
    expect(mockPrisma.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "payment-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            payout: expect.objectContaining({ amount: 300 }),
          }),
        }),
      }),
    );
  });

  it("pays only the remainder (amount - refundedAmount) after a partial refund", async () => {
    mockPrisma.booking.findMany.mockResolvedValue([
      buildBooking({
        payment: {
          id: "payment-1",
          amount: new Prisma.Decimal("300.00"),
          refundedAmount: new Prisma.Decimal("150.00"),
          currency: "USD",
          metadata: null,
        },
      }),
    ] as any);
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });

    const stats = await disburseReadyPayouts();

    expect(stats.paidOut).toBe(1);
    expect(mockPrisma.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            payout: expect.objectContaining({ amount: 150 }),
          }),
        }),
      }),
    );
  });

  it("pays 166.66 after a 50% refund of 333.33 (no float drift)", async () => {
    mockPrisma.booking.findMany.mockResolvedValue([
      buildBooking({
        payment: {
          id: "payment-1",
          amount: new Prisma.Decimal("333.33"),
          refundedAmount: new Prisma.Decimal("166.67"),
          currency: "USD",
          metadata: null,
        },
      }),
    ] as any);
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });

    await disburseReadyPayouts();

    const data = (mockPrisma.payment.update as any).mock.calls[0][0].data;
    expect(data.metadata.payout.amount).toBe(166.66);
  });

  it("pays 234.67 when float subtraction of 250.75 - 16.08 would drift", async () => {
    mockPrisma.booking.findMany.mockResolvedValue([
      buildBooking({
        payment: {
          id: "payment-1",
          amount: new Prisma.Decimal("250.75"),
          refundedAmount: new Prisma.Decimal("16.08"),
          currency: "USD",
          metadata: null,
        },
      }),
    ] as any);
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });

    await disburseReadyPayouts();

    const data = (mockPrisma.payment.update as any).mock.calls[0][0].data;
    expect(data.metadata.payout.amount).toBe(234.67);
  });

  it("skips (never overpays) when the full amount was refunded", async () => {
    mockPrisma.booking.findMany.mockResolvedValue([
      buildBooking({
        payment: {
          id: "payment-1",
          amount: new Prisma.Decimal("300.00"),
          refundedAmount: new Prisma.Decimal("300.00"),
          currency: "USD",
          metadata: null,
        },
      }),
    ] as any);

    const stats = await disburseReadyPayouts();

    expect(stats.skipped).toBe(1);
    expect(stats.attempted).toBe(0);
    expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.payment.update).not.toHaveBeenCalled();
  });

  it("skips without committing when the booking state changed before payout", async () => {
    mockPrisma.booking.findMany.mockResolvedValue([buildBooking()] as any);
    (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 0 });

    const stats = await disburseReadyPayouts();

    expect(stats.paidOut).toBe(0);
    expect(stats.skipped).toBe(1);
    expect(mockPrisma.payment.update).not.toHaveBeenCalled();
  });

  describe("payout claim", () => {
    it("claims READY -> PROCESSING before sending and completes from PROCESSING", async () => {
      mockPrisma.booking.findMany.mockResolvedValue([buildBooking()] as any);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      const send = vi.fn().mockResolvedValue({ providerPayoutId: "payout:booking-1" });

      await disburseReadyPayouts(50, send);

      const calls = (mockPrisma.booking.updateMany as any).mock.calls;
      expect(calls[0][0]).toEqual({
        where: expect.objectContaining({ id: "booking-1", payoutStatus: "READY" }),
        data: { payoutStatus: "PROCESSING" },
      });
      expect(calls[1][0]).toEqual({
        where: { id: "booking-1", payoutStatus: "PROCESSING" },
        data: { payoutStatus: "PAID_OUT" },
      });
    });

    it("sends once when two runs overlap on the same booking", async () => {
      mockPrisma.booking.findMany.mockResolvedValue([buildBooking()] as any);
      let status = "READY";
      (mockPrisma.booking.updateMany as any).mockImplementation(async ({ where, data }: any) => {
        if (where.payoutStatus !== status) return { count: 0 };
        status = data.payoutStatus;
        return { count: 1 };
      });
      const send = vi.fn().mockResolvedValue({ providerPayoutId: "payout:booking-1" });

      const [a, b] = await Promise.all([
        disburseReadyPayouts(50, send),
        disburseReadyPayouts(50, send),
      ]);

      expect(send).toHaveBeenCalledTimes(1);
      expect(a.paidOut + b.paidOut).toBe(1);
      expect(a.skipped + b.skipped).toBe(1);
      expect(mockPrisma.payment.update).toHaveBeenCalledTimes(1);
    });

    it("releases the claim back to READY when the provider fails", async () => {
      mockPrisma.booking.findMany.mockResolvedValue([buildBooking()] as any);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      const send = vi.fn().mockRejectedValue(new Error("provider down"));

      const stats = await disburseReadyPayouts(50, send);

      expect(stats.failed).toBe(1);
      expect(stats.paidOut).toBe(0);
      expect((mockPrisma.booking.updateMany as any).mock.calls[1][0]).toEqual({
        where: { id: "booking-1", payoutStatus: "PROCESSING" },
        data: { payoutStatus: "READY" },
      });
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });

    it("keeps PROCESSING when the commit fails after a successful send", async () => {
      mockPrisma.booking.findMany.mockResolvedValue([buildBooking()] as any);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });
      mockPrisma.$transaction.mockRejectedValue(new Error("db down"));
      const send = vi.fn().mockResolvedValue({ providerPayoutId: "payout:booking-1" });

      const stats = await disburseReadyPayouts(50, send);

      expect(stats.failed).toBe(1);
      // Money already left: releasing to READY would invite a second send.
      expect(mockPrisma.booking.updateMany).toHaveBeenCalledTimes(1);
    });

    it("sends with the deterministic provider reference payout:<bookingId>", async () => {
      mockPrisma.booking.findMany.mockResolvedValue([buildBooking()] as any);
      (mockPrisma.booking.updateMany as any).mockResolvedValue({ count: 1 });

      await disburseReadyPayouts();

      const data = (mockPrisma.payment.update as any).mock.calls[0][0].data;
      expect(data.metadata.payout.providerPayoutId).toBe("payout:booking-1");
    });

    it("alerts ops and never resends bookings stuck in PROCESSING", async () => {
      (mockPrisma.booking.count as any).mockResolvedValue(2);
      mockPrisma.booking.findMany
        .mockResolvedValueOnce([{ id: "stuck-1" }, { id: "stuck-2" }] as any)
        .mockResolvedValueOnce([]);

      const stats = await disburseReadyPayouts();

      expect(stats.stuck).toBe(2);
      expect(mockPrisma.booking.count).toHaveBeenCalledWith({
        where: { payoutStatus: "PROCESSING", updatedAt: { lt: expect.any(Date) } },
      });
      expect(sendOpsAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({ count: 2, bookingIds: ["stuck-1", "stuck-2"] }),
        }),
      );
      expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
    });
  });
});
