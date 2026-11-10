/**
 * Cleanup worker. Run via `pnpm worker:cleanup`.
 * Handles these queue jobs:
 *   - unlink-property-images: orphan upload files.
 *   - delete-storage-objects: images a host removed from a listing.
 *   - purge-demo-data: gated by DEMO_CLEANUP_ENABLED. Demo user row stays,
 *     data wiped; all other non-origin users get hard-deleted.
 */
import "../instrument.js";
import { Worker, type Job } from "bullmq";
import { unlink } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { prisma } from "../shared/lib/prisma.js";
import { installProcessShutdown, onShutdown, quitRedis } from "../shared/lib/shutdown.js";
import { cacheClient } from "../shared/lib/cache.js";
import { emailQueue } from "../shared/queues/email.queue.js";
import { redisConnection } from "../shared/lib/redis.js";
import { logger } from "../shared/lib/logger.js";
import { env } from "../config/env.js";
import { deleteListingImages } from "../shared/lib/storage.js";
import { purgeDemoData } from "../shared/lib/demo-purge.service.js";
import {
  cleanupQueue,
  type CleanupJobData,
  type CleanupJobName,
  type DeleteStorageObjectsJobData,
  type UnlinkPropertyImagesJobData,
} from "../shared/queues/cleanup.queue.js";
import { DEMO_CLEANUP_REPEATABLE_JOB_ID } from "../shared/constants/demo-cleanup.js";
import { HostCancellationService } from "../modules/bookings/host-cancel.service.js";
import { BookingService } from "../modules/bookings/booking.service.js";

// Hourly sweep for host cancellation requests left pending past the configured
// window. The service reads the (admin-tunable) policy and no-ops when disabled.
const AUTO_APPROVE_HOST_CANCEL_CRON = "0 * * * *";
const AUTO_APPROVE_HOST_CANCEL_JOB_ID = "auto-approve-host-cancellations-repeatable";

// Sweep for unpaid PENDING bookings past the 24h payment window; the service
// re-checks status per row, so overlapping runs are harmless.
const EXPIRE_UNPAID_BOOKINGS_CRON = "*/15 * * * *";
const EXPIRE_UNPAID_BOOKINGS_JOB_ID = "expire-unpaid-bookings-repeatable";

// Rotated/logged-out refresh rows are kept for reuse detection; once they are
// older than the grace period no replay can matter, so they are dropped.
const PRUNE_REFRESH_TOKENS_CRON = "0 */6 * * *";
const PRUNE_REFRESH_TOKENS_JOB_ID = "prune-refresh-tokens-repeatable";
const REFRESH_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Path traversal guard
// ---------------------------------------------------------------------------

const UPLOADS_ROOT = resolve(process.cwd(), "uploads");

function safeResolve(relativePath: string): string {
  if (relativePath.includes("\0")) {
    throw new Error(`Null byte in path: ${relativePath}`);
  }

  const absolute = resolve(process.cwd(), relativePath);

  // Trailing-sep check rejects sibling dirs like "uploadsfoo" that share the prefix.
  if (!absolute.startsWith(UPLOADS_ROOT + sep) && absolute !== UPLOADS_ROOT) {
    throw new Error(
      `Path traversal attempt blocked: "${relativePath}" resolves to "${absolute}" which is outside "${UPLOADS_ROOT}"`,
    );
  }

  return absolute;
}

// ---------------------------------------------------------------------------
// unlink-property-images
// ---------------------------------------------------------------------------

async function unlinkPropertyImages(paths: string[]): Promise<void> {
  const results = await Promise.allSettled(
    paths.map((relativePath) => unlink(safeResolve(relativePath))),
  );

  const failures: unknown[] = [];

  results.forEach((result, i) => {
    if (result.status === "fulfilled") return;

    const err = result.reason as NodeJS.ErrnoException;

    // No errno = path-traversal/null-byte reject. Poison pill, don't retry.
    if (!err.code) {
      logger.error({ path: paths[i], error: err }, "Unsafe path rejected — discarding job");
      throw err;
    }

    if (err.code === "ENOENT") {
      logger.warn({ path: paths[i] }, "File not found during cleanup — skipping");
      return;
    }

    logger.error({ path: paths[i], error: err }, "Failed to unlink file");
    failures.push(err);
  });

  if (failures.length > 0) {
    throw failures[0];
  }
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

async function processCleanup(job: Job<CleanupJobData, void, CleanupJobName>): Promise<void> {
  logger.info({ jobId: job.id, name: job.name }, "Processing cleanup job");

  switch (job.name) {
    case "unlink-property-images": {
      const data = job.data as UnlinkPropertyImagesJobData;
      await unlinkPropertyImages(data.paths);
      break;
    }
    case "delete-storage-objects": {
      const data = job.data as DeleteStorageObjectsJobData;
      await deleteListingImages(data.propertyId, data.keys);
      break;
    }
    case "purge-demo-data":
      await purgeDemoData();
      break;
    case "auto-approve-host-cancellations": {
      const result = await HostCancellationService.autoApproveStale();
      logger.info(result, "Host cancellation auto-approval sweep complete");
      break;
    }
    case "expire-unpaid-bookings": {
      const result = await BookingService.expireUnpaidBookings();
      logger.info(result, "Unpaid booking expiry sweep complete");
      break;
    }
    case "prune-refresh-tokens":
      await pruneRefreshTokens();
      break;
    default: {
      const _exhaustive: never = job.name;
      logger.warn({ name: _exhaustive }, "Unknown cleanup job name — skipping");
    }
  }
}

// ---------------------------------------------------------------------------
// Repeatable job lifecycle
// ---------------------------------------------------------------------------

// Idempotent on startup: reconciles the repeatable job with DEMO_CLEANUP_ENABLED.
async function syncDemoCleanupSchedule(): Promise<void> {
  const existing = await cleanupQueue.getRepeatableJobs();
  // Match by name, not id: entries registered by older code (or without a
  // custom jobId) are keyed by an opts hash and would survive an id filter —
  // one such orphan kept a */2min test cron firing in prod for weeks.
  const stale = existing.filter((j) => j.name === "purge-demo-data");

  for (const job of stale) {
    await cleanupQueue.removeRepeatableByKey(job.key);
  }

  if (!env.DEMO_CLEANUP_ENABLED) {
    if (stale.length > 0) {
      logger.info({ removed: stale.length }, "DEMO_CLEANUP_ENABLED=false — schedule removed");
    } else {
      logger.info("Demo cleanup disabled");
    }
    return;
  }

  await cleanupQueue.add(
    "purge-demo-data",
    {},
    {
      repeat: { pattern: env.DEMO_CLEANUP_CRON },
      jobId: DEMO_CLEANUP_REPEATABLE_JOB_ID,
    },
  );

  logger.info(
    { cron: env.DEMO_CLEANUP_CRON, jobId: DEMO_CLEANUP_REPEATABLE_JOB_ID },
    "Demo cleanup schedule registered",
  );
}

// Idempotent on startup: ensures exactly one repeatable expiry job.
async function syncExpireUnpaidBookingsSchedule(): Promise<void> {
  const existing = await cleanupQueue.getRepeatableJobs();
  const stale = existing.filter((j) => j.name === "expire-unpaid-bookings");
  for (const job of stale) {
    await cleanupQueue.removeRepeatableByKey(job.key);
  }

  await cleanupQueue.add(
    "expire-unpaid-bookings",
    {},
    {
      repeat: { pattern: EXPIRE_UNPAID_BOOKINGS_CRON },
      jobId: EXPIRE_UNPAID_BOOKINGS_JOB_ID,
    },
  );

  logger.info({ cron: EXPIRE_UNPAID_BOOKINGS_CRON }, "Unpaid booking expiry schedule registered");
}

// Idempotent on startup: ensures exactly one repeatable auto-approve job.
async function syncHostCancelAutoApproveSchedule(): Promise<void> {
  const existing = await cleanupQueue.getRepeatableJobs();
  const stale = existing.filter((j) => j.name === "auto-approve-host-cancellations");
  for (const job of stale) {
    await cleanupQueue.removeRepeatableByKey(job.key);
  }

  await cleanupQueue.add(
    "auto-approve-host-cancellations",
    {},
    {
      repeat: { pattern: AUTO_APPROVE_HOST_CANCEL_CRON },
      jobId: AUTO_APPROVE_HOST_CANCEL_JOB_ID,
    },
  );

  logger.info(
    { cron: AUTO_APPROVE_HOST_CANCEL_CRON },
    "Host cancellation auto-approval schedule registered",
  );
}

// Idempotent on startup: ensures exactly one repeatable prune job.
async function syncPruneRefreshTokensSchedule(): Promise<void> {
  const existing = await cleanupQueue.getRepeatableJobs();
  const stale = existing.filter((j) => j.name === "prune-refresh-tokens");
  for (const job of stale) {
    await cleanupQueue.removeRepeatableByKey(job.key);
  }

  await cleanupQueue.add(
    "prune-refresh-tokens",
    {},
    {
      repeat: { pattern: PRUNE_REFRESH_TOKENS_CRON },
      jobId: PRUNE_REFRESH_TOKENS_JOB_ID,
    },
  );

  logger.info({ cron: PRUNE_REFRESH_TOKENS_CRON }, "Refresh token prune schedule registered");
}

// Idempotent delete, so overlapping runs from several worker processes are
// harmless; a failure is logged and retried on the next tick.
async function pruneRefreshTokens(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - REFRESH_TOKEN_RETENTION_MS);
    const { count } = await prisma.refreshToken.deleteMany({
      where: { OR: [{ revokedAt: { lt: cutoff } }, { expiresAt: { lt: cutoff } }] },
    });
    logger.info({ count }, "Refresh token prune complete");
  } catch (error) {
    logger.error({ error }, "Refresh token prune failed");
  }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

const worker = new Worker<CleanupJobData, void, CleanupJobName>("cleanup", processCleanup, {
  connection: redisConnection,
});

worker.on("completed", (job) => {
  logger.info({ jobId: job.id, name: job.name }, "Cleanup job completed");
});

worker.on("failed", (job, error) => {
  logger.error({ jobId: job?.id, name: job?.name, error }, "Cleanup job failed");
});

await syncDemoCleanupSchedule();
await syncHostCancelAutoApproveSchedule();
await syncExpireUnpaidBookingsSchedule();
await syncPruneRefreshTokensSchedule();

logger.info("Cleanup worker started");

onShutdown({ name: "cleanup worker", phase: "worker", close: () => worker.close() });
onShutdown({ name: "cleanup queue", phase: "queue", close: () => cleanupQueue.close() });
onShutdown({ name: "email queue", phase: "queue", close: () => emailQueue.close() });
onShutdown({ name: "redis cache client", phase: "redis", close: () => quitRedis(cacheClient) });
onShutdown({ name: "database", phase: "database", close: () => prisma.$disconnect() });
installProcessShutdown();
