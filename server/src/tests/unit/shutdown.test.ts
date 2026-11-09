import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  captureException: vi.fn(),
  flush: vi.fn().mockResolvedValue(true),
}));

vi.mock("@sentry/node", () => sentry);

const { createShutdown, registerProcessHandlers, quitRedis } =
  await import("../../shared/lib/shutdown.js");

describe("createShutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes steps in the given order, then exits 0", async () => {
    const calls: string[] = [];
    const step = (name: string) => ({
      name,
      close: async () => {
        await Promise.resolve();
        calls.push(name);
      },
    });
    const exit = vi.fn();

    await createShutdown({ steps: [step("http"), step("queue"), step("db")], exit })("SIGTERM");

    expect(calls).toEqual(["http", "queue", "db"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("keeps closing after a failing step and exits 1", async () => {
    const after = vi.fn();
    const exit = vi.fn();

    await createShutdown({
      steps: [
        {
          name: "broken",
          close: () => {
            throw new Error("boom");
          },
        },
        { name: "after", close: after },
      ],
      exit,
    })("SIGTERM");

    expect(after).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("exits 1 when a step hangs past the timeout", async () => {
    const exit = vi.fn();
    const shutdown = createShutdown({
      steps: [{ name: "stuck", close: () => new Promise(() => {}) }],
      timeoutMs: 10_000,
      exit,
    });

    void shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("runs once when signalled repeatedly", async () => {
    const close = vi.fn();
    const exit = vi.fn();
    const shutdown = createShutdown({ steps: [{ name: "x", close }], exit });

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);

    expect(close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });

  it("honours an explicit exit code", async () => {
    const exit = vi.fn();

    await createShutdown({ steps: [], exit })("uncaughtException", 1);

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe("registerProcessHandlers", () => {
  const handlers = new Map<string, (arg?: unknown) => void>();

  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
    vi.spyOn(process, "on").mockImplementation(((event: string, fn: (arg?: unknown) => void) => {
      handlers.set(event, fn);
      return process;
    }) as typeof process.on);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shuts down on SIGTERM and SIGINT", () => {
    const shutdown = vi.fn().mockResolvedValue(undefined);
    registerProcessHandlers(shutdown);

    handlers.get("SIGTERM")?.();
    handlers.get("SIGINT")?.();

    expect(shutdown).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(shutdown).toHaveBeenNthCalledWith(2, "SIGINT");
  });

  it("reports an unhandled rejection without shutting down", () => {
    const shutdown = vi.fn().mockResolvedValue(undefined);
    registerProcessHandlers(shutdown);
    const reason = new Error("nobody awaited me");

    handlers.get("unhandledRejection")?.(reason);

    expect(sentry.captureException).toHaveBeenCalledWith(reason);
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("reports an uncaught exception, flushes Sentry and exits 1", async () => {
    const shutdown = vi.fn().mockResolvedValue(undefined);
    registerProcessHandlers(shutdown);
    const error = new Error("fatal");

    handlers.get("uncaughtException")?.(error);
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalled());

    expect(sentry.captureException).toHaveBeenCalledWith(error);
    expect(sentry.flush).toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledWith("uncaughtException", 1);
  });
});

describe("quitRedis", () => {
  it("quits a connected client", async () => {
    const client = { status: "ready", quit: vi.fn().mockResolvedValue("OK"), disconnect: vi.fn() };

    await quitRedis(client);

    expect(client.quit).toHaveBeenCalledOnce();
    expect(client.disconnect).not.toHaveBeenCalled();
  });

  it("only disconnects a lazy client that never connected", async () => {
    const client = { status: "wait", quit: vi.fn(), disconnect: vi.fn() };

    await quitRedis(client);

    expect(client.quit).not.toHaveBeenCalled();
    expect(client.disconnect).toHaveBeenCalledOnce();
  });
});
