import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response, NextFunction } from "express";

const verifyAccessToken = vi.hoisted(() => vi.fn());

vi.mock("../../modules/auth/auth.service.js", () => ({
  AuthService: { verifyAccessToken },
}));

import { authenticate, authorize, optionalAuth } from "../../shared/middlewares/auth.js";
import { AppError } from "../../shared/middlewares/error.handler.js";

function makeReq(authorization?: string, user?: Request["user"]): Request {
  return {
    headers: { authorization },
    method: "GET",
    path: "/x",
    ip: "127.0.0.1",
    user,
  } as Request;
}

function makeRes() {
  return { setHeader: vi.fn() } as unknown as Response & { setHeader: ReturnType<typeof vi.fn> };
}

function nextError(next: NextFunction): AppError {
  const arg = (next as ReturnType<typeof vi.fn>).mock.calls[0]![0];
  expect(arg).toBeInstanceOf(AppError);
  return arg as AppError;
}

beforeEach(() => {
  verifyAccessToken.mockReset();
});

describe("authenticate", () => {
  it("answers 401 when the Authorization header is missing", async () => {
    const next = vi.fn() as NextFunction;

    await authenticate(makeReq(undefined), makeRes(), next);

    expect(nextError(next).statusCode).toBe(401);
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });

  it.each(["Basic abc", "bearer abc", "Token abc", "Bearer"])(
    "answers 401 for the non-Bearer header %j without verifying anything",
    async (header) => {
      const next = vi.fn() as NextFunction;

      await authenticate(makeReq(header), makeRes(), next);

      expect(nextError(next).statusCode).toBe(401);
      expect(verifyAccessToken).not.toHaveBeenCalled();
    },
  );

  it("forwards the verification failure and leaves req.user unset", async () => {
    verifyAccessToken.mockRejectedValue(new AppError(401, "Token expired"));
    const req = makeReq("Bearer stale");
    const next = vi.fn() as NextFunction;

    await authenticate(req, makeRes(), next);

    const error = nextError(next);
    expect(error.statusCode).toBe(401);
    expect(error.message).toBe("Token expired");
    expect(req.user).toBeUndefined();
  });

  it("strips the Bearer prefix, attaches the user and calls next() bare", async () => {
    const user = { id: "u1", email: "u@test.dev", role: "USER" };
    verifyAccessToken.mockResolvedValue(user);
    const req = makeReq("Bearer abc.def.ghi");
    const next = vi.fn() as NextFunction;

    await authenticate(req, makeRes(), next);

    expect(verifyAccessToken).toHaveBeenCalledWith("abc.def.ghi");
    expect(req.user).toEqual(user);
    expect(next).toHaveBeenCalledWith();
  });
});

describe("authorize", () => {
  const user = (role: string) => ({ id: "u1", email: "u@test.dev", role });

  it("answers 401 when no user was attached upstream", () => {
    const next = vi.fn() as NextFunction;

    authorize("ADMIN")(makeReq(), makeRes(), next);

    expect(nextError(next).statusCode).toBe(401);
  });

  it("answers 403 when the role is not allowed", () => {
    const next = vi.fn() as NextFunction;

    authorize("ADMIN")(makeReq(undefined, user("USER")), makeRes(), next);

    expect(nextError(next).statusCode).toBe(403);
  });

  it("answers 403 for every role when no role is allowed", () => {
    const next = vi.fn() as NextFunction;

    authorize()(makeReq(undefined, user("ADMIN")), makeRes(), next);

    expect(nextError(next).statusCode).toBe(403);
  });

  it("matches roles exactly, case included", () => {
    const next = vi.fn() as NextFunction;

    authorize("ADMIN")(makeReq(undefined, user("admin")), makeRes(), next);

    expect(nextError(next).statusCode).toBe(403);
  });

  it("passes when the role is one of several allowed", () => {
    const next = vi.fn() as NextFunction;

    authorize("USER", "ADMIN")(makeReq(undefined, user("USER")), makeRes(), next);

    expect(next).toHaveBeenCalledWith();
  });
});

describe("optionalAuth", () => {
  it("continues anonymously when no token is sent", async () => {
    const req = makeReq(undefined);
    const res = makeRes();
    const next = vi.fn() as NextFunction;

    await optionalAuth(req, res, next);

    expect(req.user).toBeUndefined();
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it("attaches the user when the token verifies", async () => {
    const user = { id: "u1", email: "u@test.dev", role: "USER" };
    verifyAccessToken.mockResolvedValue(user);
    const req = makeReq("Bearer good");
    const next = vi.fn() as NextFunction;

    await optionalAuth(req, makeRes(), next);

    expect(req.user).toEqual(user);
    expect(next).toHaveBeenCalledWith();
  });

  it("downgrades a rejected token to anonymous and flags it in a header", async () => {
    verifyAccessToken.mockRejectedValue(new AppError(401, "Invalid token"));
    const req = makeReq("Bearer bad");
    const res = makeRes();
    const next = vi.fn() as NextFunction;

    await optionalAuth(req, res, next);

    expect(req.user).toBeUndefined();
    expect(res.setHeader).toHaveBeenCalledWith("X-Auth-Warning", "token-invalid");
    expect(next).toHaveBeenCalledWith();
  });
});
