import { createHash } from "node:crypto";
import {
  generateUnpredictableKey,
  S3CompatibleStorage,
  type MediaObjectStorage,
} from "@ibb/storage-s3";
import sharp from "sharp";
import type {
  MediaBytesResult,
  MediaFormat,
  MediaObjectStore,
  MediaProcessingLimits,
  MediaScanner,
  MediaTranscoder,
} from "@ibb/auth/media-worker";

/**
 * Dedicated media worker app wiring: Sharp decode/re-encode (bounded) plus
 * private S3 object store and malware scanner adapters. The lifecycle/lease
 * state machine lives in `@ibb/auth/media-worker`; the native decoder stays in
 * this worker process so CMS/Next never loads Sharp or worker credentials.
 */

const WORKER_MAX_INPUT_BYTES = 25 * 1024 * 1024;
const WORKER_INTERVAL_MS = 15_000;

const MIME_BY_FORMAT: Record<MediaFormat, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

type SharpMetadata = import("sharp").Metadata;
type SharpOutputInfo = import("sharp").OutputInfo;
type SharpFormatOptions =
  | import("sharp").JpegOptions
  | import("sharp").PngOptions
  | import("sharp").WebpOptions;

export interface MediaWorkerHandle {
  stop: () => Promise<void>;
}

export interface MediaWorkerOptions {
  connectionString: string;
  store: MediaObjectStore;
  scanner: MediaScanner;
  intervalMs?: number;
  workerIdentity?: string;
  maxJobs?: number;
  leaseMs?: number;
  maxAttempts?: number;
  log?: (event: Record<string, unknown>) => void;
}

export interface MediaWorkerDependencies {
  store: MediaObjectStore;
  scanner: MediaScanner;
  transcoder: MediaTranscoder;
}

function workerError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Conservative magic-byte classification before any decoder runs. */
export function detectMediaFormat(buffer: Buffer): {
  format: MediaFormat | null;
  detected: string;
  executable: boolean;
} {
  const head = buffer.subarray(0, 4096);
  const ascii = head.toString("latin1").toLowerCase();
  const hex = head.subarray(0, 12).toString("hex");

  if (buffer.length === 0) {
    return { format: null, detected: "empty", executable: false };
  }
  if (head.subarray(0, 3).toString("hex") === "ffd8ff") {
    return { format: "jpeg", detected: "jpeg", executable: false };
  }
  if (head.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") {
    return { format: "png", detected: "png", executable: false };
  }
  if (
    head.subarray(0, 4).toString("ascii") === "RIFF" &&
    head.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { format: "webp", detected: "webp", executable: false };
  }

  if (
    head.subarray(0, 2).toString("latin1") === "MZ" ||
    hex.startsWith("7f454c46") ||
    hex.startsWith("feedface") ||
    hex.startsWith("cefaedfe") ||
    hex.startsWith("feedfacf") ||
    hex.startsWith("cffaedfe") ||
    hex.startsWith("cafebabe") ||
    ascii.startsWith("#!")
  ) {
    return { format: null, detected: "executable", executable: true };
  }

  let detected = "unknown";
  if (ascii.startsWith("gif87a") || ascii.startsWith("gif89a"))
    detected = "gif";
  else if (ascii.startsWith("bm")) detected = "bmp";
  else if (ascii.startsWith("ii*") || ascii.startsWith("mm")) detected = "tiff";
  else if (ascii.startsWith("%pdf")) detected = "pdf";
  else if (hex.startsWith("504b0304")) detected = "zip";
  else if (head.subarray(4, 8).toString("ascii") === "ftyp")
    detected = "isobmff";

  const trimmed = ascii.replace(/^\ufeff/, "").trimStart();
  if (
    trimmed.startsWith("<svg") ||
    (trimmed.startsWith("<?xml") && trimmed.includes("<svg")) ||
    trimmed.includes("<svg")
  ) {
    detected = "svg";
  } else if (
    trimmed.startsWith("<!doctype html") ||
    trimmed.startsWith("<html")
  ) {
    detected = "html";
  }

  return { format: null, detected, executable: false };
}

function expectedFormatFromMime(
  mime: string,
  detected: MediaFormat,
): MediaFormat | null {
  const normalized = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  for (const format of Object.keys(MIME_BY_FORMAT) as MediaFormat[]) {
    if (normalized === MIME_BY_FORMAT[format]) return format;
  }
  // Preserve the detected format only when the declared MIME is unusable.
  return detected;
}

function isPixelLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return (
    message.includes("pixel limit") || message.includes("limitinputpixels")
  );
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(workerError("PROCESSING_TIMEOUT", `timeout:${label}`)),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function outputOptions(format: MediaFormat): SharpFormatOptions {
  switch (format) {
    case "jpeg":
      return { quality: 82, progressive: true, mozjpeg: true };
    case "png":
      return { compressionLevel: 9, adaptiveFiltering: true };
    case "webp":
      return { quality: 82, effort: 4 };
  }
}

/**
 * Validate magic bytes/limits, then decode and re-encode with Sharp. All
 * metadata (GPS/EXIF/IPTC/XMP/orientation) is dropped by re-encoding without
 * `withMetadata`; orientation is baked in and the output is freshly encoded.
 * The input is always a Buffer: the decoder never fetches a URL.
 */
export async function processMediaBytes(
  source: Buffer,
  options: {
    declaredMime: string;
    limits: MediaProcessingLimits;
  },
): Promise<MediaBytesResult> {
  const { limits } = options;
  if (source.length === 0) {
    return { ok: false, code: "EMPTY_INPUT", retryable: false };
  }
  if (source.length > limits.maxInputBytes) {
    return { ok: false, code: "INPUT_BYTE_LIMIT", retryable: false };
  }

  const magic = detectMediaFormat(source);
  if (magic.executable) {
    return { ok: false, code: "DISGUISED_EXECUTABLE", retryable: false };
  }
  if (magic.detected === "svg") {
    return { ok: false, code: "SVG_NOT_ALLOWED", retryable: false };
  }
  if (!magic.format) {
    return { ok: false, code: "FORMAT_NOT_ALLOWED", retryable: false };
  }
  if (
    magic.format !== expectedFormatFromMime(options.declaredMime, magic.format)
  ) {
    return { ok: false, code: "FORMAT_MISMATCH", retryable: false };
  }

  const inputOptions = {
    limitInputPixels: limits.maxPixels,
    sequentialRead: true,
    failOn: "error" as const,
    animated: false,
    pages: 1,
  };

  let metadata: SharpMetadata;
  try {
    metadata = await withTimeout(
      sharp(source, inputOptions).metadata(),
      limits.processingTimeoutMs,
      "metadata",
    );
  } catch (error) {
    if (isPixelLimitError(error)) {
      return { ok: false, code: "PIXEL_LIMIT", retryable: false };
    }
    if (
      error instanceof Error &&
      (error as Error & { code?: string }).code === "PROCESSING_TIMEOUT"
    ) {
      return { ok: false, code: "PROCESSING_TIMEOUT", retryable: true };
    }
    return { ok: false, code: "MALFORMED_MEDIA", retryable: false };
  }

  if (metadata.format !== magic.format) {
    return { ok: false, code: "FORMAT_MISMATCH", retryable: false };
  }
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width <= 0 || height <= 0) {
    return { ok: false, code: "MALFORMED_MEDIA", retryable: false };
  }
  if (width > limits.maxDimension || height > limits.maxDimension) {
    return { ok: false, code: "DIMENSION_LIMIT", retryable: false };
  }
  const pages = metadata.pages ?? 1;
  if (pages > limits.maxFrames) {
    return { ok: false, code: "FRAME_LIMIT", retryable: false };
  }
  if (!(width * height * pages <= limits.maxPixels)) {
    return { ok: false, code: "PIXEL_LIMIT", retryable: false };
  }

  let output: { data: Buffer; info: SharpOutputInfo };
  try {
    const pipeline = sharp(source, inputOptions)
      // Bake orientation, which also removes the orientation tag.
      .rotate()
      .toFormat(magic.format, outputOptions(magic.format));
    output = await withTimeout(
      pipeline.toBuffer({ resolveWithObject: true }),
      limits.processingTimeoutMs,
      "reencode",
    );
  } catch (error) {
    if (isPixelLimitError(error)) {
      return { ok: false, code: "PIXEL_LIMIT", retryable: false };
    }
    if (
      error instanceof Error &&
      (error as Error & { code?: string }).code === "PROCESSING_TIMEOUT"
    ) {
      return { ok: false, code: "PROCESSING_TIMEOUT", retryable: true };
    }
    return { ok: false, code: "MALFORMED_MEDIA", retryable: false };
  }

  if (output.data.length > limits.maxOutputBytes) {
    return { ok: false, code: "OUTPUT_BYTE_LIMIT", retryable: false };
  }
  if (!output.info.width || !output.info.height) {
    return { ok: false, code: "MALFORMED_MEDIA", retryable: false };
  }

  return {
    ok: true,
    bytes: output.data,
    checksum: sha256Hex(output.data),
    format: magic.format,
    mime: MIME_BY_FORMAT[magic.format],
    width: output.info.width,
    height: output.info.height,
  };
}

/** Sharp transcoder port consumed by the lifecycle. */
export function createSharpMediaTranscoder(): MediaTranscoder {
  return {
    transcode: (input) =>
      processMediaBytes(input.bytes, {
        declaredMime: input.declaredMime,
        limits: input.limits,
      }),
  };
}

/** Adapter from Lane A's private S3 abstraction to the lifecycle port. */
export function createS3MediaObjectStore(
  storage: MediaObjectStorage,
): MediaObjectStore {
  return {
    async readSource({ quarantineKey }) {
      const object = await storage.getObject({
        capability: "quarantine",
        key: quarantineKey,
        maxBytes: WORKER_MAX_INPUT_BYTES,
      });
      return Buffer.from(object.body);
    },
    async writeVariant({ format, bytes }) {
      const storageKey = generateUnpredictableKey("variants");
      await storage.putObject({
        capability: "variants",
        key: storageKey,
        body: bytes,
        contentType: MIME_BY_FORMAT[format],
        ifNoneMatch: true,
      });
      return { storageKey };
    },
    async deleteVariant(storageKey) {
      await storage.deleteObject({ capability: "variants", key: storageKey });
    },
  };
}

/**
 * HTTP malware scanner adapter. Any transport/shape failure is reported as
 * `unavailable` so the lifecycle retries and then fails closed; only an
 * explicit `{status:"clean"}` permits decode.
 */
export function createHttpMediaScanner(input: {
  url: string;
  timeoutMs: number;
}): MediaScanner {
  return {
    async scan({ assetId, bytes }) {
      let response: Response;
      try {
        response = await fetch(input.url, {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "x-media-asset-id": assetId,
          },
          body: bytes as unknown as BodyInit,
          signal: AbortSignal.timeout(input.timeoutMs),
        });
      } catch {
        return { status: "unavailable", reason: "SCANNER_UNREACHABLE" };
      }
      if (!response.ok) {
        return {
          status: "unavailable",
          reason: `SCANNER_HTTP_${response.status}`,
        };
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return { status: "unavailable", reason: "SCANNER_BAD_RESPONSE" };
      }
      const status = (payload as { status?: unknown } | null)?.status;
      if (status === "clean") return { status: "clean" };
      if (status === "infected") {
        const signature = (payload as { signature?: unknown } | null)
          ?.signature;
        return {
          status: "infected",
          ...(typeof signature === "string" ? { signature } : {}),
        };
      }
      if (status === "test") return { status: "test" };
      return { status: "unavailable", reason: "SCANNER_INDETERMINATE" };
    },
  };
}

/** Scanner that fails closed when no scanner service is configured. */
export function createUnconfiguredMediaScanner(): MediaScanner {
  return {
    async scan() {
      return { status: "unavailable", reason: "SCANNER_NOT_CONFIGURED" };
    },
  };
}

interface MediaStorageEnvironment {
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

function createMediaStorageFromEnv(
  env: MediaStorageEnvironment,
): MediaObjectStorage {
  const isProduction = env.NODE_ENV === "production";
  const endpoint = env.MEDIA_STORAGE_ENDPOINT ?? env.S3MOCK_ENDPOINT;
  if (!endpoint && isProduction) {
    throw new Error("MEDIA_STORAGE_ENDPOINT must be configured in production.");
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
    endpoint: endpoint ?? "http://127.0.0.1:9090",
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

/**
 * Isolated media processing worker. Runs as the dedicated `worker_media`
 * database identity and receives only private storage + scanner + transcoder
 * dependencies. It never loads CMS sessions, CMS credentials or publication
 * code.
 */
export function startMediaWorker(
  options: MediaWorkerOptions,
): MediaWorkerHandle {
  const workerIdentity =
    options.workerIdentity ?? `worker_media:${process.pid}`;
  const intervalMs = options.intervalMs ?? WORKER_INTERVAL_MS;
  const log = options.log ?? ((event) => console.info(JSON.stringify(event)));
  let running = false;
  let stopped = false;
  let pool: { end: () => Promise<void> } | undefined;

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      // Lazy import keeps the CMS auth barrel (and Sharp) out of unrelated
      // import graphs and lets the worker boot without the lifecycle module.
      const [{ createServerDatabasePool }, lifecycle] = await Promise.all([
        import("@ibb/db/server"),
        import("@ibb/auth/media-worker"),
      ]);
      const { db, pool: createdPool } = createServerDatabasePool(
        options.connectionString,
      );
      pool ??= createdPool;
      const summary = await lifecycle.runMediaJobs(db, {
        store: options.store,
        scanner: options.scanner,
        transcoder: createSharpMediaTranscoder(),
        workerIdentity,
        ...(options.maxJobs !== undefined ? { maxJobs: options.maxJobs } : {}),
        ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
        ...(options.maxAttempts !== undefined
          ? { maxAttempts: options.maxAttempts }
          : {}),
        log,
      });
      if (
        summary.claimed > 0 ||
        summary.succeeded.length > 0 ||
        summary.rejected.length > 0 ||
        summary.retried.length > 0 ||
        summary.failed.length > 0
      ) {
        log({ event: "media.run", workerIdentity, ...summary });
      }
    } catch (error) {
      log({
        event: "media.error",
        workerIdentity,
        message: error instanceof Error ? error.message : "unknown",
      });
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();
  void tick();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await pool?.end();
    },
  };
}

/**
 * Builds the worker from environment configuration. Missing scanner config is
 * a fail-closed state (jobs retry then fail, never ready); missing storage
 * config in production throws instead of silently using loopback.
 */
export function startMediaWorkerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): MediaWorkerHandle | null {
  const connectionString = env.WORKER_MEDIA_DATABASE_URL?.trim();
  if (!connectionString) return null;
  assertWorkerConnectionIsScoped(connectionString);

  const storage = createMediaStorageFromEnv(env as MediaStorageEnvironment);
  const scanner = env.MEDIA_SCANNER_URL?.trim()
    ? createHttpMediaScanner({
        url: env.MEDIA_SCANNER_URL.trim(),
        timeoutMs: 15_000,
      })
    : createUnconfiguredMediaScanner();

  const parsed = Number.parseInt(env.MEDIA_WORKER_INTERVAL_MS ?? "", 10);
  return startMediaWorker({
    connectionString,
    store: createS3MediaObjectStore(storage),
    scanner,
    ...(Number.isSafeInteger(parsed) && parsed >= 1_000
      ? { intervalMs: parsed }
      : {}),
    ...(env.MEDIA_WORKER_IDENTITY
      ? { workerIdentity: env.MEDIA_WORKER_IDENTITY }
      : {}),
  });
}

/** Reject CMS/portal/admin credentials at the boundary before connecting. */
export function assertWorkerConnectionIsScoped(connectionString: string): void {
  let user: string;
  try {
    user = decodeURIComponent(new URL(connectionString).username);
  } catch {
    throw new Error("WORKER_MEDIA_DATABASE_URL is not a valid connection URL.");
  }
  if (!/^worker_media\b/.test(user)) {
    throw new Error(
      "WORKER_MEDIA_DATABASE_URL must use the dedicated worker_media identity.",
    );
  }
}

// Bound libvips concurrency/memory and avoid cross-asset cache growth.
sharp.concurrency(1);
sharp.cache(false);
