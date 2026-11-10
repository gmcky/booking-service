import * as Sentry from "@sentry/node";
import { logger } from "./logger.js";

export interface ShutdownStep {
  name: string;
  close: () => Promise<unknown> | unknown;
}

export interface ShutdownOptions {
  /** A function is resolved when shutdown starts, so late registrations count. */
  steps: ShutdownStep[] | (() => ShutdownStep[]);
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
    for (const step of typeof steps === "function" ? steps() : steps) {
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

export type ShutdownPhase = "worker" | "queue" | "redis" | "database";

// Order matters: a running job may still enqueue or query, so workers drain
// first and shared clients close only after everything that uses them.
const PHASE_ORDER: ShutdownPhase[] = ["worker", "queue", "redis", "database"];

const registry = new Map<string, ShutdownStep & { phase: ShutdownPhase }>();
let installed = false;

/**
 * Production runs every worker in one process (workers/index.ts), so each
 * worker file registers its own resources here instead of owning a shutdown.
 * Registering the same name twice is a no-op: shared clients ("database")
 * are closed once no matter how many workers declare them.
 */
export function onShutdown(step: ShutdownStep & { phase: ShutdownPhase }) {
  if (!registry.has(step.name)) registry.set(step.name, step);
}

function registeredSteps(): ShutdownStep[] {
  return PHASE_ORDER.flatMap((phase) => {
    const group = [...registry.values()].filter((step) => step.phase === phase);
    if (group.length === 0) return [];
    // Parallel inside a phase: two workers draining jobs one after another
    // could together exceed the shutdown timeout.
    return [
      {
        name: `${phase} (${group.map((step) => step.name).join(", ")})`,
        close: async () => {
          const results = await Promise.allSettled(group.map((step) => step.close()));
          const failures = results.filter(
            (result): result is PromiseRejectedResult => result.status === "rejected",
          );
          if (failures.length > 0) {
            throw new AggregateError(
              failures.map((failure) => failure.reason),
              `${failures.length} ${phase} step(s) failed`,
            );
          }
        },
      },
    ];
  });
}

/** Safe to call from every worker file: handlers are installed once per process. */
export function installProcessShutdown(options: Pick<ShutdownOptions, "timeoutMs" | "exit"> = {}) {
  if (installed) return;
  installed = true;
  registerProcessHandlers(createShutdown({ steps: registeredSteps, ...options }));
}
