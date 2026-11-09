import * as Sentry from "@sentry/node";
import { logger } from "./logger.js";

export interface ShutdownStep {
  name: string;
  close: () => Promise<unknown> | unknown;
}

export interface ShutdownOptions {
  steps: ShutdownStep[];
  timeoutMs?: number;
  exit?: (code: number) => void;
}

/**
 * Steps run one by one in the given order (stop intake first, DB last) so a
 * job that is still finishing can use Prisma until its worker has closed.
 * One failing step must not leave the later ones open, so errors are
 * collected and only change the exit code.
 */
export function createShutdown({
  steps,
  timeoutMs = 10_000,
  exit = (code) => process.exit(code),
}: ShutdownOptions) {
  let started = false;

  return async (reason: string, exitCode = 0): Promise<void> => {
    if (started) return;
    started = true;

    logger.info({ reason }, "Shutting down gracefully");

    // Orchestrators SIGKILL after their own grace period; exiting 1 first
    // makes a stuck close visible in the logs instead of a silent kill.
    const timer = setTimeout(() => {
      logger.error({ timeoutMs }, "Forced shutdown after timeout");
      exit(1);
    }, timeoutMs);
    timer.unref?.();

    let failed = false;
    for (const step of steps) {
      try {
        await step.close();
        logger.info({ step: step.name }, "Shutdown step done");
      } catch (error) {
        failed = true;
        logger.error({ error, step: step.name }, "Shutdown step failed");
      }
    }

    clearTimeout(timer);
    exit(failed ? 1 : exitCode);
  };
}

/** A client that never connected (lazyConnect) would open a socket just to QUIT. */
export async function quitRedis(client: {
  status: string;
  quit: () => Promise<unknown>;
  disconnect: () => void;
}): Promise<void> {
  if (client.status === "wait" || client.status === "end") {
    client.disconnect();
    return;
  }
  await client.quit();
}

export function registerProcessHandlers(shutdown: (reason: string, exitCode?: number) => unknown) {
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  // A stray rejected promise in one request must not take down every
  // in-flight request and queue job with it.
  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "Unhandled rejection");
    Sentry.captureException(reason);
  });

  // State after an uncaught exception is undefined, so exit, but flush the
  // report first or Sentry never sees the crash that caused the restart.
  process.on("uncaughtException", (error) => {
    logger.error({ error }, "Uncaught exception");
    Sentry.captureException(error);
    void Sentry.flush(2000)
      .catch(() => false)
      .then(() => shutdown("uncaughtException", 1));
  });
}
