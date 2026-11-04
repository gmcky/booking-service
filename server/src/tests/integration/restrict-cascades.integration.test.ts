import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

vi.mock("../../config/env.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/env.js")>();
  return { ...actual, env: { ...actual.env, DEMO_CLEANUP_ENABLED: true } };
});

import type { purgeDemoData as PurgeDemoData } from "../../shared/lib/demo-purge.service.js";

let prisma: PrismaClient;
let purgeDemoData: typeof PurgeDemoData;

async function clean() {
  await prisma.payment.deleteMany();
  await prisma.booking.deleteMany();
  await prisma.property.deleteMany();
  await prisma.user.deleteMany();
}

async function seedPaidStay(stamp: string) {
  const host = await prisma.user.create({
    data: {
      email: `host-${stamp}@visitor.dev`,
      passwordHash: "hash",
      firstName: "Host",
      lastName: "Cascade",
      role: "USER",
    },
  });
  const guest = await prisma.user.create({
    data: {
      email: `guest-${stamp}@visitor.dev`,
      passwordHash: "hash",
      firstName: "Guest",
      lastName: "Cascade",
      role: "USER",
    },
  });
  const property = await prisma.property.create({
    data: {
      ownerId: host.id,
      title: "Cascade Property",
      description: "Property used to check delete restrictions.",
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
  const booking = await prisma.booking.create({
    data: {
      propertyId: property.id,
      userId: guest.id,
      checkIn,
      checkOut: new Date(checkIn.getTime() + 3 * 24 * 60 * 60 * 1000),
      guests: 1,
      totalPrice: 300,
      status: "CONFIRMED",
    },
  });
  const payment = await prisma.payment.create({
    data: {
      bookingId: booking.id,
      amount: 300,
      currency: "USD",
      provider: "STRIPE",
      status: "SUCCESS",
    },
  });
  return { host, guest, property, booking, payment };
}

describe("restricted booking and payment deletes", () => {
  beforeAll(async () => {
    const [{ prisma: prismaClient }, purge] = await Promise.all([
      import("../../shared/lib/prisma.js"),
      import("../../shared/lib/demo-purge.service.js"),
    ]);
    prisma = prismaClient;
    purgeDemoData = purge.purgeDemoData;
  });

  beforeEach(clean);
  afterEach(clean);

  it("rejects a hard delete of a property that has a booking", async () => {
    const { property, booking, payment } = await seedPaidStay(`prop-${Date.now()}`);

    await expect(prisma.property.delete({ where: { id: property.id } })).rejects.toThrow();

    expect(await prisma.booking.findUnique({ where: { id: booking.id } })).not.toBeNull();
    expect(await prisma.payment.findUnique({ where: { id: payment.id } })).not.toBeNull();
  });

  it("rejects a hard delete of a booking that has a payment", async () => {
    const { booking, payment } = await seedPaidStay(`book-${Date.now()}`);

    await expect(prisma.booking.delete({ where: { id: booking.id } })).rejects.toThrow();

    expect(await prisma.payment.findUnique({ where: { id: payment.id } })).not.toBeNull();
  });

  it("purge removes a host with property, booking and payment data", async () => {
    const { host, guest, property, booking, payment } = await seedPaidStay(`purge-${Date.now()}`);

    await purgeDemoData();

    expect(await prisma.payment.findUnique({ where: { id: payment.id } })).toBeNull();
    expect(await prisma.booking.findUnique({ where: { id: booking.id } })).toBeNull();
    expect(await prisma.property.findUnique({ where: { id: property.id } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: host.id } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: guest.id } })).toBeNull();
  });
});
