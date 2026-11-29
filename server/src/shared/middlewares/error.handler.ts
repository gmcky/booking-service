import type { Request, Response, NextFunction } from "express";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/client";
import { MulterError } from "multer";
import { ZodError } from "zod";
import * as Sentry from "@sentry/node";
import { logger } from "../lib/logger.js";
import { isSerializationConflict } from "../utils/serialization-retry.js";

export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public isOperational = true,
    public code?: string,
  ) {
    super(message);
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

// body-parser tags its failures with `type` and a 4xx `status`; they are
// client mistakes, so they must not reach Sentry or the 500 branch.
function isBodyParserError(err: Error): err is Error & { type: string; status: number } {
  return typeof (err as { type?: unknown }).type === "string" && "status" in err;
}

export function errorHandler(err: Error, req: Request, res: Response, _next: NextFunction) {
  if (isBodyParserError(err)) {
    if (err.type === "entity.parse.failed") {
      logger.warn({ type: err.type }, "Malformed JSON body");
      return res.status(400).json({ error: "Invalid JSON" });
    }
    if (err.type === "entity.too.large") {
      logger.warn({ type: err.type }, "Request body too large");
      return res.status(413).json({ error: "Request body too large" });
    }
  }

  if (err instanceof ZodError) {
    logger.warn({ issues: err.issues }, "Validation error");
    return res.status(400).json({
      error: "Validation failed",
      details: err.issues,
    });
  }

  if (err instanceof MulterError) {
    logger.warn({ code: err.code }, "Multer error");
    // Size limits differ per route (2MB avatars, 5MB property images) —
    // don't bake a number into the message.
    const message = err.code === "LIMIT_FILE_SIZE" ? "File is too large." : err.message;
    return res.status(400).json({ error: message });
  }

  if (err instanceof PrismaClientKnownRequestError) {
    logger.warn({ code: err.code }, "Prisma known request error");
    if (err.code === "P2002") {
      return res.status(409).json({ error: "Resource already exists" });
    }
    if (err.code === "P2025") {
      return res.status(404).json({ error: "Resource not found" });
    }
  }

  // Serialization conflict that outlived the service-level retry loop:
  // transient by nature, so tell clients to try again instead of a 500.
  // Checked outside the Prisma branch: adapter-pg can leak the raw form.
  if (isSerializationConflict(err)) {
    logger.warn({ name: err.name }, "Serialization conflict escaped retries");
    return res.status(503).set("Retry-After", "1").json({ error: "Service busy, please retry" });
  }

  if (err instanceof AppError) {
    logger.warn(
      { statusCode: err.statusCode, message: err.message, code: err.code },
      "Operational error",
    );
    return res
      .status(err.statusCode)
      .json({ error: err.message, ...(err.code && { code: err.code }) });
  }

  Sentry.captureException(err);
  logger.error(err, "Unhandled error");
  return res.status(500).json({ error: "Internal server error" });
}
