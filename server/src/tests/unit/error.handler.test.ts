import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/client";
import * as Sentry from "@sentry/node";
import { errorHandler } from "../../shared/middlewares/error.handler.js";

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
