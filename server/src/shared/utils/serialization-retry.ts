import { Prisma } from "@prisma/client";
import { setTimeout as sleep } from "timers/promises";

export const SERIALIZATION_RETRY_ATTEMPTS = 5;
const BASE_DELAY_MS = 25;

export function isSerializationConflict(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) return err.code === "P2034";

  // When Postgres aborts a read inside an interactive tx (40001/40P01), adapter-pg's
  // error escapes the query interpreter unwrapped, so it never becomes a P2034.
  const raw = err as { name?: unknown; cause?: { kind?: unknown } } | null;
  return raw?.name === "DriverAdapterError" && raw.cause?.kind === "TransactionWriteConflict";
}

type DriverCause = { kind?: unknown; code?: unknown; originalCode?: unknown };

/**
 * Postgres 23P01 from the bookings_confirmed_no_overlap constraint. Prisma 7 with
 * adapter-pg reports it as P2039 with the driver error under meta; inside an
 * interactive tx the raw DriverAdapterError can escape unwrapped, as with 40001.
 */
export function isExclusionViolation(err: unknown): boolean {
  const isOverlap = (cause: DriverCause | undefined) =>
    cause?.kind === "postgres" && (cause.originalCode ?? cause.code) === "23P01";

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const meta = err.meta as { driverAdapterError?: { cause?: DriverCause } } | undefined;
    return isOverlap(meta?.driverAdapterError?.cause);
  }

  const raw = err as { name?: unknown; cause?: DriverCause } | null;
  return raw?.name === "DriverAdapterError" && isOverlap(raw.cause);
}

/**
 * Re-runs a Serializable transaction on serialization conflicts. The wait is
 * jittered: fixed delays let two aborted transactions collide again in lockstep.
 * Rethrows the last conflict once attempts run out so the caller picks the status.
 */
export async function retryOnSerializationConflict<T>(
  run: () => Promise<T>,
  attempts = SERIALIZATION_RETRY_ATTEMPTS,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (!isSerializationConflict(err) || attempt >= attempts) throw err;
      const ceiling = BASE_DELAY_MS * 2 ** (attempt - 1);
      await sleep(Math.round(ceiling * (0.5 + Math.random() * 0.5)));
    }
  }
}
