import { Router } from "express";
import { prisma } from "../../shared/lib/prisma.js";
import { cacheClient } from "../../shared/lib/cache.js";
import { logger } from "../../shared/lib/logger.js";

const CHECK_TIMEOUT_MS = 1000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function check(name: string, run: () => Promise<unknown>): Promise<"ok" | "fail"> {
  try {
    await withTimeout(run(), CHECK_TIMEOUT_MS);
    return "ok";
  } catch (error) {
    logger.warn({ error, check: name }, "Readiness check failed");
    return "fail";
  }
}

/**
 * Readiness, unlike /health (pure liveness): reports whether this instance
 * can serve traffic. Kept off the liveness path so a database outage makes
 * the load balancer drain the node rather than restart-loop it.
 */
export function createHealthRouter(): Router {
  const router = Router();

  router.get("/ready", async (_req, res) => {
    const [database, redis] = await Promise.all([
      check("database", () => prisma.$queryRaw`SELECT 1`),
      check("redis", () => cacheClient.ping()),
    ]);

    if (database === "ok" && redis === "ok") {
      res.status(200).json({ status: "ready" });
      return;
    }
    res.status(503).json({ status: "unavailable", checks: { database, redis } });
  });

  return router;
}
