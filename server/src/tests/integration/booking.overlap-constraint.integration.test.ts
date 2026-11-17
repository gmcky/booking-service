import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

const testDoubles = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  capture: vi.fn(),
  cancel: vi.fn(),
  retrieve: vi.fn(),
  refundCreate: vi.fn(),
  emailAdd: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../shared/lib/stripe.js", () => ({
  stripe: {
    webhooks: { constructEvent: testDoubles.constructEvent },
    paymentIntents: {
      capture: testDoubles.capture,
      cancel: testDoubles.cancel,
      retrieve: testDoubles.retrieve,
    },
    refunds: { create: testDoubles.refundCreate },
  },
}));

vi.mock("../../shared/queues/email.queue.js", () => ({
  emailQueue: { add: testDoubles.emailAdd },
}));

vi.mock("../../shared/lib/cache.js", () => ({
  cacheInvalidateNamespace: vi.fn().mockResolvedValue(undefined),
}));

import type { PaymentWebhookService as PaymentWebhookServiceType } from "../../modules/payments/payment.webhook.service.js";

let prisma: PrismaClient;
let PaymentWebhookService: typeof PaymentWebhookServiceType;

// Stays are stored with check-in/out times, so ranges are built from a UTC
// midnight plus the usual 14:00 / 12:00 offsets.
function stay(startDay: number, nights: number) {
  const base = new Date();
  base.setUTCHours(0, 0, 0, 0);
  const checkIn = new Date(base.getTime() + (startDay * 24 + 14) * 60 * 60 * 1000);
  const checkOut = new Date(base.getTime() + ((startDay + nights) * 24 + 12) * 60 * 60 * 1000);
  return { checkIn, checkOut };
}

async function seedProperty() {
  const stamp = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
  const owner = await prisma.user.create({
    data: {
      email: `owner-${stamp}@test.dev`,
      passwordHash: "hash",
      firstName: "Owner",
      lastName: "Overlap",
      role: "USER",
    },
  });
  const property = await prisma.property.create({
    data: {
      ownerId: owner.id,
      title: "Overlap Guard Property",
      description: "Test property for the confirmed-overlap constraint.",
      type: "APARTMENT",
      city: "Kyiv",
      country: "Ukraine",
      street: "Test St",
      houseNumber: "1",
      pricePerNight: 100,
      maxGuests: 2,
    },
  });
  return property;
}

async function seedGuest(label: string) {
  return prisma.user.create({
    data: {
      email: `${label}-${Date.now()}-${Math.round(Math.random() * 1e6)}@test.dev`,
      passwordHash: "hash",
      firstName: label,
      lastName: "Overlap",
      role: "USER",
    },
  });
}

async function seedBooking(
  propertyId: string,
  range: { checkIn: Date; checkOut: Date },
  status: "PENDING" | "CONFIRMED",
) {
  const guest = await seedGuest("guest");
  return prisma.booking.create({
    data: {
      propertyId,
      userId: guest.id,
      guests: 1,
      totalPrice: 300,
      status,
      ...range,
    },
  });
}

function authorizedEvent(eventId: string, bookingId: string) {
  return JSON.stringify({
    id: eventId,
    type: "payment_intent.amount_capturable_updated",
    data: {
      object: {
        id: `pi_${eventId}`,
        object: "payment_intent",
        amount: 30000,
        currency: "usd",
        status: "requires_capture",
        metadata: { bookingId },
      },
    },
  });
}

describe("Confirmed booking overlap constraint", () => {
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
    testDoubles.constructEvent.mockImplementation((payload: string) => JSON.parse(payload));
    testDoubles.capture.mockReset().mockResolvedValue({});
    testDoubles.cancel.mockReset().mockResolvedValue({});
    testDoubles.retrieve.mockReset().mockResolvedValue({ status: "requires_capture" });
    testDoubles.refundCreate.mockReset().mockResolvedValue({});
    testDoubles.emailAdd.mockClear();

    await prisma.processedStripeEvent.deleteMany();
    await prisma.payment.deleteMany();
    await prisma.booking.deleteMany();
    await prisma.property.deleteMany();
    await prisma.user.deleteMany();
  });

  it("rejects a second CONFIRMED booking over the same dates", async () => {
    const property = await seedProperty();
    await seedBooking(property.id, stay(10, 3), "CONFIRMED");

    const second = seedBooking(property.id, stay(11, 3), "CONFIRMED");

    await expect(second).rejects.toThrow(/exclusion|23P01|bookings_confirmed_no_overlap/i);
  });

  it("rejects confirming a PENDING booking that overlaps a CONFIRMED one", async () => {
    const property = await seedProperty();
    await seedBooking(property.id, stay(10, 3), "CONFIRMED");
    const pending = await seedBooking(property.id, stay(12, 2), "PENDING");

    const confirm = prisma.booking.update({
      where: { id: pending.id },
      data: { status: "CONFIRMED" },
    });

    await expect(confirm).rejects.toThrow(/exclusion|23P01|bookings_confirmed_no_overlap/i);
  });

  it("still allows overlapping PENDING bookings", async () => {
    const property = await seedProperty();
    await seedBooking(property.id, stay(10, 3), "PENDING");
    await seedBooking(property.id, stay(11, 3), "PENDING");
    await seedBooking(property.id, stay(10, 3), "CONFIRMED");

    expect(await prisma.booking.count({ where: { propertyId: property.id } })).toBe(3);
  });

  it("allows back-to-back stays where checkout day is the next check-in day", async () => {
    const property = await seedProperty();
    await seedBooking(property.id, stay(10, 3), "CONFIRMED");
    await seedBooking(property.id, stay(13, 2), "CONFIRMED");
    await seedBooking(property.id, stay(8, 2), "CONFIRMED");

    expect(await prisma.booking.count({ where: { status: "CONFIRMED" } })).toBe(3);
  });

  it("allows the same dates on different properties", async () => {
    const first = await seedProperty();
    const second = await seedProperty();
    await seedBooking(first.id, stay(10, 3), "CONFIRMED");
    await seedBooking(second.id, stay(10, 3), "CONFIRMED");

    expect(await prisma.booking.count({ where: { status: "CONFIRMED" } })).toBe(2);
  });

  it("ends with exactly one CONFIRMED for concurrent authorizations of overlapping pendings", async () => {
    const property = await seedProperty();
    const a = await seedBooking(property.id, stay(10, 3), "PENDING");
    const b = await seedBooking(property.id, stay(11, 3), "PENDING");

    await Promise.all([
      PaymentWebhookService.handleStripeWebhook(authorizedEvent("evt_a", a.id), "sig"),
      PaymentWebhookService.handleStripeWebhook(authorizedEvent("evt_b", b.id), "sig"),
    ]);

    const rows = await prisma.booking.findMany({ where: { propertyId: property.id } });
    expect(rows.filter((r) => r.status === "CONFIRMED")).toHaveLength(1);
    expect(rows.filter((r) => r.status === "CANCELLED")).toHaveLength(1);
    expect(testDoubles.capture).toHaveBeenCalledTimes(1);
    expect(testDoubles.cancel).toHaveBeenCalledTimes(1);
  });

  it("treats a database overlap rejection as a lost race: void, cancel, notify", async () => {
    const property = await seedProperty();
    const winner = await seedBooking(property.id, stay(10, 3), "CONFIRMED");
    const loser = await seedBooking(property.id, stay(11, 3), "PENDING");

    // Blind the application-level overlap check so only the constraint can
    // stop the confirm, as it would for a race the isolation level missed.
    const realTransaction = prisma.$transaction.bind(prisma) as (
      fn: (tx: unknown) => Promise<unknown>,
      opts?: unknown,
    ) => Promise<unknown>;
    const spy = vi.spyOn(prisma, "$transaction").mockImplementation(((
      fn: (tx: unknown) => Promise<unknown>,
      opts?: unknown,
    ) =>
      realTransaction(
        (tx) =>
          fn(
            new Proxy(tx as object, {
              get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver);
                if (prop !== "booking") return value;
                return new Proxy(value as object, {
                  get(model, method, modelReceiver) {
                    if (method === "count") return async () => 0;
                    return Reflect.get(model, method, modelReceiver);
                  },
                });
              },
            }),
          ),
        opts,
      )) as never);

    try {
      await PaymentWebhookService.handleStripeWebhook(
        authorizedEvent("evt_loser", loser.id),
        "sig",
      );
    } finally {
      spy.mockRestore();
    }

    const after = await prisma.booking.findMany({
      where: { id: { in: [winner.id, loser.id] } },
      orderBy: { createdAt: "asc" },
    });
    expect(after.find((r) => r.id === winner.id)?.status).toBe("CONFIRMED");
    const lost = after.find((r) => r.id === loser.id);
    expect(lost?.status).toBe("CANCELLED");
    expect(lost?.cancelledBy).toBe("SYSTEM");
    expect(testDoubles.capture).not.toHaveBeenCalled();
    expect(testDoubles.cancel).toHaveBeenCalledTimes(1);
    expect(testDoubles.emailAdd).toHaveBeenCalledWith(
      "booking-dates-taken-guest",
      expect.objectContaining({ bookingId: loser.id }),
      expect.anything(),
    );
  });

  it("refunds a charge that succeeded for a booking whose dates were taken", async () => {
    const property = await seedProperty();
    await seedBooking(property.id, stay(10, 3), "CONFIRMED");
    const late = await seedBooking(property.id, stay(11, 3), "PENDING");

    await PaymentWebhookService.handleStripeWebhook(
      JSON.stringify({
        id: "evt_succeeded",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_evt_succeeded",
            object: "payment_intent",
            amount: 30000,
            amount_received: 30000,
            currency: "usd",
            status: "succeeded",
            metadata: { bookingId: late.id },
          },
        },
      }),
      "sig",
    );

    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: late.id } });
    const payment = await prisma.payment.findUniqueOrThrow({ where: { bookingId: late.id } });
    expect(booking.status).toBe("CANCELLED");
    expect(payment.status).toBe("REFUND_PROCESSING");
    expect(testDoubles.refundCreate).toHaveBeenCalledTimes(1);
  });
});
