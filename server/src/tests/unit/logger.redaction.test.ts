import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";

// The global setup replaces the logger with a no-op stub; this suite needs the real options.
vi.unmock("../../shared/lib/logger.js");
const { loggerOptions } = await import("../../shared/lib/logger.js");

// Writes synchronously into an array so the test reads exactly what pino emitted,
// with no pretty transport or worker thread in between.
function captureLogger() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return { log: pino(loggerOptions, stream), lines };
}

describe("logger redaction", () => {
  it("redacts the request cookie header", () => {
    const { log, lines } = captureLogger();

    log.info({ req: { headers: { cookie: "refreshToken=secret-token-value" } } }, "request");

    const output = lines.join("");
    expect(output).not.toContain("secret-token-value");
    expect(output).toContain("[REDACTED]");
  });

  it("serializes an Error logged under the error key", () => {
    const { log, lines } = captureLogger();

    log.error({ error: new Error("boom") }, "operation failed");

    const entry = JSON.parse(lines.join(""));
    expect(entry.error.message).toBe("boom");
    expect(entry.error.stack).toContain("Error: boom");
  });
});
