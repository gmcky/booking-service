import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { mockDeep } from "vitest-mock-extended";

vi.mock("../../shared/lib/prisma.js", () => ({
  prisma: mockDeep<PrismaClient>(),
}));

vi.mock("../../shared/lib/cache.js", () => ({
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  cacheDel: vi.fn(),
  cacheGetNamespaceVersion: vi.fn().mockResolvedValue("0"),
  cacheInvalidateNamespace: vi.fn(),
  hashKey: vi.fn(() => "hash"),
}));

vi.mock("../../shared/queues/image.queue.js", () => ({
  imageQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("../../shared/queues/email.queue.js", () => ({
  emailQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("../../shared/queues/cleanup.queue.js", () => ({
  cleanupQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("../../shared/queues/geocode.queue.js", () => ({
  geocodeQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("../../modules/users/user.stats.cache.js", () => ({
  invalidateUserStatsCache: vi.fn().mockResolvedValue(undefined),
}));

import { prisma } from "../../shared/lib/prisma.js";
import { cleanupQueue } from "../../shared/queues/cleanup.queue.js";
import { PropertyService } from "../../modules/properties/property.service.js";

const mockFindUnique = prisma.property.findUnique as unknown as ReturnType<typeof vi.fn>;
const mockUpdate = prisma.property.update as unknown as ReturnType<typeof vi.fn>;
const mockCleanupAdd = cleanupQueue.add as unknown as ReturnType<typeof vi.fn>;

const BASE = "https://cdn.example.test";
const PROPERTY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_PROPERTY_ID = "22222222-2222-4222-8222-222222222222";

const own0 = `${BASE}/properties/${PROPERTY_ID}/0.webp`;
const own1 = `${BASE}/properties/${PROPERTY_ID}/1.webp`;

function givenListingImages(images: string[]) {
  mockFindUnique.mockResolvedValue({
    ownerId: "owner-1",
    images,
    street: "S",
    houseNumber: "1",
    city: "Kyiv",
    country: "Ukraine",
  });
  mockUpdate.mockResolvedValue({ id: PROPERTY_ID });
}

describe("PropertyService.update removed-image cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("S3_PUBLIC_URL", BASE);
    vi.stubEnv("S3_BUCKET", "bucket");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("enqueues one storage delete for exactly the dropped key", async () => {
    givenListingImages([own0, own1]);

    await PropertyService.update(PROPERTY_ID, "owner-1", { images: [own0] });

    expect(mockCleanupAdd).toHaveBeenCalledTimes(1);
    expect(mockCleanupAdd).toHaveBeenCalledWith("delete-storage-objects", {
      propertyId: PROPERTY_ID,
      keys: [`properties/${PROPERTY_ID}/1.webp`],
    });
  });

  it("never routes object-storage URLs to the local path resolver", async () => {
    givenListingImages([own0, own1]);

    await PropertyService.update(PROPERTY_ID, "owner-1", { images: [] });

    const names = mockCleanupAdd.mock.calls.map((c) => c[0]);
    expect(names).not.toContain("unlink-property-images");
  });

  it("skips removed URLs that belong to another listing or are external", async () => {
    const foreign = `${BASE}/properties/${OTHER_PROPERTY_ID}/0.webp`;
    const avatar = `${BASE}/avatars/user-1/abc.webp`;
    const external = "https://images.unsplash.com/photo-1?w=800";
    const traversal = `${BASE}/properties/${PROPERTY_ID}/../${OTHER_PROPERTY_ID}/0.webp`;
    givenListingImages([own0, foreign, avatar, external, traversal]);

    await PropertyService.update(PROPERTY_ID, "owner-1", { images: [] });

    expect(mockCleanupAdd).toHaveBeenCalledTimes(1);
    expect(mockCleanupAdd).toHaveBeenCalledWith("delete-storage-objects", {
      propertyId: PROPERTY_ID,
      keys: [`properties/${PROPERTY_ID}/0.webp`],
    });
  });

  it("enqueues nothing when no image was removed", async () => {
    givenListingImages([own0]);

    await PropertyService.update(PROPERTY_ID, "owner-1", { images: [own0] });

    expect(mockCleanupAdd).not.toHaveBeenCalled();
  });
});
