import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Application } from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import type { PrismaClient } from "@prisma/client";
import { markEmailVerified } from "./verify-email.helper.js";

const testDoubles = vi.hoisted(() => ({
  emailQueueAdd: vi.fn().mockResolvedValue(undefined),
  imageQueueAdd: vi.fn().mockResolvedValue(undefined),
  cleanupQueueAdd: vi.fn().mockResolvedValue(undefined),
  cacheGet: vi.fn().mockResolvedValue(null),
  cacheSet: vi.fn().mockResolvedValue(undefined),
  cacheDel: vi.fn().mockResolvedValue(undefined),
  cacheInvalidateNamespace: vi.fn().mockResolvedValue(undefined),
  cacheGetNamespaceVersion: vi.fn().mockResolvedValue("0"),
  hashKey: vi.fn((value: unknown) => JSON.stringify(value)),
  cacheClientGet: vi.fn().mockResolvedValue(null),
  cacheClientTtl: vi.fn().mockResolvedValue(-1),
  cacheClientIncr: vi.fn().mockResolvedValue(0),
  cacheClientExpire: vi.fn().mockResolvedValue(1),
  cacheClientDel: vi.fn().mockResolvedValue(1),
  cacheClientScan: vi.fn().mockResolvedValue(["0", []]),
  cacheClientSet: vi.fn().mockResolvedValue("OK"),
  cacheClientCall: vi.fn().mockResolvedValue([]),
}));

vi.mock("../../shared/queues/email.queue.js", () => ({
  emailQueue: { add: testDoubles.emailQueueAdd },
}));

vi.mock("../../shared/queues/image.queue.js", () => ({
  imageQueue: { add: testDoubles.imageQueueAdd },
}));

vi.mock("../../shared/queues/cleanup.queue.js", () => ({
  cleanupQueue: { add: testDoubles.cleanupQueueAdd },
}));

vi.mock("../../shared/lib/cache.js", () => ({
  cacheClient: {
    get: testDoubles.cacheClientGet,
    ttl: testDoubles.cacheClientTtl,
    incr: testDoubles.cacheClientIncr,
    expire: testDoubles.cacheClientExpire,
    del: testDoubles.cacheClientDel,
    scan: testDoubles.cacheClientScan,
    set: testDoubles.cacheClientSet,
    call: testDoubles.cacheClientCall,
  },
  cacheGet: testDoubles.cacheGet,
  cacheSet: testDoubles.cacheSet,
  cacheDel: testDoubles.cacheDel,
  cacheInvalidateNamespace: testDoubles.cacheInvalidateNamespace,
  cacheGetNamespaceVersion: testDoubles.cacheGetNamespaceVersion,
  hashKey: testDoubles.hashKey,
}));

type RegisteredUser = { id: string; accessToken: string };

let app: Application;
let prisma: PrismaClient;

function buildIsoRange(daysFromNow: number, nights: number) {
  const checkIn = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  checkIn.setUTCHours(14, 0, 0, 0);
  const checkOut = new Date(checkIn);
  checkOut.setUTCDate(checkOut.getUTCDate() + nights);
  checkOut.setUTCHours(12, 0, 0, 0);
  return { checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString() };
}

async function registerUser(label: string): Promise<RegisteredUser> {
  const email = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@test.dev`;
  const res = await request(app).post("/api/v1/auth/register").send({
    email,
    password: "Str0ng!Pass_2026#",
    firstName: label,
    lastName: "Race",
  });
  expect(res.status).toBe(201);
  const id = res.body.user.id as string;
  await markEmailVerified(prisma, id);
  return { id, accessToken: res.body.accessToken as string };
}

describe("Booking race condition integration", () => {
  beforeAll(async () => {
    const [
      { authRouter },
      { propertyRouter },
      { bookingRouter },
      { errorHandler },
      { prisma: prismaClient },
    ] = await Promise.all([
      import("../../modules/auth/auth.routes.js"),
      import("../../modules/properties/property.routes.js"),
      import("../../modules/bookings/booking.routes.js"),
      import("../../shared/middlewares/error.handler.js"),
      import("../../shared/lib/prisma.js"),
    ]);

    prisma = prismaClient;

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api/v1/auth", authRouter);
    app.use("/api/v1/properties", propertyRouter);
    app.use("/api/v1/bookings", bookingRouter);
    app.use(errorHandler);
  });

  beforeEach(async () => {
    testDoubles.emailQueueAdd.mockClear();
    testDoubles.imageQueueAdd.mockClear();
    testDoubles.cleanupQueueAdd.mockClear();

    await prisma.reviewReport.deleteMany();
    await prisma.review.deleteMany();
    await prisma.payment.deleteMany();
    await prisma.blockedDate.deleteMany();
    await prisma.booking.deleteMany();
    await prisma.property.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.user.deleteMany();
  });

  async function createVillaFor(host: RegisteredUser) {
    const res = await request(app)
      .post("/api/v1/properties")
      .set("Authorization", `Bearer ${host.accessToken}`)
      .send({
        title: "Race Test Villa",
        description: "A spacious and stylish villa with fast Wi-Fi, garden and parking.",
        type: "HOUSE",
        city: "Kyiv",
        country: "Ukraine",
        street: "Khreshchatyk street",
        houseNumber: "10",
        pricePerNight: 100,
        maxGuests: 4,
        amenities: ["WIFI"],
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  function book(guest: RegisteredUser, propertyId: string, stay: ReturnType<typeof buildIsoRange>) {
    return request(app)
      .post("/api/v1/bookings")
      .set("Authorization", `Bearer ${guest.accessToken}`)
      .send({ propertyId, checkIn: stay.checkIn, checkOut: stay.checkOut, guests: 2 });
  }

  // Unpaid bookings hold no dates, so overlapping pendings from different guests
  // all succeed. Serializable still aborts some of them with 40001; that must be
  // retried, never surface as 500.
  it("concurrent overlapping bookings from different guests all end as 201", async () => {
    const host = await registerUser("host");
    const propertyId = await createVillaFor(host);
    const guests = await Promise.all([1, 2, 3, 4].map((n) => registerUser(`guest-${n}`)));
    const stay = buildIsoRange(10, 3);

    const responses = await Promise.all(guests.map((g) => book(g, propertyId, stay)));

    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    expect(await prisma.booking.count({ where: { propertyId, status: "PENDING" } })).toBe(4);
  });

  it("same guest double-submitting a stay: exactly one 201, the other 409", async () => {
    const host = await registerUser("host");
    const propertyId = await createVillaFor(host);
    const guest = await registerUser("guest");
    const stay = buildIsoRange(10, 3);

    const responses = await Promise.all([
      book(guest, propertyId, stay),
      book(guest, propertyId, stay),
    ]);

    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.booking.count({ where: { propertyId } })).toBe(1);
  });

  it("concurrent bookings over a confirmed stay are all rejected with 409", async () => {
    const host = await registerUser("host");
    const propertyId = await createVillaFor(host);
    const [guestA, guestB, holder] = await Promise.all([
      registerUser("guest-a"),
      registerUser("guest-b"),
      registerUser("holder"),
    ]);
    const stay = buildIsoRange(10, 3);
    await prisma.booking.create({
      data: {
        propertyId,
        userId: holder.id,
        checkIn: new Date(stay.checkIn),
        checkOut: new Date(stay.checkOut),
        guests: 2,
        totalPrice: 300,
        status: "CONFIRMED",
      },
    });

    const responses = await Promise.all([
      book(guestA, propertyId, stay),
      book(guestB, propertyId, stay),
    ]);

    expect(responses.map((r) => r.status)).toEqual([409, 409]);
    expect(await prisma.booking.count({ where: { propertyId } })).toBe(1);
  });
});
