import "./instrument.js";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { logger } from "./shared/lib/logger.js";
import { prisma } from "./shared/lib/prisma.js";
import { cacheClient } from "./shared/lib/cache.js";
import { createShutdown, quitRedis, registerProcessHandlers } from "./shared/lib/shutdown.js";
import { emailQueue } from "./shared/queues/email.queue.js";
import { imageQueue } from "./shared/queues/image.queue.js";
import { geocodeQueue } from "./shared/queues/geocode.queue.js";
import { cleanupQueue } from "./shared/queues/cleanup.queue.js";
import { payoutQueue, schedulePayoutLifecycleJobs } from "./shared/queues/payout.queue.js";

const app = createApp();

if (env.NODE_ENV !== "test") {
  try {
    await schedulePayoutLifecycleJobs();
    logger.info("Payout lifecycle jobs are scheduled via BullMQ");
  } catch (error) {
    logger.error({ error }, "Failed to schedule payout lifecycle jobs");
  }
}

// Start server
const server = app.listen(env.PORT, () => {
  logger.info(
    {
      port: env.PORT,
      env: env.NODE_ENV,
      nodeVersion: process.version,
    },
    "Server started successfully",
  );
});

const shutdown = createShutdown({
  steps: [
    {
      name: "http server",
      close: () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          // Keep-alive sockets would otherwise hold close() until the timeout.
          server.closeIdleConnections();
        }),
    },
    { name: "email queue", close: () => emailQueue.close() },
    { name: "image queue", close: () => imageQueue.close() },
    { name: "geocode queue", close: () => geocodeQueue.close() },
    { name: "cleanup queue", close: () => cleanupQueue.close() },
    { name: "payout queue", close: () => payoutQueue.close() },
    { name: "redis cache client", close: () => quitRedis(cacheClient) },
    { name: "database", close: () => prisma.$disconnect() },
  ],
});

registerProcessHandlers(shutdown);
