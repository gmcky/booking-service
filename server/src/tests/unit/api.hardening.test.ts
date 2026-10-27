import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  getUserBookings: vi.fn(),
  forgotPassword: vi.fn(),
  resendVerificationEmail: vi.fn(),
  requestEmailChange: vi.fn(),
}));

// Real Redis is not available in unit tests; count hits per prefix in memory.
vi.mock("rate-limit-redis", () => ({
  RedisStore: class {
    private hits = new Map<string, number>();
    constructor(public options: { prefix: string }) {}
    init() {}
    async increment(key: string) {
      const k = `${this.options.prefix}${key}`;
      const totalHits = (this.hits.get(k) ?? 0) + 1;
      this.hits.set(k, totalHits);
      return { totalHits, resetTime: new Date(Date.now() + 60_000) };
    }
    async decrement() {}
    async resetKey() {}
  },
}));

vi.mock("../../shared/middlewares/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/middlewares/auth.js")>();
  return {
    ...actual,
    authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
      req.user = { id: "u1", role: "USER" };
      next();
    },
    requireVerifiedEmail: (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});

vi.mock("../../modules/bookings/booking.service.js", () => ({
  BookingService: { getUserBookings: mocks.getUserBookings },
}));

vi.mock("../../modules/auth/auth.service.js", () => ({
  AuthService: {
    forgotPassword: mocks.forgotPassword,
    resendVerificationEmail: mocks.resendVerificationEmail,
  },
}));

vi.mock("../../modules/users/user.service.js", () => ({
  UserService: { requestEmailChange: mocks.requestEmailChange },
}));

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
  setupExpressErrorHandler: vi.fn(),
}));

const { createApp } = await import("../../app.js");

describe("API input hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUserBookings.mockResolvedValue({ data: [], pagination: {} });
  });

  it("answers malformed JSON with 400", async () => {
    const res = await request(createApp())
      .post("/api/v1/auth/login")
      .set("Content-Type", "application/json")
      .send('{"email":');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid JSON" });
  });

  it("answers an oversized body with 413", async () => {
    const res = await request(createApp())
      .post("/api/v1/auth/login")
      .send({ email: "a@b.io", password: "x".repeat(20 * 1024) });

    expect(res.status).toBe(413);
  });

  it("rejects GET /bookings?limit=100000 with 400", async () => {
    const res = await request(createApp()).get("/api/v1/bookings?limit=100000");

    expect(res.status).toBe(400);
    expect(mocks.getUserBookings).not.toHaveBeenCalled();
  });

  it("passes validated page and limit to the service", async () => {
    await request(createApp()).get("/api/v1/bookings?page=2&limit=25").expect(200);

    expect(mocks.getUserBookings).toHaveBeenCalledWith("u1", { page: 2, limit: 25 });
  });

  it("returns a JSON 404 for paths outside the API prefix", async () => {
    const res = await request(createApp()).get("/nope");

    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/json/);
    expect(res.body).toEqual({ error: "Route not found" });
  });

  it("does not list internal routes in the API 404 body", async () => {
    const res = await request(createApp()).get("/api/v1/nope");

    expect(res.status).toBe(404);
    expect(res.body).not.toHaveProperty("availableRoutes");
  });

  it("rate-limits forgot-password to 5 per hour per IP", async () => {
    const app = createApp();
    const send = () => request(app).post("/api/v1/auth/forgot-password").send({ email: "a@b.io" });

    for (let i = 0; i < 5; i++) await send().expect(204);
    await send().expect(429);
  });

  it("rate-limits resend-verification to 5 per hour", async () => {
    const app = createApp();
    const send = () => request(app).post("/api/v1/auth/resend-verification");

    for (let i = 0; i < 5; i++) await send().expect(204);
    await send().expect(429);
  });

  it("rate-limits email change requests to 5 per hour", async () => {
    const app = createApp();
    const send = () =>
      request(app).post("/api/v1/users/me/email/request-change").send({ newEmail: "Foo@X.com" });

    for (let i = 0; i < 5; i++) await send().expect(200);
    await send().expect(429);
    expect(mocks.requestEmailChange).toHaveBeenCalledWith("u1", "foo@x.com");
  });
});
