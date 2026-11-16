import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/client";
import * as Sentry from "@sentry/node";
import { MulterError } from "multer";
import { z } from "zod";
import { AppError, errorHandler } from "../../shared/middlewares/error.handler.js";

vi.mock("@sentry/node", () => ({ captureException: vi.fn() }));

function buildApp() {
  const app = express();
  app.use(express.json({ limit: "10kb" }));
  app.post("/echo", (req, res) => res.json(req.body));
  app.get("/p2034", (_req, _res, next) => {
    next(
      new PrismaClientKnownRequestError("write conflict", {
        code: "P2034",
        clientVersion: "test",
      }),
    );
  });
  app.get("/raw-conflict", (_req, _res, next) => {
    next(
      Object.assign(new Error("TransactionWriteConflict"), {
        name: "DriverAdapterError",
        cause: { kind: "TransactionWriteConflict" },
      }),
    );
  });
  app.use(errorHandler);
  return app;
}

describe("errorHandler body-parser errors", () => {
  beforeEach(() => {
    vi.mocked(Sentry.captureException).mockClear();
  });

  it("maps malformed JSON to 400 Invalid JSON without reporting", async () => {
    const res = await request(buildApp())
      .post("/echo")
      .set("Content-Type", "application/json")
      .send('{"email": ');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid JSON" });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("maps an oversized body to 413 without reporting", async () => {
    const res = await request(buildApp())
      .post("/echo")
      .send({ blob: "x".repeat(20 * 1024) });

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "Request body too large" });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

describe("errorHandler Prisma P2034", () => {
  it("answers 503 with Retry-After when a write conflict escapes a retry loop", async () => {
    const res = await request(buildApp()).get("/p2034");

    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("1");
    expect(res.body).toEqual({ error: "Service busy, please retry" });
  });

  it("answers 503 for the raw adapter conflict that never becomes a P2034", async () => {
    const res = await request(buildApp()).get("/raw-conflict");

    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("1");
    expect(res.body).toEqual({ error: "Service busy, please retry" });
  });
});

function buildThrowingApp(error: unknown) {
  const app = express();
  app.get("/boom", (_req, _res, next) => next(error));
  app.use(errorHandler);
  return app;
}

describe("errorHandler error mapping", () => {
  beforeEach(() => {
    vi.mocked(Sentry.captureException).mockClear();
  });

  it("maps an AppError to its status and message, adding code only when set", async () => {
    const plain = await request(buildThrowingApp(new AppError(403, "Nope"))).get("/boom");
    expect(plain.status).toBe(403);
    expect(plain.body).toEqual({ error: "Nope" });

    const coded = await request(
      buildThrowingApp(new AppError(403, "Verify first", true, "EMAIL_NOT_VERIFIED")),
    ).get("/boom");
    expect(coded.body).toEqual({ error: "Verify first", code: "EMAIL_NOT_VERIFIED" });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("maps a ZodError to 400 with the issues attached", async () => {
    const parsed = z.object({ email: z.string().email() }).safeParse({ email: "nope" });
    const res = await request(buildThrowingApp(parsed.error)).get("/boom");

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Validation failed");
    expect(res.body.details[0].path).toEqual(["email"]);
  });

  it("maps an oversized upload to a size message without the raw multer text", async () => {
    const res = await request(buildThrowingApp(new MulterError("LIMIT_FILE_SIZE"))).get("/boom");

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "File is too large." });
  });

  it("passes other multer messages through as 400", async () => {
    const res = await request(buildThrowingApp(new MulterError("LIMIT_UNEXPECTED_FILE"))).get(
      "/boom",
    );

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Unexpected file field");
  });

  it.each([
    ["P2002", 409, "Resource already exists"],
    ["P2025", 404, "Resource not found"],
  ])("maps Prisma %s to %i", async (code, status, message) => {
    const error = new PrismaClientKnownRequestError("db", { code, clientVersion: "test" });
    const res = await request(buildThrowingApp(error)).get("/boom");

    expect(res.status).toBe(status);
    expect(res.body).toEqual({ error: message });
  });

  it("treats an unmapped Prisma code as an internal error and reports it", async () => {
    const error = new PrismaClientKnownRequestError("db", { code: "P2003", clientVersion: "test" });
    const res = await request(buildThrowingApp(error)).get("/boom");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
    expect(Sentry.captureException).toHaveBeenCalledWith(error);
  });

  it("hides the message and stack of an unexpected error and reports it", async () => {
    const error = new Error("connection string postgres://secret@db leaked");
    const res = await request(buildThrowingApp(error)).get("/boom");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
    expect(JSON.stringify(res.body)).not.toContain("secret");
    expect(Sentry.captureException).toHaveBeenCalledWith(error);
  });
});
