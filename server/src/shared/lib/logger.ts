import pino, { type LoggerOptions } from "pino";
import { env } from "../../config/env.js";
import { getRequestId } from "./context.js";

export const LOG_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
  "req.body.password",
  "req.body.currentPassword",
  "req.body.newPassword",
  "req.body.confirmPassword",
  "err.body",
] as const;

const transport = env.LOG_PRETTY_PRINT
  ? {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "HH:MM:ss Z",
        ignore: "pid,hostname",
      },
    }
  : undefined;

const mixin = () => {
  const requestId = getRequestId();
  return requestId ? { requestId } : {};
};

export const loggerOptions: LoggerOptions = {
  level: env.LOG_LEVEL || "info",
  mixin,
  redact: { paths: [...LOG_REDACT_PATHS], censor: "[REDACTED]" },
  // Call sites log errors under `error`, which pino only serializes when mapped here.
  serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
};

export const logger = pino(transport ? { ...loggerOptions, transport } : loggerOptions);
