import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Application } from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import type { PrismaClient } from "@prisma/client";

const cacheMocks = vi.hoisted(() => ({
  cacheClientGet: vi.fn().mockResolvedValue(null),
  cacheClientTtl: vi.fn().mockResolvedValue(-1),
  cacheClientIncr: vi.fn().mockResolvedValue(1),
  cacheClientExpire: vi.fn().mockResolvedValue(1),
  cacheClientDel: vi.fn().mockResolvedValue(1),
  cacheClientSet: vi.fn().mockResolvedValue("OK"),
  cacheClientScan: vi.fn().mockResolvedValue(["0", []]),
  cacheClientCall: vi.fn().mockResolvedValue([]),
  cacheGet: vi.fn().mockResolvedValue(null),
  cacheSet: vi.fn().mockResolvedValue(undefined),
  cacheDel: vi.fn().mockResolvedValue(undefined),
  cacheInvalidateNamespace: vi.fn().mockResolvedValue(undefined),
  cacheGetNamespaceVersion: vi.fn().mockResolvedValue("0"),
  hashKey: vi.fn((value: unknown) => JSON.stringify(value)),
}));

vi.mock("../../shared/lib/cache.js", () => ({
  cacheClient: {
    get: cacheMocks.cacheClientGet,
    ttl: cacheMocks.cacheClientTtl,
    incr: cacheMocks.cacheClientIncr,
    expire: cacheMocks.cacheClientExpire,
    del: cacheMocks.cacheClientDel,
    set: cacheMocks.cacheClientSet,
    scan: cacheMocks.cacheClientScan,
    call: cacheMocks.cacheClientCall,
  },
  cacheGet: cacheMocks.cacheGet,
  cacheSet: cacheMocks.cacheSet,
  cacheDel: cacheMocks.cacheDel,
  cacheInvalidateNamespace: cacheMocks.cacheInvalidateNamespace,
  cacheGetNamespaceVersion: cacheMocks.cacheGetNamespaceVersion,
  hashKey: cacheMocks.hashKey,
}));

let app: Application;
let prisma: PrismaClient;

function getCookieValue(setCookieHeader: string | string[] | undefined, name: string): string {
  const cookies = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];

  if (!cookies.length) {
    throw new Error(`Missing Set-Cookie header for ${name}`);
  }

  const rawCookie = cookies.find((cookie) => cookie.startsWith(`${name}=`));
  if (!rawCookie) {
    throw new Error(`Cookie ${name} not found in response`);
  }

  const nameValuePair = rawCookie.split(";")[0];
  if (!nameValuePair) {
    throw new Error(`Cookie ${name} is malformed`);
  }

  return nameValuePair.slice(`${name}=`.length);
}

async function registerAndGetRefreshToken() {
  const response = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `rotation-${Date.now()}@example.com`,
      password: "S3cure!Passw0rd#2026",
      firstName: "Rotation",
      lastName: "Tester",
    });

  expect(response.status).toBe(201);

  const refreshToken = getCookieValue(response.headers["set-cookie"], "refreshToken");

  return {
    userId: response.body.user.id as string,
    refreshToken,
  };
}

describe("Auth refresh token rotation integration", () => {
  beforeAll(async () => {
    const [{ authRouter }, { errorHandler }, { prisma: prismaClient }] = await Promise.all([
      import("../../modules/auth/auth.routes.js"),
      import("../../shared/middlewares/error.handler.js"),
      import("../../shared/lib/prisma.js"),
    ]);

    prisma = prismaClient;

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api/v1/auth", authRouter);
    app.use(errorHandler);
  });

  beforeEach(async () => {
    if (!prisma) return;
    await prisma.refreshToken.deleteMany();
    await prisma.user.deleteMany();
  });

  it("login -> refresh rotates the token and keeps the old row as revoked", async () => {
    const email = `login-rotation-${Date.now()}@example.com`;
    const password = "S3cure!Passw0rd#2026";

    const registerResponse = await request(app).post("/api/v1/auth/register").send({
      email,
      password,
      firstName: "Login",
      lastName: "Rotation",
    });

    expect(registerResponse.status).toBe(201);
    const userId = registerResponse.body.user.id as string;

    const loginResponse = await request(app).post("/api/v1/auth/login").send({
      email,
      password,
    });

    expect(loginResponse.status).toBe(200);
    expect(loginResponse.body.accessToken).toEqual(expect.any(String));
    const initialRefreshToken = getCookieValue(loginResponse.headers["set-cookie"], "refreshToken");

    const refreshResponse = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${initialRefreshToken}`)
      .send();

    expect(refreshResponse.status).toBe(200);
    expect(refreshResponse.body.accessToken).toEqual(expect.any(String));
    const rotatedRefreshToken = getCookieValue(
      refreshResponse.headers["set-cookie"],
      "refreshToken",
    );
    expect(rotatedRefreshToken).not.toBe(initialRefreshToken);

    // register + login are two families; the rotated one now has a revoked
    // predecessor pointing at its successor.
    const rows = await prisma.refreshToken.findMany({ where: { userId } });
    expect(rows).toHaveLength(3);
    const revoked = rows.filter((row) => row.revokedAt !== null);
    expect(revoked).toHaveLength(1);
    const successor = rows.find((row) => row.jti === revoked[0]!.replacedByJti);
    expect(successor?.familyId).toBe(revoked[0]!.familyId);
    expect(successor?.revokedAt).toBeNull();
  });

  it("returns a new refresh token on successful rotation", async () => {
    const { refreshToken: initialRefreshToken } = await registerAndGetRefreshToken();

    const refreshResponse = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${initialRefreshToken}`)
      .send();

    expect(refreshResponse.status).toBe(200);
    expect(refreshResponse.body.accessToken).toEqual(expect.any(String));

    const rotatedRefreshToken = getCookieValue(
      refreshResponse.headers["set-cookie"],
      "refreshToken",
    );

    expect(rotatedRefreshToken).toEqual(expect.any(String));
    expect(rotatedRefreshToken).not.toBe(initialRefreshToken);
  });

  it("replay inside the race window answers REFRESH_RACE and revokes nothing", async () => {
    const { userId, refreshToken: tokenA } = await registerAndGetRefreshToken();

    const rotation = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokenA}`)
      .send();
    expect(rotation.status).toBe(200);
    const tokenB = getCookieValue(rotation.headers["set-cookie"], "refreshToken");

    const replay = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokenA}`)
      .send();

    expect(replay.status).toBe(401);
    expect(replay.body).toMatchObject({ error: expect.any(String), code: "REFRESH_RACE" });
    expect(await prisma.refreshToken.count({ where: { userId, revokedAt: null } })).toBe(1);

    const stillValid = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokenB}`)
      .send();
    expect(stillValid.status).toBe(200);
  });

  it("replay after the window revokes only that family", async () => {
    const email = `family-reuse-${Date.now()}@example.com`;
    const password = "S3cure!Passw0rd#2026";

    const registerResponse = await request(app).post("/api/v1/auth/register").send({
      email,
      password,
      firstName: "Family",
      lastName: "Reuse",
    });
    expect(registerResponse.status).toBe(201);
    const userId = registerResponse.body.user.id as string;
    const tokenA = getCookieValue(registerResponse.headers["set-cookie"], "refreshToken");

    // Second device: a separate login, hence a separate family.
    const loginResponse = await request(app).post("/api/v1/auth/login").send({ email, password });
    expect(loginResponse.status).toBe(200);
    const otherDeviceToken = getCookieValue(loginResponse.headers["set-cookie"], "refreshToken");

    const rotation = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokenA}`)
      .send();
    expect(rotation.status).toBe(200);
    const tokenB = getCookieValue(rotation.headers["set-cookie"], "refreshToken");

    await prisma.refreshToken.updateMany({
      where: { userId, revokedAt: { not: null } },
      data: { revokedAt: new Date(Date.now() - 60_000) },
    });

    const replay = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokenA}`)
      .send();
    expect(replay.status).toBe(401);
    expect(replay.body).toMatchObject({ error: "Invalid refresh token" });
    expect(replay.body.code).toBeUndefined();

    const successorAfterReuse = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${tokenB}`)
      .send();
    expect(successorAfterReuse.status).toBe(401);

    const otherDevice = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `refreshToken=${otherDeviceToken}`)
      .send();
    expect(otherDevice.status).toBe(200);
  });

  it("handles concurrent refresh requests with the same token", async () => {
    const { userId, refreshToken: initialRefreshToken } = await registerAndGetRefreshToken();

    const [first, second] = await Promise.all([
      request(app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `refreshToken=${initialRefreshToken}`)
        .send(),
      request(app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `refreshToken=${initialRefreshToken}`)
        .send(),
    ]);

    const responses = [first, second];
    const winners = responses.filter((response) => response.status === 200);
    const losers = responses.filter((response) => response.status !== 200);

    // Exactly one rotation wins; the other is a race, not a reuse.
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]!.status).toBe(401);
    expect(losers[0]!.body).toMatchObject({ code: "REFRESH_RACE" });

    expect(await prisma.refreshToken.count({ where: { userId, revokedAt: null } })).toBe(1);
  });
});
