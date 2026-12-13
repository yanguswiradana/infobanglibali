import "server-only";

import { S3CompatibleStorage, type MediaObjectStorage } from "@ibb/storage-s3";

export interface MediaStorageEnvironment {
  MEDIA_STORAGE_ENDPOINT?: string;
  S3MOCK_ENDPOINT?: string;
  MEDIA_STORAGE_ACCESS_KEY_ID?: string;
  MEDIA_STORAGE_SECRET_ACCESS_KEY?: string;
  MEDIA_STORAGE_REGION?: string;
  MEDIA_QUARANTINE_BUCKET?: string;
  MEDIA_ORIGINALS_BUCKET?: string;
  MEDIA_VARIANTS_BUCKET?: string;
  NODE_ENV?: string;
}

/**
 * Builds the private media storage adapter from environment configuration.
 *
 * Local/CI uses S3Mock. R2 is intended production only and is NOT authorized
 * live; production therefore requires explicit endpoint/credentials/buckets
 * and never falls back to loopback.
 */
export function createMediaStorageFromEnv(
  env: MediaStorageEnvironment = process.env as MediaStorageEnvironment,
): MediaObjectStorage {
  const isProduction = env.NODE_ENV === "production";
  const endpoint = env.MEDIA_STORAGE_ENDPOINT ?? env.S3MOCK_ENDPOINT;
  if (!endpoint) {
    if (isProduction) {
      throw new Error(
        "MEDIA_STORAGE_ENDPOINT must be configured in production.",
      );
    }
    return new S3CompatibleStorage({
      endpoint: "http://127.0.0.1:9090",
      accessKeyId: "s3mock-local",
      secretAccessKey: "s3mock-local",
      buckets: {
        quarantine: "ibb-media-quarantine",
        originals: "ibb-media-originals",
        variants: "ibb-media-variants",
      },
    });
  }

  const accessKeyId = env.MEDIA_STORAGE_ACCESS_KEY_ID ?? "s3mock-local";
  const secretAccessKey = env.MEDIA_STORAGE_SECRET_ACCESS_KEY ?? "s3mock-local";
  if (
    isProduction &&
    (!env.MEDIA_STORAGE_ACCESS_KEY_ID || !env.MEDIA_STORAGE_SECRET_ACCESS_KEY)
  ) {
    throw new Error(
      "Explicit MEDIA_STORAGE credentials are required in production.",
    );
  }

  return new S3CompatibleStorage({
    endpoint,
    accessKeyId,
    secretAccessKey,
    region: env.MEDIA_STORAGE_REGION ?? "auto",
    buckets: {
      quarantine: env.MEDIA_QUARANTINE_BUCKET ?? "ibb-media-quarantine",
      originals: env.MEDIA_ORIGINALS_BUCKET ?? "ibb-media-originals",
      variants: env.MEDIA_VARIANTS_BUCKET ?? "ibb-media-variants",
    },
  });
}

let cached: MediaObjectStorage | null = null;

export function getMediaStorage(): MediaObjectStorage {
  if (!cached) cached = createMediaStorageFromEnv();
  return cached;
}
