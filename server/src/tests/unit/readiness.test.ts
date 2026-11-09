import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  ping: vi.fn(),
}));

vi.mock("../../shared/lib/prisma.js", () => ({
  prisma: { $queryRaw: mocks.queryRaw },
}));

vi.mock("../../shared/lib/cache.js", () => ({
  cacheClient: { ping: mocks.ping },
}));

const { createHealthRouter } = await import("../../modules/health/health.routes.js");
const { default: express } = await import("express");

function app() {
  const a = express();
  a.use(createHealthRouter());
  return a;
}

describe("GET /ready", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    mocks.ping.mockResolvedValue("PONG");
  });

  it("returns 200 when Postgres and Redis answer", async () => {
    const res = await request(app()).get("/ready");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready" });
  });

  it("returns 503 when the database query rejects", async () => {
    mocks.queryRaw.mockRejectedValue(new Error("connection refused"));

    const res = await request(app()).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.status).toBe("unavailable");
    expect(res.body.checks).toEqual({ database: "fail", redis: "ok" });
  });

  it("returns 503 when Redis rejects", async () => {
    mocks.ping.mockRejectedValue(new Error("ECONNREFUSED"));

    const res = await request(app()).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ database: "ok", redis: "fail" });
  });

  it("returns 503 when Redis hangs past the 1s timeout", async () => {
    mocks.ping.mockReturnValue(new Promise(() => {}));

    const res = await request(app()).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.checks.redis).toBe("fail");
  }, 5_000);
});
