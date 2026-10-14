import { prisma } from "../../shared/lib/prisma.js";
import { AppError } from "../../shared/middlewares/error.handler.js";
import { logger } from "../../shared/lib/logger.js";
import { stripe } from "../../shared/lib/stripe.js";
import { env } from "../../config/env.js";
import type { CreatePaymentIntentInput } from "./payment.types.js";
import { toStripeCents } from "./payment.helpers.js";

export class PaymentIntentService {
  /**
   * Validate booking ownership/state and upsert pending payment stub.
   */
  static async createIntent(data: CreatePaymentIntentInput, userId: string) {
    const booking = await prisma.booking.findUnique({
      where: { id: data.bookingId },
      include: { payment: true },
    });

    if (!booking) {
      throw new AppError(404, "Booking not found");
    }

    if (booking.userId !== userId) {
      throw new AppError(403, "Not authorized");
    }

    if (booking.status !== "PENDING") {
      throw new AppError(400, "Only pending bookings can be paid");
    }

    if (booking.payment?.status === "SUCCESS") {
      throw new AppError(400, "Booking is already paid");
    }

    // Fail before card entry when the race is already lost. Advisory only —
    // the capture webhook re-checks inside a serializable tx either way.
    const confirmedOverlap = await prisma.booking.count({
      where: {
        propertyId: booking.propertyId,
        status: "CONFIRMED",
        checkIn: { lt: booking.checkOut },
        checkOut: { gt: booking.checkIn },
        id: { not: booking.id },
      },
    });
    if (confirmedOverlap > 0) {
      throw new AppError(409, "These dates were just booked by another guest");
    }

    const amountInCents = toStripeCents(booking.totalPrice);
    if (!Number.isFinite(amountInCents) || amountInCents <= 0) {
      logger.error(
        { bookingId: booking.id, totalPrice: String(booking.totalPrice) },
        "Invalid booking amount for payment intent",
      );
      throw new AppError(400, "Invalid booking amount");
    }

    if (!env.STRIPE_SECRET_KEY) {
      throw new AppError(500, "Stripe is not configured");
    }

    let paymentIntent;
    try {
      paymentIntent = await stripe.paymentIntents.create(
        {
          amount: amountInCents,
          currency: "usd",
          // Authorize now, capture only after the booking wins the confirm
          // race in the webhook. A losing authorization is voided — no money
          // moves and no processing fee accrues, unlike charge-then-refund.
          capture_method: "manual",
          // Only what this flow has actually been exercised with. Left to the
          // dashboard's defaults, Stripe also offered Klarna, Affirm, Link and
          // Amazon Pay here — methods whose asynchronous states nothing in the
          // confirm-race path has ever seen. Cash App Pay showed what an
          // unexercised method costs: it delivered its authorization webhook
          // twice and three paid stays were cancelled and refunded before the
          // cause was found. Widening this list means walking a real payment
          // through the method first.
          payment_method_types: ["card", "cashapp"],
          metadata: {
            bookingId: booking.id,
            userId,
          },
        },
        {
          // Amount in the key: a rescheduled (repriced) booking must mint a
          // fresh intent instead of replaying the stale-amount one.
          idempotencyKey: `intent_${booking.id}_${amountInCents}`,
        },
      );
    } catch (error) {
      logger.error(
        { error, bookingId: booking.id, amountInCents },
        "Failed to create Stripe PaymentIntent",
      );
      throw new AppError(502, "Payment provider error");
    }

    if (!paymentIntent.client_secret) {
      logger.error(
        { bookingId: booking.id, paymentIntentId: paymentIntent.id },
        "Stripe PaymentIntent returned without client_secret",
      );
      throw new AppError(502, "Failed to create payment intent");
    }

    await prisma.payment.upsert({
      where: { bookingId: booking.id },
      create: {
        bookingId: booking.id,
        amount: booking.totalPrice,
        currency: "USD",
        provider: "STRIPE",
        status: "PENDING",
        transactionId: paymentIntent.id,
      },
      update: {
        amount: booking.totalPrice,
        currency: "USD",
        provider: "STRIPE",
        status: "PENDING",
        transactionId: paymentIntent.id,
      },
    });

    return { clientSecret: paymentIntent.client_secret };
  }

  /**
   * Read path for payment details scoped to booking owner.
   */
  static async getById(id: string, userId: string) {
    const payment = await prisma.payment.findUnique({
      where: { id },
      include: {
        booking: {
          include: {
            property: true,
          },
        },
      },
    });

    if (!payment) {
      throw new AppError(404, "Payment not found");
    }

    if (payment.booking.userId !== userId) {
      throw new AppError(403, "Not authorized");
    }

    const { metadata: _metadata, ...paymentWithoutMetadata } = payment;
    return paymentWithoutMetadata;
  }
}
