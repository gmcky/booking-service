import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const send = vi.fn().mockResolvedValue({});

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: vi.fn(function () {
    return { send };
  }),
  DeleteObjectCommand: vi.fn(function (input: unknown) {
    return { input };
  }),
  PutObjectCommand: vi.fn(),
}));

import {
  deleteListingImages,
  isOwnStorageUrl,
  listingImageKeyFromUrl,
} from "../../shared/lib/storage.js";

const BASE = "https://cdn.example.test";
const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("storage listing image helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("S3_PUBLIC_URL", `${BASE}/`);
    vi.stubEnv("S3_BUCKET", "bucket");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("accepts only urls under the public base", () => {
    expect(isOwnStorageUrl(`${BASE}/properties/${ID}/0.webp`)).toBe(true);
    expect(isOwnStorageUrl("https://images.unsplash.com/photo-1")).toBe(false);
    expect(isOwnStorageUrl(`${BASE}.evil.test/properties/${ID}/0.webp`)).toBe(false);
  });

  it("falls back to the AWS default url form without S3_PUBLIC_URL", () => {
    vi.stubEnv("S3_PUBLIC_URL", "");
    vi.stubEnv("AWS_REGION", "eu-west-1");

    expect(
      isOwnStorageUrl(`https://bucket.s3.eu-west-1.amazonaws.com/properties/${ID}/0.webp`),
    ).toBe(true);
  });

  it("rejects every url when no storage is configured", () => {
    vi.stubEnv("S3_PUBLIC_URL", "");
    vi.stubEnv("S3_BUCKET", "");

    expect(isOwnStorageUrl(`${BASE}/properties/${ID}/0.webp`)).toBe(false);
  });

  it("derives a key only inside the listing's own prefix", () => {
    expect(listingImageKeyFromUrl(`${BASE}/properties/${ID}/3.webp`, ID)).toBe(
      `properties/${ID}/3.webp`,
    );
    expect(listingImageKeyFromUrl(`${BASE}/properties/${OTHER}/3.webp`, ID)).toBeNull();
    expect(listingImageKeyFromUrl(`${BASE}/avatars/u/x.webp`, ID)).toBeNull();
    expect(listingImageKeyFromUrl(`${BASE}/properties/${ID}/../x/0.webp`, ID)).toBeNull();
    expect(listingImageKeyFromUrl(`${BASE}/properties/${ID}/%2e%2e/0.webp`, ID)).toBeNull();
    expect(listingImageKeyFromUrl(`${BASE}/properties/${ID}/0.webp?x=1`, ID)).toBeNull();
  });
});

describe("deleteListingImages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("S3_PUBLIC_URL", BASE);
    vi.stubEnv("S3_BUCKET", "bucket");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("deletes only keys inside the listing prefix", async () => {
    await deleteListingImages(ID, [
      `properties/${ID}/0.webp`,
      `properties/${OTHER}/0.webp`,
      "avatars/u/x.webp",
      `properties/${ID}/../${OTHER}/0.webp`,
    ]);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toEqual({
      input: { Bucket: "bucket", Key: `properties/${ID}/0.webp` },
    });
  });

  it("does not throw or call storage when no bucket is configured", async () => {
    vi.stubEnv("S3_BUCKET", "");
    vi.stubEnv("S3_PUBLIC_URL", "");

    await expect(deleteListingImages(ID, [`properties/${ID}/0.webp`])).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("rethrows a storage failure so the job is retried", async () => {
    send.mockRejectedValueOnce(new Error("boom"));

    await expect(deleteListingImages(ID, [`properties/${ID}/0.webp`])).rejects.toThrow("boom");
  });
});
