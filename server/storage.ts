// Storage helpers for Railway Object Storage (S3-compatible)
// Uses AWS SDK v3 to upload/download files from Railway's S3 bucket.

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ENV } from "./_core/env";

let _s3: S3Client | null = null;

function getS3Client(): S3Client {
  if (!_s3) {
    const endpoint = ENV.railwayStorageEndpoint;
    const accessKeyId = ENV.railwayAccessKeyId;
    const secretAccessKey = ENV.railwaySecretAccessKey;

    if (!endpoint || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "Railway S3 config missing: set AWS_ENDPOINT_URL, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY"
      );
    }

    _s3 = new S3Client({
      endpoint,
      region: process.env.AWS_DEFAULT_REGION || "us-east-1",
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true, // Required for Railway S3
    });
  }
  return _s3;
}

function normalizeKey(relKey: string): string {
  return relKey.replace(/^\/+/, "");
}

function appendHashSuffix(relKey: string): string {
  const hash = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const lastDot = relKey.lastIndexOf(".");
  if (lastDot === -1) return `${relKey}_${hash}`;
  return `${relKey.slice(0, lastDot)}_${hash}${relKey.slice(lastDot)}`;
}

/**
 * Upload file bytes to Railway S3 storage.
 * Returns { key, url } where url is the public URL or proxy path.
 */
export async function storagePut(
  relKey: string,
  data: Buffer | Uint8Array | string,
  contentType = "application/octet-stream"
): Promise<{ key: string; url: string }> {
  const s3 = getS3Client();
  const bucket = ENV.railwayStorageBucket;
  const key = appendHashSuffix(normalizeKey(relKey));

  const body =
    typeof data === "string" ? Buffer.from(data) : Buffer.from(data);

  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    })
  );

  // If Railway provides a public URL, use it directly
  const publicUrl = ENV.railwayStoragePublicUrl;
  if (publicUrl) {
    const url = `${publicUrl.replace(/\/+$/, "")}/${key}`;
    return { key, url };
  }

  // Otherwise, use our proxy path
  return { key, url: `/manus-storage/${key}` };
}

/**
 * Get a URL for a stored file.
 * Uses public URL if available, otherwise proxy path.
 */
export async function storageGet(
  relKey: string
): Promise<{ key: string; url: string }> {
  const key = normalizeKey(relKey);
  const publicUrl = ENV.railwayStoragePublicUrl;

  if (publicUrl) {
    const url = `${publicUrl.replace(/\/+$/, "")}/${key}`;
    return { key, url };
  }

  return { key, url: `/manus-storage/${key}` };
}

// ─── Phase 3 fix 3: presigned-URL cache ─────────────────────────────────────
// SigV4 presigning embeds the mint timestamp in the URL, so minting a fresh
// URL on every call produces a DIFFERENT URL every second for the same
// object. Browsers key their HTTP cache by full URL, so the feed's previous
// behavior (mint on every resolveVideoUrl call) made the objects'
// `Cache-Control: immutable, max-age=31536000` useless — every feed open
// re-downloaded every video in full. Cache the minted URL per key and only
// re-mint when less than 1 hour of its validity remains, so repeated feed
// calls return the IDENTICAL URL and browser caches can finally hit.
const SIGNED_URL_REMINT_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour
const signedUrlCache = new Map<
  string,
  { url: string; expiresAtMs: number }
>();

/**
 * Get a presigned URL for a stored file (for private access).
 * Returns the cached URL for the key while it still has >1h of validity.
 */
export async function storageGetSignedUrl(
  relKey: string,
  expiresIn = 3600
): Promise<string> {
  const key = normalizeKey(relKey);
  const cacheKey = `${expiresIn}:${key}`;
  const now = Date.now();
  const hit = signedUrlCache.get(cacheKey);
  if (hit && hit.expiresAtMs - now > SIGNED_URL_REMINT_THRESHOLD_MS) {
    return hit.url;
  }

  const s3 = getS3Client();
  const bucket = ENV.railwayStorageBucket;

  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
  });

  const url = await getSignedUrl(s3, command, { expiresIn });
  signedUrlCache.set(cacheKey, {
    url,
    expiresAtMs: now + expiresIn * 1000,
  });
  return url;
}

/**
 * Delete a file from Railway S3 storage.
 */
export async function storageDelete(relKey: string): Promise<void> {
  if (!relKey) return;
  
  try {
    const s3 = getS3Client();
    const bucket = ENV.railwayStorageBucket;
    const key = normalizeKey(relKey);

    await s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      })
    );
    console.log(`[Storage] Deleted file: ${key}`);
  } catch (err: any) {
    console.error(`[Storage] Failed to delete file ${relKey}:`, err?.message);
    // Don't throw, just log - we don't want to block DB deletion if S3 fails
  }
}
