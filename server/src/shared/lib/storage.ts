import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { logger } from "./logger.js";

type S3ObjectRef = {
  bucket: string;
  key: string;
  region?: string;
};

/**
 * Base URL avatars are publicly served from (no trailing slash).
 * Required for S3-compatible providers like R2 whose API endpoint is not
 * publicly readable; empty on plain AWS where the virtual-host URL works.
 */
function publicBaseUrl(): string {
  return (process.env.S3_PUBLIC_URL ?? "").replace(/\/+$/, "");
}

/**
 * Base every object we serve is addressed under: the configured public URL,
 * else the AWS virtual-host form uploadToS3 returns. Empty when no bucket is
 * configured (local dev), which makes every URL "foreign" and so undeletable.
 */
function ownUrlBase(): string {
  const configured = publicBaseUrl();
  if (configured) return configured;

  const bucket = process.env.S3_BUCKET;
  if (!bucket) return "";

  return `https://${bucket}.s3.${process.env.AWS_REGION || "us-east-1"}.amazonaws.com`;
}

export function isOwnStorageUrl(url: string): boolean {
  const base = ownUrlBase();
  // The trailing slash stops "cdn.test.evil.com" from matching "cdn.test".
  return base !== "" && url.startsWith(`${base}/`);
}

// Property ids are uuids; refusing anything else keeps a crafted id from
// widening the prefix (slashes, dots) that gates deletion.
const SAFE_ID = /^[A-Za-z0-9-]+$/;

// Mirrors the key layout in image.worker (properties/{id}/{index}.webp),
// deliberately narrower than "anything under the prefix".
const LISTING_IMAGE_FILE = /^\d{1,3}\.webp$/;

/** True only for one of this listing's own image object keys. */
export function isListingImageKey(propertyId: string, key: string): boolean {
  if (!SAFE_ID.test(propertyId)) return false;

  const prefix = `properties/${propertyId}/`;
  return key.startsWith(prefix) && LISTING_IMAGE_FILE.test(key.slice(prefix.length));
}

/** Object key for a public URL, only when it is one of this listing's images. */
export function listingImageKeyFromUrl(url: string, propertyId: string): string | null {
  if (!isOwnStorageUrl(url)) return null;

  let key: string;
  try {
    key = decodeURIComponent(url.slice(ownUrlBase().length + 1));
  } catch {
    return null;
  }

  return isListingImageKey(propertyId, key) ? key : null;
}

function createClient(region?: string): S3Client {
  const endpoint = process.env.S3_ENDPOINT;
  return new S3Client({
    region: region || process.env.AWS_REGION || "us-east-1",
    // Path-style avoids bucket-subdomain DNS assumptions on non-AWS endpoints.
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  });
}

function parseVirtualHostStyle(host: string): { bucket: string; region?: string } | null {
  const match = host.match(/^([^.]+)\.s3(?:[.-]([a-z0-9-]+))?\.amazonaws\.com$/i);
  if (!match) return null;

  const bucket = match[1];
  if (!bucket) return null;

  return {
    bucket,
    region: match[2],
  };
}

function parseS3Url(rawUrl: string): S3ObjectRef | null {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  // Objects under the configured public base map to keys in the configured bucket.
  const publicBase = publicBaseUrl();
  if (publicBase && rawUrl.startsWith(`${publicBase}/`)) {
    const bucket = process.env.S3_BUCKET;
    const key = decodeURIComponent(rawUrl.slice(publicBase.length + 1));
    if (!bucket || !key) return null;

    return { bucket, key };
  }

  if (url.protocol === "s3:") {
    const bucket = url.hostname;
    const key = decodeURIComponent(url.pathname.replace(/^\//, ""));
    if (!bucket || !key) return null;

    return { bucket, key };
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }

  const virtualHost = parseVirtualHostStyle(url.hostname);
  if (virtualHost) {
    const key = decodeURIComponent(url.pathname.replace(/^\//, ""));
    if (!key) return null;

    return {
      bucket: virtualHost.bucket,
      key,
      region: virtualHost.region,
    };
  }

  return null;
}

export async function deleteFromS3(fileUrl: string): Promise<void> {
  const parsed = parseS3Url(fileUrl);
  if (!parsed) {
    throw new Error("Unsupported S3 URL format");
  }

  const client = createClient(parsed.region);

  await client.send(
    new DeleteObjectCommand({
      Bucket: parsed.bucket,
      Key: parsed.key,
    }),
  );
}

/**
 * Deletes a listing's image objects. Keys outside the listing's own prefix are
 * skipped even if the queued job asked for them.
 */
export async function deleteListingImages(propertyId: string, keys: string[]): Promise<void> {
  const safeKeys = keys.filter((key) => {
    const ok = isListingImageKey(propertyId, key);
    if (!ok) logger.warn({ propertyId, key }, "Refusing to delete key outside listing prefix");
    return ok;
  });
  if (safeKeys.length === 0) return;

  const bucket = process.env.S3_BUCKET;
  if (!bucket) {
    logger.warn({ propertyId, count: safeKeys.length }, "No S3 bucket configured; skipping delete");
    return;
  }

  const client = createClient();
  const results = await Promise.allSettled(
    safeKeys.map((key) => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))),
  );

  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
}

export async function uploadToS3(
  buffer: Buffer,
  key: string,
  contentType: string,
): Promise<string> {
  const bucket = process.env.S3_BUCKET;
  if (!bucket) {
    throw new Error("S3_BUCKET is not configured");
  }

  const client = createClient();

  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: buffer,
      ContentType: contentType,
      CacheControl: "public, max-age=31536000, immutable",
    }),
  );

  const encodedKey = key
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");

  return `${ownUrlBase()}/${encodedKey}`;
}
