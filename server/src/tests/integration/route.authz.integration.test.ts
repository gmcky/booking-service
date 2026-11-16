import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express, { type Application } from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { SignJWT } from "jose";
import type { PrismaClient } from "@prisma/client";
import { markEmailVerified } from "./verify-email.helper.js";

const testDoubles = vi.hoisted(() => ({
  emailQueueAdd: vi.fn().mockResolvedValue(undefined),
  imageQueueAdd: vi.fn().mockResolvedValue(undefined),
  cleanupQueueAdd: vi.fn().mockResolvedValue(undefined),
  geocodeQueueAdd: vi.fn().mockResolvedValue(undefined),
  enqueuePayout: vi.fn().mockResolvedValue({ jobId: "job-1" }),
  stripePaymentIntentsCreate: vi.fn(),
  stripePaymentIntentsCancel: vi.fn(),
  stripeRefundsCreate: vi.fn(),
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
vi.mock("../../shared/queues/geocode.queue.js", () => ({
  geocodeQueue: { add: testDoubles.geocodeQueueAdd },
}));
vi.mock("../../shared/queues/payout.queue.js", () => ({
  enqueueManualPayoutLifecycleJob: testDoubles.enqueuePayout,
}));
vi.mock("../../shared/lib/stripe.js", () => ({
  stripe: {
    paymentIntents: {
      create: testDoubles.stripePaymentIntentsCreate,
      cancel: testDoubles.stripePaymentIntentsCancel,
    },
    refunds: { create: testDoubles.stripeRefundsCreate },
    webhooks: { constructEvent: vi.fn() },
  },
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

type Actor = { id: string; accessToken: string };
type Method = "get" | "post" | "patch" | "put" | "delete";

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

let app: Application;
let prisma: PrismaClient;

let host: Actor;
let guest: Actor;
let stranger: Actor;
let admin: Actor;

let propertyId: string;
let inactivePropertyId: string;
let confirmedBookingId: string;
let pendingBookingId: string;
let completedBookingId: string;
let paymentId: string;
let reviewId: string;

async function registerUser(label: string): Promise<Actor> {
  const email = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@test.dev`;
  const res = await request(app).post("/api/v1/auth/register").send({
    email,
    password: "Str0ng!Pass_2026#",
    firstName: label,
    lastName: "Authz",
  });
  expect(res.status).toBe(201);
  const id = res.body.user.id as string;
  await markEmailVerified(prisma, id);
  return { id, accessToken: res.body.accessToken as string };
}

function call(method: Method, path: string, token?: string, body?: object) {
  let req = request(app)[method](`/api/v1${path}`);
  if (token) req = req.set("Authorization", `Bearer ${token}`);
  return body ? req.send(body) : req;
}

const future = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

// Every row the cross-user attempts target. updatedAt is part of each row, so a
// write that changes nothing visible still shows up in the comparison.
async function snapshotState() {
  const [users, properties, bookings, payments, reviews, favorites, requests] = await Promise.all([
    prisma.user.findMany({ orderBy: { id: "asc" } }),
    prisma.property.findMany({ orderBy: { id: "asc" } }),
    prisma.booking.findMany({ orderBy: { id: "asc" } }),
    prisma.payment.findMany({ orderBy: { id: "asc" } }),
    prisma.review.findMany({ orderBy: { id: "asc" } }),
    prisma.favorite.findMany({ orderBy: { id: "asc" } }),
    prisma.hostCancellationRequest.findMany({ orderBy: { id: "asc" } }),
  ]);
  return JSON.stringify({ users, properties, bookings, payments, reviews, favorites, requests });
}

// Registers hooks that fail the block when any test in it wrote to the rows the
// attempts target. The baseline is taken per block because earlier blocks
// legitimately create users.
function expectNoWrites() {
  let baseline: string;
  beforeAll(async () => {
    baseline = await snapshotState();
  });
  afterEach(async () => {
    expect(await snapshotState()).toBe(baseline);
  });
}

describe("Route authorization integration", () => {
  beforeAll(async () => {
    const [
      { authRouter },
      { userRouter },
      { propertyRouter },
      { bookingRouter },
      { paymentRouter },
      { reviewRouter },
      { favoriteRouter },
      { adminRouter },
      { errorHandler },
      { prisma: prismaClient },
    ] = await Promise.all([
      import("../../modules/auth/auth.routes.js"),
      import("../../modules/users/user.routes.js"),
      import("../../modules/properties/property.routes.js"),
      import("../../modules/bookings/booking.routes.js"),
      import("../../modules/payments/payment.routes.js"),
      import("../../modules/reviews/review.routes.js"),
      import("../../modules/favorites/favorite.routes.js"),
      import("../../modules/admin/admin.routes.js"),
      import("../../shared/middlewares/error.handler.js"),
      import("../../shared/lib/prisma.js"),
    ]);

    prisma = prismaClient;

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api/v1/auth", authRouter);
    app.use("/api/v1/users", userRouter);
    app.use("/api/v1/properties", propertyRouter);
    app.use("/api/v1/bookings", bookingRouter);
    app.use("/api/v1/payments", paymentRouter);
    app.use("/api/v1/reviews", reviewRouter);
    app.use("/api/v1/favorites", favoriteRouter);
    app.use("/api/v1/admin", adminRouter);
    app.use(errorHandler);

    host = await registerUser("host");
    guest = await registerUser("guest");
    stranger = await registerUser("stranger");
    admin = await registerUser("admin");
    await prisma.user.update({ where: { id: admin.id }, data: { role: "ADMIN" } });

    const propertyData = {
      ownerId: host.id,
      description: "A spacious and stylish place with fast Wi-Fi and parking.",
      type: "APARTMENT" as const,
      city: "Kyiv",
      country: "Ukraine",
      street: "Khreshchatyk street",
      houseNumber: "10",
      pricePerNight: 100,
      maxGuests: 4,
    };
    propertyId = (await prisma.property.create({ data: { ...propertyData, title: "Active flat" } }))
      .id;
    inactivePropertyId = (
      await prisma.property.create({
        data: { ...propertyData, title: "Hidden flat", isActive: false },
      })
    ).id;

    const stay = (fromDays: number, nights: number) => ({
      propertyId,
      userId: guest.id,
      checkIn: future(fromDays),
      checkOut: future(fromDays + nights),
      guests: 2,
      totalPrice: 100 * nights,
    });

    confirmedBookingId = (
      await prisma.booking.create({
        data: { ...stay(20, 3), status: "CONFIRMED", payoutStatus: "READY" },
      })
    ).id;
    pendingBookingId = (
      await prisma.booking.create({ data: { ...stay(40, 2), status: "PENDING" } })
    ).id;
    completedBookingId = (
      await prisma.booking.create({
        data: {
          ...stay(-10, 3),
          status: "COMPLETED",
          checkIn: future(-10),
          checkOut: future(-7),
        },
      })
    ).id;

    paymentId = (
      await prisma.payment.create({
        data: {
          bookingId: confirmedBookingId,
          amount: 300,
          provider: "STRIPE",
          status: "SUCCESS",
          transactionId: "pi_authz_test",
        },
      })
    ).id;

    reviewId = (
      await prisma.review.create({
        data: {
          bookingId: completedBookingId,
          userId: guest.id,
          propertyId,
          rating: 4,
          comment: "Lovely place, would stay again.",
        },
      })
    ).id;
  });

  describe("anonymous callers", () => {
    const protectedRoutes: Array<[Method, string]> = [
      ["post", "/auth/resend-verification"],

      ["get", "/users/me"],
      ["get", "/users/me/stats"],
      ["patch", "/users/me"],
      ["delete", "/users/me/avatar"],
      ["delete", "/users/me"],
      ["post", "/users/me/change-password"],
      ["post", "/users/me/email/request-change"],
      ["post", "/users/me/email/confirm-change"],
      ["get", "/users"],
      ["patch", `/users/${UNKNOWN_ID}/suspend`],
      ["patch", `/users/${UNKNOWN_ID}/restore`],

      ["get", "/properties/my"],
      ["get", "/properties/address-suggest?q=kyiv"],
      ["post", "/properties/images"],
      ["post", "/properties"],
      ["patch", `/properties/${UNKNOWN_ID}`],
      ["delete", `/properties/${UNKNOWN_ID}`],
      ["post", `/properties/${UNKNOWN_ID}/activate`],
      ["post", `/properties/${UNKNOWN_ID}/deactivate`],

      ["get", "/bookings"],
      ["get", "/bookings/host"],
      ["get", `/bookings/${UNKNOWN_ID}`],
      ["get", `/bookings/${UNKNOWN_ID}/host-view`],
      ["post", `/bookings/${UNKNOWN_ID}/host-cancel-request`],
      ["post", `/bookings/${UNKNOWN_ID}/host-decline`],
      ["post", "/bookings"],
      ["patch", `/bookings/${UNKNOWN_ID}/status`],
      ["patch", `/bookings/${UNKNOWN_ID}/dates`],
      ["post", `/bookings/${UNKNOWN_ID}/early-checkout`],
      ["delete", `/bookings/${UNKNOWN_ID}`],

      ["post", "/payments/intent"],
      ["post", "/payments/payout-lifecycle/run-now"],
      ["get", `/payments/${UNKNOWN_ID}`],
      ["post", `/payments/${UNKNOWN_ID}/refund`],
      ["post", `/payments/${UNKNOWN_ID}/refund/approve`],
      ["post", `/payments/${UNKNOWN_ID}/refund/reject`],

      ["post", "/reviews"],
      ["patch", `/reviews/${UNKNOWN_ID}`],
      ["patch", `/reviews/${UNKNOWN_ID}/reply`],
      ["post", `/reviews/${UNKNOWN_ID}/report`],
      ["delete", `/reviews/${UNKNOWN_ID}`],

      ["get", "/favorites"],
      ["get", "/favorites/ids"],
      ["post", `/favorites/${UNKNOWN_ID}`],
      ["delete", `/favorites/${UNKNOWN_ID}`],

      ["get", "/admin/host-cancellations"],
      ["post", `/admin/host-cancellations/${UNKNOWN_ID}/approve`],
      ["post", `/admin/host-cancellations/${UNKNOWN_ID}/reject`],
      ["get", "/admin/settings"],
      ["patch", "/admin/settings"],
    ];

    it.each(protectedRoutes)("%s %s answers 401 without a token", async (method, path) => {
      const res = await call(method, path);
      expect(res.status).toBe(401);
    });

    it("rejects a non-Bearer Authorization scheme", async () => {
      const res = await request(app)
        .get("/api/v1/users/me")
        .set("Authorization", `Basic ${Buffer.from("a:b").toString("base64")}`);
      expect(res.status).toBe(401);
    });

    it("rejects a garbage Bearer token", async () => {
      const res = await call("get", "/users/me", "not-a-jwt");
      expect(res.status).toBe(401);
    });

    it("rejects a refresh without a refresh cookie", async () => {
      const res = await request(app).post("/api/v1/auth/refresh");
      expect(res.status).toBe(401);
    });

    it("serves the public read endpoints without a token", async () => {
      const paths = [
        "/properties",
        "/properties/locations",
        `/properties/${propertyId}`,
        `/reviews/property/${propertyId}`,
        `/reviews/property/${propertyId}/stats`,
        `/users/${host.id}`,
        `/bookings/${propertyId}/blocked-dates`,
      ];
      for (const path of paths) {
        const res = await call("get", path);
        expect(res.status, path).toBe(200);
      }
    });
  });

  describe("forged and stale credentials", () => {
    const forge = (secret: string, claims: Record<string, unknown>) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer("booking-service")
        .setAudience("booking-api")
        .setIssuedAt()
        .setExpirationTime("15m")
        .sign(new TextEncoder().encode(secret));

    it("rejects an admin token signed with the wrong secret", async () => {
      const token = await forge("some-other-secret-0123456789abcdef-xx", {
        userId: admin.id,
        email: "admin@test.dev",
        role: "ADMIN",
      });
      const res = await call("get", "/admin/settings", token);
      expect(res.status).toBe(401);
    });

    it("rejects an unsigned (alg none) token", async () => {
      const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const token = `${b64({ alg: "none", typ: "JWT" })}.${b64({
        userId: admin.id,
        email: "admin@test.dev",
        role: "ADMIN",
        iss: "booking-service",
        aud: "booking-api",
        exp: Math.floor(Date.now() / 1000) + 600,
      })}.`;
      const res = await call("get", "/admin/settings", token);
      expect(res.status).toBe(401);
    });

    it("rejects a correctly signed token for the wrong audience", async () => {
      const token = await new SignJWT({ userId: guest.id, email: "g@test.dev", role: "USER" })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer("booking-service")
        .setAudience("someone-else")
        .setExpirationTime("15m")
        .sign(new TextEncoder().encode(process.env.JWT_ACCESS_SECRET!));
      const res = await call("get", "/users/me", token);
      expect(res.status).toBe(401);
    });

    it("rejects a refresh token presented as an access token", async () => {
      const res = await request(app).post("/api/v1/auth/login").send({
        email: "nobody@test.dev",
        password: "Str0ng!Pass_2026#",
      });
      expect(res.status).not.toBe(200);

      const token = await new SignJWT({ userId: guest.id })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer("booking-service")
        .setAudience("booking-api")
        .setJti("fake-jti")
        .setExpirationTime("7d")
        .sign(new TextEncoder().encode(process.env.JWT_REFRESH_SECRET!));
      const out = await call("get", "/users/me", token);
      expect(out.status).toBe(401);
    });

    it("stops honouring the token of a suspended user", async () => {
      const victim = await registerUser("suspended");
      expect((await call("get", "/users/me", victim.accessToken)).status).toBe(200);

      await prisma.user.update({ where: { id: victim.id }, data: { isSuspended: true } });

      expect((await call("get", "/users/me", victim.accessToken)).status).toBe(401);
    });

    it("stops honouring the token of a deleted user", async () => {
      const victim = await registerUser("deleted");
      await prisma.user.update({
        where: { id: victim.id },
        data: { isDeleted: true, deletedAt: new Date() },
      });

      expect((await call("get", "/users/me", victim.accessToken)).status).toBe(401);
    });

    it("takes the role from the database, not from the token claim", async () => {
      const demoted = await registerUser("demoted");
      await prisma.user.update({ where: { id: demoted.id }, data: { role: "ADMIN" } });
      expect((await call("get", "/admin/settings", demoted.accessToken)).status).toBe(200);

      await prisma.user.update({ where: { id: demoted.id }, data: { role: "USER" } });
      expect((await call("get", "/admin/settings", demoted.accessToken)).status).toBe(403);
    });
  });

  describe("regular user on admin routes", () => {
    expectNoWrites();

    const adminRoutes: Array<[Method, string, object?]> = [
      ["get", "/admin/host-cancellations"],
      ["post", `/admin/host-cancellations/${UNKNOWN_ID}/approve`],
      ["post", `/admin/host-cancellations/${UNKNOWN_ID}/reject`, { reason: "No reason given" }],
      ["get", "/admin/settings"],
      ["patch", "/admin/settings", { hostCancelAutoApproveEnabled: false }],
      ["get", "/users"],
      ["patch", `/users/${"{target}"}/suspend`],
      ["patch", `/users/${"{target}"}/restore`],
      ["post", "/payments/payout-lifecycle/run-now"],
      ["post", `/payments/${"{payment}"}/refund/approve`],
      ["post", `/payments/${"{payment}"}/refund/reject`, { reason: "Not today" }],
    ];

    const resolve = (path: string) =>
      path.replace("{target}", host.id).replace("{payment}", paymentId);

    it.each(adminRoutes)("%s %s answers 403 for a USER", async (method, path, body) => {
      const res = await call(method, resolve(path), stranger.accessToken, body);
      expect(res.status).toBe(403);
    });

    it("keeps the payout job queue untouched", async () => {
      await call("post", "/payments/payout-lifecycle/run-now", guest.accessToken);
      expect(testDoubles.enqueuePayout).not.toHaveBeenCalled();
    });

    it("lets the same routes through for an ADMIN (positive control)", async () => {
      expect((await call("get", "/admin/settings", admin.accessToken)).status).toBe(200);
      expect((await call("get", "/admin/host-cancellations", admin.accessToken)).status).toBe(200);
      expect((await call("get", "/users", admin.accessToken)).status).toBe(200);
    });
  });

  describe("privilege escalation through payloads", () => {
    it("ignores a role field on registration", async () => {
      const email = `escalate-${Date.now()}@test.dev`;
      await request(app).post("/api/v1/auth/register").send({
        email,
        password: "Str0ng!Pass_2026#",
        firstName: "Eve",
        lastName: "Escalate",
        role: "ADMIN",
      });

      const created = await prisma.user.findUnique({ where: { email } });
      expect(created?.role ?? "USER").toBe("USER");
    });

    it("ignores a role field on profile update", async () => {
      const res = await call("patch", "/users/me", stranger.accessToken, {
        firstName: "Stranger",
        role: "ADMIN",
      });
      expect([200, 400]).toContain(res.status);

      const after = await prisma.user.findUniqueOrThrow({ where: { id: stranger.id } });
      expect(after.role).toBe("USER");
      expect((await call("get", "/admin/settings", stranger.accessToken)).status).toBe(403);
    });
  });

  describe("cross-user access to bookings", () => {
    expectNoWrites();

    const hostCancelBody = { reason: "Pipes burst, cannot host this stay." };
    const datesBody = () => ({
      checkIn: future(60).toISOString(),
      checkOut: future(63).toISOString(),
    });

    it("lets neither a stranger nor a host-less user read the guest's booking", async () => {
      const res = await call("get", `/bookings/${confirmedBookingId}`, stranger.accessToken);
      expect(res.status).toBe(403);
    });

    it("hides the guest's booking from a stranger's lists", async () => {
      const mine = await call("get", "/bookings", stranger.accessToken);
      expect(mine.status).toBe(200);
      expect(JSON.stringify(mine.body)).not.toContain(confirmedBookingId);

      const hosted = await call("get", "/bookings/host", stranger.accessToken);
      expect(hosted.status).toBe(200);
      expect(JSON.stringify(hosted.body)).not.toContain(confirmedBookingId);
    });

    it("refuses the host view to a stranger and to the guest", async () => {
      for (const actor of [stranger, guest]) {
        const res = await call(
          "get",
          `/bookings/${confirmedBookingId}/host-view`,
          actor.accessToken,
        );
        expect(res.status).toBe(403);
      }
    });

    it("refuses a status change from a stranger", async () => {
      const res = await call(
        "patch",
        `/bookings/${pendingBookingId}/status`,
        stranger.accessToken,
        {
          status: "CONFIRMED",
        },
      );
      expect(res.status).toBe(403);
    });

    it("refuses a reschedule from a stranger and from the host", async () => {
      for (const actor of [stranger, host]) {
        const res = await call(
          "patch",
          `/bookings/${confirmedBookingId}/dates`,
          actor.accessToken,
          datesBody(),
        );
        expect(res.status).toBe(403);
      }
    });

    it("refuses an early checkout from a stranger", async () => {
      const res = await call(
        "post",
        `/bookings/${confirmedBookingId}/early-checkout`,
        stranger.accessToken,
      );
      expect(res.status).toBe(403);
    });

    it("refuses to cancel the guest's booking for a stranger", async () => {
      const res = await call("delete", `/bookings/${confirmedBookingId}`, stranger.accessToken);
      expect(res.status).toBe(403);
    });

    it("refuses a host cancellation request from a stranger and from the guest", async () => {
      for (const actor of [stranger, guest]) {
        const res = await call(
          "post",
          `/bookings/${confirmedBookingId}/host-cancel-request`,
          actor.accessToken,
          hostCancelBody,
        );
        expect(res.status).toBe(403);
      }
    });

    it("refuses to decline a pending stay for a stranger and for the guest", async () => {
      for (const actor of [stranger, guest]) {
        const res = await call(
          "post",
          `/bookings/${pendingBookingId}/host-decline`,
          actor.accessToken,
        );
        expect(res.status).toBe(403);
      }
    });

    it("lets the right actors through (positive control)", async () => {
      expect((await call("get", `/bookings/${confirmedBookingId}`, guest.accessToken)).status).toBe(
        200,
      );
      expect((await call("get", `/bookings/${confirmedBookingId}`, host.accessToken)).status).toBe(
        200,
      );
      expect(
        (await call("get", `/bookings/${confirmedBookingId}/host-view`, host.accessToken)).status,
      ).toBe(200);
    });
  });

  describe("cross-user access to payments", () => {
    expectNoWrites();
    afterEach(() => {
      expect(testDoubles.stripePaymentIntentsCreate).not.toHaveBeenCalled();
      expect(testDoubles.stripeRefundsCreate).not.toHaveBeenCalled();
    });

    it("refuses to show a payment to a stranger and to the host", async () => {
      for (const actor of [stranger, host]) {
        const res = await call("get", `/payments/${paymentId}`, actor.accessToken);
        expect(res.status).toBe(403);
      }
    });

    it("refuses a refund request from a stranger and from the host", async () => {
      for (const actor of [stranger, host]) {
        const res = await call("post", `/payments/${paymentId}/refund`, actor.accessToken, {
          reason: "I want the money",
        });
        expect(res.status).toBe(403);
      }
    });

    it("refuses to open a payment intent on someone else's booking", async () => {
      for (const actor of [stranger, host]) {
        const res = await call("post", "/payments/intent", actor.accessToken, {
          bookingId: pendingBookingId,
        });
        expect(res.status).toBe(403);
      }
    });

    it("lets the paying guest read the payment without provider metadata (positive control)", async () => {
      const res = await call("get", `/payments/${paymentId}`, guest.accessToken);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(paymentId);
      expect(res.body).not.toHaveProperty("metadata");
    });
  });

  describe("cross-user access to properties", () => {
    expectNoWrites();

    it("refuses to edit a property for a stranger and for a guest", async () => {
      for (const actor of [stranger, guest]) {
        const res = await call("patch", `/properties/${propertyId}`, actor.accessToken, {
          title: "Hijacked listing",
        });
        expect(res.status).toBe(403);
      }
    });

    it("refuses to delete a property for a stranger", async () => {
      const res = await call("delete", `/properties/${propertyId}`, stranger.accessToken);
      expect(res.status).toBe(403);
    });

    it("refuses to activate or deactivate a property for a stranger", async () => {
      const activate = await call(
        "post",
        `/properties/${inactivePropertyId}/activate`,
        stranger.accessToken,
      );
      const deactivate = await call(
        "post",
        `/properties/${propertyId}/deactivate`,
        stranger.accessToken,
      );
      expect(activate.status).toBe(403);
      expect(deactivate.status).toBe(403);
    });

    it("hides an inactive property from anonymous callers and strangers", async () => {
      expect((await call("get", `/properties/${inactivePropertyId}`)).status).toBe(404);
      expect(
        (await call("get", `/properties/${inactivePropertyId}`, stranger.accessToken)).status,
      ).toBe(404);
    });

    it("keeps another host's listings out of /properties/my", async () => {
      const res = await call("get", "/properties/my", stranger.accessToken);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(propertyId);
    });

    it("shows the inactive property to its owner and to an admin (positive control)", async () => {
      expect(
        (await call("get", `/properties/${inactivePropertyId}`, host.accessToken)).status,
      ).toBe(200);
      expect(
        (await call("get", `/properties/${inactivePropertyId}`, admin.accessToken)).status,
      ).toBe(200);
    });
  });

  describe("cross-user access to reviews", () => {
    expectNoWrites();

    it("refuses to edit someone else's review, host included", async () => {
      for (const actor of [stranger, host]) {
        const res = await call("patch", `/reviews/${reviewId}`, actor.accessToken, {
          comment: "Rewritten by somebody else.",
        });
        expect(res.status).toBe(403);
      }
    });

    it("refuses to delete someone else's review", async () => {
      for (const actor of [stranger, host]) {
        const res = await call("delete", `/reviews/${reviewId}`, actor.accessToken);
        expect(res.status).toBe(403);
      }
    });

    it("refuses a host reply from anyone but the property owner", async () => {
      for (const actor of [stranger, guest]) {
        const res = await call("patch", `/reviews/${reviewId}/reply`, actor.accessToken, {
          text: "Thanks for staying with us.",
        });
        expect(res.status).toBe(403);
      }
    });

    it("refuses to review a stay the caller did not book", async () => {
      const res = await call("post", "/reviews", stranger.accessToken, {
        bookingId: completedBookingId,
        rating: 1,
        comment: "Never been there at all.",
      });
      expect(res.status).toBe(403);
    });
  });

  describe("cross-user access to users", () => {
    expectNoWrites();

    it("exposes only public fields on a profile lookup", async () => {
      const res = await call("get", `/users/${host.id}`, stranger.accessToken);
      expect(res.status).toBe(200);
      for (const key of ["email", "passwordHash", "role", "phoneNumber", "googleId"]) {
        expect(res.body, key).not.toHaveProperty(key);
      }
    });

    it("returns the caller's own record from /users/me, never another's", async () => {
      const res = await call("get", "/users/me", stranger.accessToken);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(stranger.id);
      expect(res.body).not.toHaveProperty("passwordHash");
    });

    it("refuses to delete an account without the caller's own password", async () => {
      const res = await call("delete", "/users/me", stranger.accessToken, {
        password: "Str0ng!Pass_2026#-wrong",
      });
      expect([400, 401]).toContain(res.status);
    });
  });

  describe("favorites are scoped to the caller", () => {
    it("neither lists nor removes another user's favorite", async () => {
      const added = await call("post", `/favorites/${propertyId}`, guest.accessToken);
      expect([200, 201]).toContain(added.status);

      const strangerIds = await call("get", "/favorites/ids", stranger.accessToken);
      expect(strangerIds.status).toBe(200);
      expect(JSON.stringify(strangerIds.body)).not.toContain(propertyId);

      const strangerList = await call("get", "/favorites", stranger.accessToken);
      expect(strangerList.status).toBe(200);
      expect(JSON.stringify(strangerList.body)).not.toContain(propertyId);

      await call("delete", `/favorites/${propertyId}`, stranger.accessToken);
      expect(await prisma.favorite.count({ where: { userId: guest.id, propertyId } })).toBe(1);

      const ownerIds = await call("get", "/favorites/ids", guest.accessToken);
      expect(JSON.stringify(ownerIds.body)).toContain(propertyId);
    });
  });
});
