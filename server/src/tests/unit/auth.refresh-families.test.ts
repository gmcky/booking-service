import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import crypto, { createHash } from "crypto";

vi.mock("../../shared/lib/prisma.js", () => ({
  prisma: mockDeep<PrismaClient>(),
}));

vi.mock("../../shared/lib/cache.js", () => ({
  cacheClient: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn(),
    incr: vi.fn(),
    expire: vi.fn(),
    del: vi.fn().mockResolvedValue(1),
    ttl: vi.fn(),
  },
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  cacheDel: vi.fn(),
  cacheInvalidateNamespace: vi.fn(),
  cacheGetNamespaceVersion: vi.fn().mockResolvedValue("0"),
  hashKey: vi.fn(() => "hash"),
}));

vi.mock("../../shared/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../shared/queues/email.queue.js", () => ({
  emailQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("../../config/env.js", () => ({
  env: {
    JWT_ACCESS_SECRET: "test-access-secret-32-chars-long!!",
    JWT_REFRESH_SECRET: "test-refresh-secret-32-chars-long!",
    JWT_ACCESS_EXPIRES_IN: "15m",
    JWT_REFRESH_EXPIRES_IN: "7d",
    LOGIN_MAX_ATTEMPTS: 5,
    LOGIN_LOCKOUT_MINUTES: 15,
    CLIENT_URL: "http://localhost:3001",
    EMAIL_FROM: "noreply@booking-service.local",
  },
}));

vi.mock("bcrypt", () => ({
  default: {
    hash: vi.fn().mockResolvedValue("hashed"),
    compare: vi.fn().mockResolvedValue(true),
  },
}));

vi.mock("jose", () => {
  class MockSignJWT {
    setProtectedHeader() {
      return this;
    }
    setJti() {
      return this;
    }
    setIssuedAt() {
      return this;
    }
    setIssuer() {
      return this;
    }
    setAudience() {
      return this;
    }
    setNotBefore() {
      return this;
    }
    setExpirationTime() {
      return this;
    }
    async sign() {
      return "mock-jwt-token";
    }
  }
  return {
    SignJWT: MockSignJWT,
    jwtVerify: vi.fn(),
    createRemoteJWKSet: vi.fn(() => "mock-jwks"),
  };
});

vi.mock("../../modules/auth/auth.cache.js", () => ({
  getCachedAuthUser: vi.fn().mockResolvedValue(null),
  setCachedAuthUser: vi.fn().mockResolvedValue(undefined),
}));

import { jwtVerify } from "jose";
import { prisma } from "../../shared/lib/prisma.js";
import { logger } from "../../shared/lib/logger.js";
import { AuthService } from "../../modules/auth/auth.service.js";

const mockPrisma = prisma as unknown as DeepMockProxy<PrismaClient>;
const mockJwtVerify = jwtVerify as unknown as ReturnType<typeof vi.fn>;

const PRESENTED_TOKEN = "presented-refresh-token";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "row-1",
    jti: "jti-1",
    userId: "user-1",
    familyId: "family-1",
    tokenHash: sha256(PRESENTED_TOKEN),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    revokedAt: null as Date | null,
    replacedByJti: null as string | null,
    user: {
      id: "user-1",
      email: "user@test.com",
      firstName: "Test",
      lastName: "User",
      role: "USER",
      avatarUrl: null,
      emailVerifiedAt: null,
      isDeleted: false,
      isSuspended: false,
    },
    ...overrides,
  };
}

function ago(ms: number): Date {
  return new Date(Date.now() - ms);
}

function mockRow(row: ReturnType<typeof makeRow> | null) {
  mockPrisma.refreshToken.findUnique.mockResolvedValue(row as never);
}

function expectNoRevocation() {
  expect(mockPrisma.refreshToken.updateMany).not.toHaveBeenCalled();
  expect(mockPrisma.refreshToken.update).not.toHaveBeenCalled();
  expect(mockPrisma.refreshToken.delete).not.toHaveBeenCalled();
  expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
}

describe("AuthService refresh token families", () => {
  beforeEach(() => {
    mockReset(mockPrisma);
    vi.clearAllMocks();
    mockJwtVerify.mockResolvedValue({ payload: { jti: "jti-1", userId: "user-1" } });
    mockPrisma.$transaction.mockImplementation(async (arg: unknown) =>
      typeof arg === "function" ? arg(mockPrisma) : Promise.all(arg as unknown[]),
    );
    mockPrisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.refreshToken.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.refreshToken.create.mockResolvedValue({} as never);
  });

  describe("refresh", () => {
    it("rotates in one transaction, keeping the family and linking the old row", async () => {
      mockRow(makeRow());

      const result = await AuthService.refreshToken(PRESENTED_TOKEN);

      expect(result.refreshToken).toBe("mock-jwt-token");
      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: "row-1", revokedAt: null },
        data: { revokedAt: expect.any(Date), replacedByJti: expect.any(String) },
      });
      const created = mockPrisma.refreshToken.create.mock.calls[0]![0].data;
      const updated = mockPrisma.refreshToken.updateMany.mock.calls[0]![0].data;
      expect(created.familyId).toBe("family-1");
      expect(created.jti).toBe(updated.replacedByJti);
      expect(mockPrisma.refreshToken.delete).not.toHaveBeenCalled();
    });

    it("answers REFRESH_RACE when a concurrent request already claimed the row", async () => {
      mockRow(makeRow());
      mockPrisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(AuthService.refreshToken(PRESENTED_TOKEN)).rejects.toMatchObject({
        statusCode: 401,
        code: "REFRESH_RACE",
      });
      expect(mockPrisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it("4a: revoked seconds ago with a successor is a race, revokes nothing", async () => {
      mockRow(makeRow({ revokedAt: ago(2_000), replacedByJti: "jti-2" }));

      await expect(AuthService.refreshToken(PRESENTED_TOKEN)).rejects.toMatchObject({
        statusCode: 401,
        code: "REFRESH_RACE",
      });
      expectNoRevocation();
      expect(mockPrisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it("4b: revoked outside the window is reuse, revokes only that family", async () => {
      mockRow(makeRow({ revokedAt: ago(60_000), replacedByJti: "jti-2" }));

      const error = await AuthService.refreshToken(PRESENTED_TOKEN).catch((e) => e);

      expect(error).toMatchObject({ statusCode: 401, message: "Invalid refresh token" });
      expect(error.code).toBeUndefined();
      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { familyId: "family-1", revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    });

    it("4b: a recent revocation without a successor is reuse, not a race", async () => {
      mockRow(makeRow({ revokedAt: ago(1_000), replacedByJti: null }));

      await expect(AuthService.refreshToken(PRESENTED_TOKEN)).rejects.toMatchObject({
        statusCode: 401,
        message: "Invalid refresh token",
      });
      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { familyId: "family-1", revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it("5: a jti with no row is a plain 401 and revokes nothing", async () => {
      mockRow(null);

      const error = await AuthService.refreshToken(PRESENTED_TOKEN).catch((e) => e);

      expect(error).toMatchObject({ statusCode: 401, message: "Invalid refresh token" });
      expect(error.code).toBeUndefined();
      expectNoRevocation();
    });

    it("compares hashes with timingSafeEqual and revokes the family on mismatch", async () => {
      const spy = vi.spyOn(crypto, "timingSafeEqual");
      mockRow(makeRow({ tokenHash: sha256("some-other-token") }));

      await expect(AuthService.refreshToken(PRESENTED_TOKEN)).rejects.toMatchObject({
        statusCode: 401,
      });

      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { familyId: "family-1", revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(mockPrisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it("treats a stored hash of different length as a mismatch instead of throwing", async () => {
      mockRow(makeRow({ tokenHash: "short" }));

      await expect(AuthService.refreshToken(PRESENTED_TOKEN)).rejects.toMatchObject({
        statusCode: 401,
        message: "Invalid refresh token",
      });
    });
  });

  describe("logout", () => {
    it("6: marks the row revoked instead of deleting it", async () => {
      mockRow(makeRow());

      await AuthService.logout(PRESENTED_TOKEN);

      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: "row-1", revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(mockPrisma.refreshToken.delete).not.toHaveBeenCalled();
    });

    it("6: an unknown jti is a silent no-op", async () => {
      mockRow(null);

      await expect(AuthService.logout(PRESENTED_TOKEN)).resolves.toBeUndefined();
      expectNoRevocation();
    });
  });

  describe("session issuance", () => {
    it("starts a fresh family and caps only non-revoked sessions", async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: "user-1",
        email: "user@test.com",
        passwordHash: "hashed",
        hasPassword: true,
        firstName: "Test",
        lastName: "User",
        role: "USER",
        avatarUrl: null,
        emailVerifiedAt: null,
        isDeleted: false,
        isSuspended: false,
      } as never);
      mockPrisma.refreshToken.findMany.mockResolvedValue([]);

      await AuthService.login({ email: "user@test.com", password: "Correct!Pass1" });

      const created = mockPrisma.refreshToken.create.mock.calls[0]![0].data;
      expect(created.familyId).toEqual(expect.any(String));
      expect(created.familyId).not.toBe(created.jti);
      expect(mockPrisma.refreshToken.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: "user-1", revokedAt: null },
          skip: 5,
        }),
      );
    });
  });
});
