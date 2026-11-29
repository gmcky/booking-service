import { prisma } from "./prisma.js";
import type { Prisma } from "@prisma/client";
import { logger } from "./logger.js";
import { getMetadataObject } from "../utils/prisma.helpers.js";
import { sendOpsAlert } from "./ops-alert.js";

const DEFAULT_PAYOUT_BATCH_SIZE = 50;
const PAYOUT_PROVIDER = "MOCK_HOST_PAYOUT";
// Longer than the worker lock (10 min): a claim older than this is not a run
// still in flight but a crash between claim and commit.
const STUCK_PAYOUT_AFTER_MS = 30 * 60 * 1000;
const STUCK_PAYOUT_ALERT_SAMPLE = 20;

// A payout is disbursable for a completed stay, or for a cancelled booking
// whose refund left a remainder owed to the host (payment REFUNDED with a
// partial refundedAmount, or still SUCCESS when cancelled inside the
// no-refund window). payoutStatus READY is only ever set by those two flows.
const DISBURSABLE_BOOKING_WHERE = {
  payoutStatus: "READY",
  OR: [
    { status: "COMPLETED", payment: { is: { status: "SUCCESS" } } },
    { status: "CANCELLED", payment: { is: { status: { in: ["SUCCESS", "REFUNDED"] } } } },
  ],
} satisfies Prisma.BookingWhereInput;

type PayoutRunStats = {
  attempted: number;
  paidOut: number;
  skipped: number;
  failed: number;
  stuck: number;
};

// Mock provider has nothing to await yet; keep the async signature the real one will have.
// eslint-disable-next-line @typescript-eslint/require-await
async function sendPayoutToHost(params: {
  bookingId: string;
  hostId: string;
  paymentId: string;
  amount: number;
  currency: string;
}) {
  logger.info(
    {
      bookingId: params.bookingId,
      hostId: params.hostId,
      paymentId: params.paymentId,
      amount: params.amount,
      currency: params.currency,
      provider: PAYOUT_PROVIDER,
    },
    "Dispatching payout to host using mock provider",
  );

  return {
    // Deterministic so a real provider can dedupe a resend by reference.
    providerPayoutId: `payout:${params.bookingId}`,
  };
}

type SendPayout = typeof sendPayoutToHost;

// A PROCESSING booking may or may not have had its money sent, and nothing in
// our DB can tell which. Auto-retrying could pay the host twice, auto-releasing
// could too, so a human reconciles against the provider.
async function reportStuckPayouts(): Promise<number> {
  const where = {
    payoutStatus: "PROCESSING",
    updatedAt: { lt: new Date(Date.now() - STUCK_PAYOUT_AFTER_MS) },
  } satisfies Prisma.BookingWhereInput;

  const count = await prisma.booking.count({ where });
  if (!count) return 0;

  const sample = await prisma.booking.findMany({
    where,
    select: { id: true },
    take: STUCK_PAYOUT_ALERT_SAMPLE,
  });
  const bookingIds = sample.map((booking) => booking.id);

  logger.error({ count, bookingIds }, "Payouts stuck in PROCESSING, manual reconciliation needed");
  void sendOpsAlert({
    title: "Payouts stuck in PROCESSING",
    message:
      "A payout run died after claiming these bookings. They are not retried automatically; check the provider for payout:<bookingId>, then set payoutStatus to PAID_OUT or READY.",
    context: { count, bookingIds },
  });

  return count;
}

export async function disburseReadyPayouts(
  batchSize = DEFAULT_PAYOUT_BATCH_SIZE,
  sendPayout: SendPayout = sendPayoutToHost,
): Promise<PayoutRunStats> {
  const stats: PayoutRunStats = {
    attempted: 0,
    paidOut: 0,
    skipped: 0,
    failed: 0,
    stuck: await reportStuckPayouts(),
  };

  const readyBookings = await prisma.booking.findMany({
    where: DISBURSABLE_BOOKING_WHERE,
    include: {
      payment: true,
      property: {
        select: {
          ownerId: true,
        },
      },
    },
    orderBy: {
      checkOut: "asc",
    },
    take: batchSize,
  });

  for (const booking of readyBookings) {
    const payment = booking.payment;
    if (!payment) {
      stats.skipped += 1;
      logger.warn({ bookingId: booking.id }, "Skipping payout because booking has no payment");
      continue;
    }

    // Host receives what the guest paid minus any refunded share.
    const payoutAmount = payment.amount.minus(payment.refundedAmount ?? 0);
    if (payoutAmount.lte(0)) {
      stats.skipped += 1;
      logger.warn(
        { bookingId: booking.id, paymentId: payment.id, payoutAmount: payoutAmount.toNumber() },
        "Skipping payout because no remainder is owed to the host",
      );
      continue;
    }

    // Claim before sending: overlapping runs read the same READY row, and only
    // the one that flips it to PROCESSING may send.
    const claimed = await prisma.booking.updateMany({
      where: { id: booking.id, ...DISBURSABLE_BOOKING_WHERE },
      data: { payoutStatus: "PROCESSING" },
    });
    if (claimed.count !== 1) {
      stats.skipped += 1;
      logger.info(
        { bookingId: booking.id, paymentId: payment.id },
        "Skipping payout because another run already claimed it",
      );
      continue;
    }

    stats.attempted += 1;

    let providerResult: Awaited<ReturnType<SendPayout>>;
    try {
      providerResult = await sendPayout({
        bookingId: booking.id,
        hostId: booking.property.ownerId,
        paymentId: payment.id,
        amount: payoutAmount.toNumber(),
        currency: payment.currency,
      });
    } catch (error) {
      stats.failed += 1;
      logger.error(
        { error, bookingId: booking.id, paymentId: payment.id },
        "Failed to disburse payout",
      );
      // Send failed, so nothing left: safe to hand the booking back for a retry.
      // If this release itself fails the booking stays PROCESSING and surfaces
      // in the stuck report.
      await prisma.booking
        .updateMany({
          where: { id: booking.id, payoutStatus: "PROCESSING" },
          data: { payoutStatus: "READY" },
        })
        .catch((releaseError: unknown) => {
          logger.error(
            { error: releaseError, bookingId: booking.id },
            "Failed to release payout claim",
          );
        });
      continue;
    }

    try {
      const payoutApplied = await prisma.$transaction(async (tx) => {
        const bookingUpdate = await tx.booking.updateMany({
          where: { id: booking.id, payoutStatus: "PROCESSING" },
          data: {
            payoutStatus: "PAID_OUT",
          },
        });

        if (bookingUpdate.count === 0) {
          return false;
        }

        const existingMetadata = getMetadataObject(payment.metadata);
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            metadata: {
              ...existingMetadata,
              payout: {
                provider: PAYOUT_PROVIDER,
                providerPayoutId: providerResult.providerPayoutId,
                amount: payoutAmount.toNumber(),
                paidOutAt: new Date().toISOString(),
              },
            },
          },
        });

        return true;
      });

      if (!payoutApplied) {
        stats.failed += 1;
        logger.error(
          {
            bookingId: booking.id,
            paymentId: payment.id,
            providerPayoutId: providerResult.providerPayoutId,
          },
          "Payout sent but booking state changed before payout commit",
        );
        continue;
      }

      stats.paidOut += 1;
      logger.info(
        {
          bookingId: booking.id,
          paymentId: payment.id,
          providerPayoutId: providerResult.providerPayoutId,
        },
        "Payout marked as PAID_OUT",
      );
    } catch (error) {
      stats.failed += 1;
      // Money already left: keep PROCESSING so it is reconciled, never resent.
      logger.error(
        { error, bookingId: booking.id, paymentId: payment.id },
        "Payout sent but could not be recorded",
      );
    }
  }

  return stats;
}
