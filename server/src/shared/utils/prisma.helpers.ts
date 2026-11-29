import type { Prisma } from "@prisma/client";

/** Strips undefined fields before Prisma writes (exactOptionalPropertyTypes-safe). */
export function omitUndefined<T extends object>(obj: T): Partial<T> {
  const result: Partial<T> = {};

  for (const key in obj) {
    if (obj[key] !== undefined) {
      result[key] = obj[key];
    }
  }

  return result;
}

export function getMetadataObject(metadata: Prisma.JsonValue | null): Prisma.JsonObject {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    return metadata;
  }

  return {};
}

export function getAuditObject(metadata: Prisma.JsonObject): Prisma.JsonObject {
  const raw = metadata.audit;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }

  return {};
}

export function getStripePayloadObject(metadata: Prisma.JsonObject): Prisma.JsonObject {
  const raw = metadata.stripePayload;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }

  return {};
}

export function toInputJsonObject(value: unknown): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
}
