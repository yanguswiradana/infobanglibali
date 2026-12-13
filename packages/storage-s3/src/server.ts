import "server-only";

import { createHash, createHmac, randomBytes } from "node:crypto";

/**
 * Storage capability separation. Quarantine, originals and variants are
 * distinct private buckets; this module deliberately exposes no public-URL
 * method so callers cannot mint a public quarantine/original link.
 *
 * S3Mock ignores SigV4 signatures/bucket policy. R2 (intended production
 * provider, NOT authorized live) requires real credentials. See README.md for
 * the verified S3Mock-vs-R2 gap list.
 */
export const STORAGE_CAPABILITIES = [
  "quarantine",
  "originals",
  "variants",
] as const;
export type StorageCapability = (typeof STORAGE_CAPABILITIES)[number];

export interface StorageBuckets {
  quarantine: string;
  originals: string;
  variants: string;
}

export interface S3CompatibleConfig {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  buckets: StorageBuckets;
  region?: string;
  requestTimeoutMs?: number;
}

export interface ObjectStat {
  byteSize: number;
  etag: string | null;
}

export interface PresignPutInput {
  capability: StorageCapability;
  key: string;
  expiresInSeconds: number;
}

export interface PresignedPut {
  url: string;
  method: "PUT";
  expiresAt: string;
}

export interface PutObjectInput {
  capability: StorageCapability;
  key: string;
  body: Uint8Array;
  contentType?: string;
  /** Fail instead of overwriting an existing object (immutable keys). */
  ifNoneMatch?: boolean;
}

export interface MediaObjectStorage {
  putObject(input: PutObjectInput): Promise<void>;
  getObject(input: {
    capability: StorageCapability;
    key: string;
    maxBytes: number;
  }): Promise<{ body: Uint8Array; byteSize: number; etag: string | null }>;
  headObject(input: {
    capability: StorageCapability;
    key: string;
  }): Promise<ObjectStat | null>;
  deleteObject(input: {
    capability: StorageCapability;
    key: string;
  }): Promise<void>;
  createPresignedPutUrl(input: PresignPutInput): Promise<PresignedPut>;
}

export class StorageError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "StorageError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export class StorageObjectExistsError extends StorageError {
  constructor(key: string) {
    super("OBJECT_EXISTS", `Object already exists for key ${key}.`, 409);
    this.name = "StorageObjectExistsError";
  }
}

const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const KEY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isSafeStorageKey(key: string): boolean {
  if (key.length < 8 || key.length > 300) return false;
  if (key.startsWith("/") || key.endsWith("/")) return false;
  if (key.includes("\\") || key.includes("//")) return false;
  const segments = key.split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      KEY_SEGMENT.test(segment),
  );
}

/**
 * Server-side unpredictable object key. Never derived from a client filename,
 * MIME type or any user-controlled value.
 */
export function generateUnpredictableKey(prefix = "media"): string {
  if (!/^[a-z0-9-]{2,32}$/.test(prefix)) {
    throw new StorageError("INVALID_PREFIX", "Invalid storage key prefix.");
  }
  return `${prefix}/${randomBytes(24).toString("hex")}`;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) =>
      `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

function encodePath(key: string): string {
  return key.split("/").map(awsEncode).join("/");
}

function amzDateParts(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function signingKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  return hmac(kService, "aws4_request");
}

interface SignedHeaders {
  amzDate: string;
  payloadHash: string;
  authorization: string;
}

function signRequest(params: {
  method: string;
  canonicalUri: string;
  canonicalQuery: string;
  host: string;
  headersToSign: Record<string, string>;
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  now: Date;
}): SignedHeaders {
  const { amzDate, dateStamp } = amzDateParts(params.now);
  const signedHeaderNames = Object.keys(params.headersToSign)
    .map((name) => name.toLowerCase())
    .sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${params.headersToSign[name]!.trim()}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const canonicalRequest = [
    params.method,
    params.canonicalUri,
    params.canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const signature = createHmac(
    "sha256",
    signingKey(params.secretAccessKey, dateStamp, params.region),
  )
    .update(stringToSign, "utf8")
    .digest("hex");
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { amzDate, payloadHash: params.payloadHash, authorization };
}

export class S3CompatibleStorage implements MediaObjectStorage {
  private readonly endpoint: string;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly buckets: StorageBuckets;
  private readonly requestTimeoutMs: number;

  constructor(config: S3CompatibleConfig) {
    let endpoint: URL;
    try {
      endpoint = new URL(config.endpoint);
    } catch {
      throw new StorageError(
        "INVALID_ENDPOINT",
        "Storage endpoint must be an absolute URL.",
      );
    }
    if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
      throw new StorageError(
        "INVALID_ENDPOINT",
        "Storage endpoint must use http or https.",
      );
    }
    if (endpoint.username || endpoint.password || endpoint.search) {
      throw new StorageError(
        "INVALID_ENDPOINT",
        "Storage endpoint must not embed credentials or a query string.",
      );
    }
    if (!config.accessKeyId || !config.secretAccessKey) {
      throw new StorageError(
        "MISSING_CREDENTIALS",
        "Storage credentials are required.",
      );
    }
    const bucketValues = [
      config.buckets.quarantine,
      config.buckets.originals,
      config.buckets.variants,
    ];
    if (
      bucketValues.some((bucket) => !BUCKET_PATTERN.test(bucket)) ||
      new Set(bucketValues).size !== 3
    ) {
      throw new StorageError(
        "INVALID_BUCKETS",
        "Quarantine, originals and variants must be three distinct valid buckets.",
      );
    }
    this.endpoint = endpoint.toString().replace(/\/$/, "");
    this.region = config.region ?? "auto";
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.buckets = config.buckets;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 10_000;
  }

  private bucketFor(capability: StorageCapability): string {
    if (!(STORAGE_CAPABILITIES as readonly string[]).includes(capability)) {
      throw new StorageError(
        "INVALID_CAPABILITY",
        "Unknown storage capability.",
      );
    }
    return this.buckets[capability];
  }

  private objectUrl(capability: StorageCapability, key: string): URL {
    if (!isSafeStorageKey(key)) {
      throw new StorageError("INVALID_KEY", "Unsafe storage key.");
    }
    return new URL(
      `${this.endpoint}/${this.bucketFor(capability)}/${encodePath(key)}`,
    );
  }

  private async send(
    method: string,
    url: URL,
    body: Uint8Array | undefined,
    contentType: string | undefined,
  ): Promise<Response> {
    const payloadHash = sha256Hex(body ?? new Uint8Array(0));
    const now = new Date();
    const signed = signRequest({
      method,
      canonicalUri: url.pathname,
      canonicalQuery: url.search.replace(/^\?/, ""),
      host: url.host,
      headersToSign: {
        host: url.host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDateParts(now).amzDate,
      },
      payloadHash,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      now,
    });
    const headers = new Headers({
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": signed.amzDate,
      authorization: signed.authorization,
    });
    if (contentType) headers.set("content-type", contentType);
    try {
      const init: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      };
      if (method !== "GET" && method !== "HEAD" && body) {
        init.body = body as unknown as BodyInit;
      }
      return await fetch(url, init);
    } catch (error) {
      throw new StorageError(
        "STORAGE_UNAVAILABLE",
        `Storage request failed: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Idempotent bucket creation. S3Mock (and R2 with a bucket-admin credential)
   * accept PUT /<bucket>. Production R2 buckets should be pre-provisioned; this
   * is not part of the media request path.
   */
  async ensureBucket(capability: StorageCapability): Promise<void> {
    const bucket = this.bucketFor(capability);
    const url = new URL(`${this.endpoint}/${bucket}`);
    const response = await this.send("PUT", url, undefined, undefined);
    if (response.status !== 200 && response.status !== 409) {
      throw new StorageError(
        "BUCKET_ENSURE_FAILED",
        `Bucket ensure failed with HTTP ${response.status}.`,
        response.status,
      );
    }
  }

  async putObject(input: PutObjectInput): Promise<void> {
    if (input.ifNoneMatch) {
      const existing = await this.headObject({
        capability: input.capability,
        key: input.key,
      });
      if (existing) throw new StorageObjectExistsError(input.key);
    }
    const url = this.objectUrl(input.capability, input.key);
    const response = await this.send(
      "PUT",
      url,
      input.body,
      input.contentType ?? "application/octet-stream",
    );
    if (response.status !== 200) {
      throw new StorageError(
        "PUT_FAILED",
        `Storage PUT failed with HTTP ${response.status}.`,
        response.status,
      );
    }
  }

  async getObject(input: {
    capability: StorageCapability;
    key: string;
    maxBytes: number;
  }): Promise<{ body: Uint8Array; byteSize: number; etag: string | null }> {
    const url = this.objectUrl(input.capability, input.key);
    const response = await this.send("GET", url, undefined, undefined);
    if (response.status === 404) {
      throw new StorageError("OBJECT_NOT_FOUND", "Object not found.", 404);
    }
    if (response.status !== 200) {
      throw new StorageError(
        "GET_FAILED",
        `Storage GET failed with HTTP ${response.status}.`,
        response.status,
      );
    }
    const declaredLength = Number(
      response.headers.get("content-length") ?? "0",
    );
    if (declaredLength > input.maxBytes) {
      throw new StorageError(
        "OBJECT_TOO_LARGE",
        "Object exceeds the allowed size.",
        413,
      );
    }
    // Stream with a hard cap; never buffer more than maxBytes even when the
    // declared Content-Length is absent or lies.
    const reader = response.body?.getReader();
    if (!reader) {
      throw new StorageError("GET_FAILED", "Storage response has no body.");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!chunk.value) continue;
        total += chunk.value.byteLength;
        if (total > input.maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new StorageError(
            "OBJECT_TOO_LARGE",
            "Object exceeds the allowed size.",
            413,
          );
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      body,
      byteSize: body.byteLength,
      etag: response.headers.get("etag"),
    };
  }

  async headObject(input: {
    capability: StorageCapability;
    key: string;
  }): Promise<ObjectStat | null> {
    const url = this.objectUrl(input.capability, input.key);
    const response = await this.send("HEAD", url, undefined, undefined);
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new StorageError(
        "HEAD_FAILED",
        `Storage HEAD failed with HTTP ${response.status}.`,
        response.status,
      );
    }
    const byteSize = Number(response.headers.get("content-length") ?? "0");
    if (!Number.isSafeInteger(byteSize) || byteSize < 0) {
      throw new StorageError("INVALID_OBJECT_SIZE", "Invalid object size.");
    }
    const etag = response.headers.get("etag");
    return { byteSize, etag: etag ? etag.replace(/^"|"$/g, "") : null };
  }

  async deleteObject(input: {
    capability: StorageCapability;
    key: string;
  }): Promise<void> {
    const url = this.objectUrl(input.capability, input.key);
    const response = await this.send("DELETE", url, undefined, undefined);
    if (
      response.status !== 204 &&
      response.status !== 200 &&
      response.status !== 404
    ) {
      throw new StorageError(
        "DELETE_FAILED",
        `Storage DELETE failed with HTTP ${response.status}.`,
        response.status,
      );
    }
  }

  async createPresignedPutUrl(input: PresignPutInput): Promise<PresignedPut> {
    if (
      !Number.isInteger(input.expiresInSeconds) ||
      input.expiresInSeconds < 1 ||
      input.expiresInSeconds > 3600
    ) {
      throw new StorageError(
        "INVALID_EXPIRY",
        "Presigned URL expiry must be between 1 and 3600 seconds.",
      );
    }
    const url = this.objectUrl(input.capability, input.key);
    const now = new Date();
    const { amzDate, dateStamp } = amzDateParts(now);
    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const query: Record<string, string> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.accessKeyId}/${credentialScope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(input.expiresInSeconds),
      "X-Amz-SignedHeaders": "host",
    };
    const canonicalQuery = Object.keys(query)
      .sort()
      .map((name) => `${awsEncode(name)}=${awsEncode(query[name]!)}`)
      .join("&");
    const signature = signRequest({
      method: "PUT",
      canonicalUri: url.pathname,
      canonicalQuery,
      host: url.host,
      headersToSign: { host: url.host },
      payloadHash: "UNSIGNED-PAYLOAD",
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      now,
    }).authorization.split("Signature=")[1]!;
    return {
      url: `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`,
      method: "PUT",
      expiresAt: new Date(
        now.getTime() + input.expiresInSeconds * 1000,
      ).toISOString(),
    };
  }
}

export function createS3CompatibleStorage(
  config: S3CompatibleConfig,
): S3CompatibleStorage {
  return new S3CompatibleStorage(config);
}
