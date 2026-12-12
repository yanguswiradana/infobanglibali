import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { recordAuthAuditEvent, type CmsDatabase } from "@ibb/db";

/**
 * MED-02 media processing lifecycle (claim → scan → transcode → ready).
 *
 * This module owns only the bounded job/asset lifecycle and the trust
 * boundaries. The Sharp decoder lives in `apps/worker/src/media-worker.ts`
 * (the dedicated worker process) behind the injected `MediaTranscoder` port,
 * so no CMS/Next import path ever loads a native image decoder. The lifecycle
 * requires the `worker_media` database identity and fails closed without an
 * object store, scanner and transcoder.
 */

export const MEDIA_ASSET_STATES = [
  "pending",
  "quarantined",
  "scanning",
  "processing",
  "ready",
  "rejected",
  "failed",
  "archived",
] as const;
export type MediaAssetState = (typeof MEDIA_ASSET_STATES)[number];

/** Matches the 011 `media_processing_jobs.state` CHECK constraint. */
export const MEDIA_JOB_STATES = [
  "queued",
  "processing",
  "ready",
  "rejected",
  "failed",
  "cancelled",
] as const;
export type MediaJobState = (typeof MEDIA_JOB_STATES)[number];

/** Launch image allowlist. SVG/GIF/AVIF/video/PDF/executables are rejected. */
export const MEDIA_FORMATS = ["jpeg", "png", "webp"] as const;
export type MediaFormat = (typeof MEDIA_FORMATS)[number];

export const MEDIA_FORMAT_MIME: Record<MediaFormat, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

export interface MediaProcessingLimits {
  maxInputBytes: number;
  maxOutputBytes: number;
  maxPixels: number;
  maxDimension: number;
  maxFrames: number;
  processingTimeoutMs: number;
  scannerTimeoutMs: number;
}

export const DEFAULT_MEDIA_LIMITS: MediaProcessingLimits = {
  maxInputBytes: 25 * 1024 * 1024,
  maxOutputBytes: 30 * 1024 * 1024,
  maxPixels: 40_000_000,
  maxDimension: 12_000,
  maxFrames: 1,
  processingTimeoutMs: 20_000,
  scannerTimeoutMs: 15_000,
};

export const MEDIA_MAX_JOBS_PER_TICK = 5;
export const MEDIA_LEASE_MS = 60_000;
export const MEDIA_MAX_ATTEMPTS = 3;

export type MediaBytesResult =
  | {
      ok: true;
      bytes: Buffer;
      checksum: string;
      format: MediaFormat;
      mime: string;
      width: number;
      height: number;
    }
  | { ok: false; code: string; retryable: boolean };

/**
 * Decoder boundary implemented by the worker app (Sharp). It must bound
 * bytes/magic/pixels/frames/time and strip all GPS/EXIF/private metadata.
 */
export interface MediaTranscoder {
  transcode(input: {
    bytes: Buffer;
    declaredMime: string;
    limits: MediaProcessingLimits;
  }): Promise<MediaBytesResult>;
}

/** Private object storage boundary (Lane A's S3 package adapter). */
export interface MediaObjectStore {
  /** Read the finalized private quarantine object for an asset. */
  readSource(input: {
    assetId: string;
    quarantineKey: string;
  }): Promise<Buffer>;
  /**
   * Persist an immutable processed variant under an unpredictable, private
   * key. Implementations must fail instead of overwriting an existing object.
   */
  writeVariant(input: {
    assetId: string;
    version: number;
    checksum: string;
    format: MediaFormat;
    bytes: Buffer;
  }): Promise<{ storageKey: string }>;
  /** Cleanup a partially written variant after a failed database commit. */
  deleteVariant(storageKey: string): Promise<void>;
}

export type MediaScanVerdict =
  | { status: "clean" }
  | { status: "infected"; signature?: string }
  | { status: "unavailable"; reason?: string }
  | { status: "test" };

/** Malware scanner boundary. Any non-clean verdict fails closed. */
export interface MediaScanner {
  scan(input: { assetId: string; bytes: Buffer }): Promise<MediaScanVerdict>;
}

export interface MediaWorkerSummary {
  claimed: number;
  succeeded: string[];
  rejected: Array<{ id: string; code: string }>;
  retried: Array<{ id: string; code: string }>;
  failed: Array<{ id: string; code: string }>;
  skipped: string[];
}

export interface RunMediaJobsOptions {
  store: MediaObjectStore;
  scanner: MediaScanner;
  transcoder: MediaTranscoder;
  workerIdentity: string;
  now?: Date;
  maxJobs?: number;
  leaseMs?: number;
  maxAttempts?: number;
  limits?: Partial<MediaProcessingLimits>;
  log?: (event: Record<string, unknown>) => void;
}

interface MediaAssetRow {
  id: string;
  state: MediaAssetState;
  checksum: string;
  byte_size: string | number;
  mime_guessed: string;
  quarantine_key: string;
  version: number;
  width: number | null;
  height: number | null;
}

interface MediaJobRow {
  id: string;
  asset_id: string;
  state: MediaJobState;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  attempt_count: number;
  last_error: string | null;
  idempotency_key: string;
}

interface MediaVariantRow {
  id: string;
  asset_id: string;
  asset_version: number;
  variant: string;
  width: number | null;
  height: number | null;
  format: string;
  mime: string;
  checksum: string | null;
  byte_size: string | number;
  storage_key: string;
  state: string;
}

type SqlExecutor = Pick<CmsDatabase, "execute">;

const WORKER_IDENTITY_PATTERN = /^worker_media:[A-Za-z0-9._:-]{3,120}$/;

const JOB_COLUMNS = sql`
  id, asset_id, state, lease_owner, lease_expires_at, attempt_count,
  last_error, idempotency_key
`;

const ASSET_COLUMNS = sql`
  id, state, checksum, byte_size, mime_guessed, quarantine_key, version,
  width, height
`;

const VARIANT_COLUMNS = sql`
  id, asset_id, asset_version, variant, width, height, format, mime,
  checksum, byte_size, storage_key, state
`;

function workerError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error
    ? (error as Error & { code?: string }).code
    : undefined;
}

class LeaseLostError extends Error {
  readonly stage: string;
  constructor(stage = "unknown") {
    super("MEDIA_LEASE_LOST");
    this.name = "LeaseLostError";
    this.stage = stage;
  }
}

class MediaTimeoutError extends Error {
  constructor(label: string) {
    super(`MEDIA_TIMEOUT:${label}`);
    this.name = "MediaTimeoutError";
  }
}

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new MediaTimeoutError(label)), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function assertWorkerIdentity(workerIdentity: string): void {
  if (!WORKER_IDENTITY_PATTERN.test(workerIdentity)) {
    throw workerError(
      "INVALID_WORKER_IDENTITY",
      "workerIdentity must be a dedicated worker_media:<name> identity.",
    );
  }
}

/**
 * Fail closed unless the connected role is the dedicated `worker_media`
 * identity. Scanner/decoder code must never run under CMS/admin credentials.
 */
export async function assertWorkerDatabaseRole(
  db: SqlExecutor,
  expectedRole = "worker_media",
): Promise<void> {
  const result = await db.execute(sql`SELECT current_user AS role`);
  const role = (result.rows as Array<{ role?: string }>)[0]?.role;
  if (role !== expectedRole) {
    throw workerError(
      "UNSCOPED_DATABASE_IDENTITY",
      `Media worker requires the ${expectedRole} database identity (got ${role ?? "unknown"}).`,
    );
  }
}

interface AuditInput {
  action: string;
  targetType: "media_job" | "media_asset";
  targetId: string;
  outcome: "allowed" | "denied" | "error";
  diff: Record<string, unknown>;
}

async function writeAudit(
  executor: SqlExecutor,
  job: MediaJobRow,
  input: AuditInput,
): Promise<void> {
  await recordAuthAuditEvent(executor, {
    actorUserId: null,
    actorActiveGrantId: null,
    actorActiveRole: "worker_media",
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    outcome: input.outcome,
    traceId: `media-job:${job.id}`,
    // Redacted evidence only: no bytes, storage keys, signed URLs or creds.
    redactedDiff: { jobId: job.id, assetId: job.asset_id, ...input.diff },
  });
}

async function loadAsset(
  executor: SqlExecutor,
  assetId: string,
): Promise<MediaAssetRow | undefined> {
  const result = await executor.execute(sql`
    SELECT ${ASSET_COLUMNS}
      FROM private_core.media_assets
     WHERE id = ${assetId}::uuid
  `);
  return (result.rows as unknown as MediaAssetRow[])[0];
}

async function findReadyVariant(
  executor: SqlExecutor,
  assetId: string,
  version: number,
): Promise<MediaVariantRow | undefined> {
  const result = await executor.execute(sql`
    SELECT ${VARIANT_COLUMNS}
      FROM private_core.media_variants
     WHERE asset_id = ${assetId}::uuid
       AND asset_version = ${version}
       AND variant = 'processed'
  `);
  const variant = (result.rows as unknown as MediaVariantRow[])[0];
  return variant?.state === "ready" ? variant : undefined;
}

async function setAssetState(
  executor: SqlExecutor,
  job: MediaJobRow,
  workerIdentity: string,
  now: Date,
  state: MediaAssetState,
): Promise<void> {
  const result = await executor.execute(sql`
    UPDATE private_core.media_assets AS asset
       SET state = ${state}
     WHERE asset.id = ${job.asset_id}::uuid
       AND asset.state NOT IN ('archived', 'ready', 'rejected')
       AND EXISTS (
         SELECT 1
           FROM private_core.media_processing_jobs AS jobs
          WHERE jobs.id = ${job.id}::uuid
            AND jobs.state = 'processing'
            AND jobs.lease_owner = ${workerIdentity}
            AND jobs.lease_expires_at > ${now}::timestamptz
       )
    RETURNING asset.id
  `);
  if (result.rows.length === 0) throw new LeaseLostError("asset-state");
}

async function markJobTerminal(
  executor: SqlExecutor,
  job: MediaJobRow,
  workerIdentity: string,
  state: Exclude<MediaJobState, "queued" | "processing">,
  code: string | null,
): Promise<void> {
  await executor.execute(sql`
    UPDATE private_core.media_processing_jobs
       SET state = ${state}, lease_owner = NULL, lease_expires_at = NULL,
           last_error = ${code}
     WHERE id = ${job.id}::uuid
       AND state = 'processing'
       AND lease_owner = ${workerIdentity}
  `);
}

interface ReadyAssetMetadata {
  width: number;
  height: number;
  checksum: string;
  byteSize: number;
  mime: string;
}

async function markAssetTerminal(
  executor: SqlExecutor,
  assetId: string,
  state: "ready" | "rejected" | "failed",
  ready?: ReadyAssetMetadata,
): Promise<void> {
  if (state === "ready" && ready) {
    // The 011 asset trigger permits the dedicated worker to replace the
    // pre-scan checksum/size/mime exactly once, in the UPDATE that sets ready.
    const result = await executor.execute(sql`
      UPDATE private_core.media_assets
         SET state = 'ready',
             width = COALESCE(width, ${ready.width}),
             height = COALESCE(height, ${ready.height}),
             checksum = COALESCE(${ready.checksum}, checksum),
             byte_size = COALESCE(${ready.byteSize}, byte_size),
             mime_guessed = COALESCE(${ready.mime}, mime_guessed)
       WHERE id = ${assetId}::uuid
         AND state NOT IN ('archived')
      RETURNING id
    `);
    if (result.rows.length === 0) throw new LeaseLostError("asset-ready");
    return;
  }
  await executor.execute(sql`
    UPDATE private_core.media_assets
       SET state = ${state}
     WHERE id = ${assetId}::uuid
       AND state NOT IN ('archived', 'ready')
  `);
}

async function releaseForRetry(
  executor: SqlExecutor,
  job: MediaJobRow,
  workerIdentity: string,
  code: string,
): Promise<void> {
  await executor.execute(sql`
    UPDATE private_core.media_processing_jobs
       SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL,
           last_error = ${code}
     WHERE id = ${job.id}::uuid
       AND state = 'processing'
       AND lease_owner = ${workerIdentity}
  `);
  await executor.execute(sql`
    UPDATE private_core.media_assets
       SET state = 'quarantined'
     WHERE id = ${job.asset_id}::uuid
       AND state IN ('pending', 'quarantined', 'scanning', 'processing')
  `);
}

type ExecutionOutcome =
  | { outcome: "succeeded"; id: string }
  | { outcome: "rejected"; id: string; code: string }
  | { outcome: "retried"; id: string; code: string }
  | { outcome: "failed"; id: string; code: string }
  | { outcome: "skipped"; id: string };

export async function runMediaJobs(
  db: CmsDatabase,
  options: RunMediaJobsOptions,
): Promise<MediaWorkerSummary> {
  assertWorkerIdentity(options.workerIdentity);
  await assertWorkerDatabaseRole(db);
  const now = options.now ?? new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw workerError("INVALID_NOW", "now must be a valid timestamp.");
  }
  const leaseMs = options.leaseMs ?? MEDIA_LEASE_MS;
  const maxJobs = options.maxJobs ?? MEDIA_MAX_JOBS_PER_TICK;
  const maxAttempts = options.maxAttempts ?? MEDIA_MAX_ATTEMPTS;
  const limits = { ...DEFAULT_MEDIA_LIMITS, ...options.limits };
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  const claimed = await db.transaction(async (tx) => {
    const claimedResult = await tx.execute(sql`
      UPDATE private_core.media_processing_jobs
         SET state = 'processing',
             lease_owner = ${options.workerIdentity},
             lease_expires_at = ${leaseExpiresAt}::timestamptz,
             attempt_count = attempt_count + 1,
             last_error = NULL
       WHERE id IN (
         SELECT id
           FROM private_core.media_processing_jobs
          WHERE (state = 'queued'
                 OR (state = 'processing'
                     AND lease_expires_at IS NOT NULL
                     AND lease_expires_at <= ${now}::timestamptz))
            AND attempt_count < ${maxAttempts}
          ORDER BY created_at ASC, id ASC
          LIMIT ${maxJobs}
          FOR UPDATE SKIP LOCKED
       )
       RETURNING ${JOB_COLUMNS}
    `);
    const rows = claimedResult.rows as unknown as MediaJobRow[];
    for (const row of rows) {
      await writeAudit(tx, row, {
        action: "media.job.claimed",
        targetType: "media_job",
        targetId: row.id,
        outcome: "allowed",
        diff: {
          leaseExpiresAt: leaseExpiresAt.toISOString(),
          attempt: row.attempt_count,
        },
      });
    }
    return rows;
  });

  const summary: MediaWorkerSummary = {
    claimed: claimed.length,
    succeeded: [],
    rejected: [],
    retried: [],
    failed: [],
    skipped: [],
  };

  for (const job of claimed) {
    const result = await executeLeasedJob(db, job, {
      ...options,
      now,
      maxAttempts,
      limits,
    });
    switch (result.outcome) {
      case "succeeded":
        summary.succeeded.push(result.id);
        break;
      case "rejected":
        summary.rejected.push({ id: result.id, code: result.code });
        break;
      case "retried":
        summary.retried.push({ id: result.id, code: result.code });
        break;
      case "failed":
        summary.failed.push({ id: result.id, code: result.code });
        break;
      case "skipped":
        summary.skipped.push(result.id);
        break;
    }
  }
  return summary;
}

async function executeLeasedJob(
  db: CmsDatabase,
  job: MediaJobRow,
  options: RunMediaJobsOptions & {
    now: Date;
    maxAttempts: number;
    limits: MediaProcessingLimits;
  },
): Promise<ExecutionOutcome> {
  const { now, workerIdentity } = options;
  const log = options.log ?? (() => undefined);

  const asset = await loadAsset(db, job.asset_id);
  if (!asset) {
    await db.transaction(async (tx) => {
      await markJobTerminal(
        tx,
        job,
        workerIdentity,
        "failed",
        "ASSET_NOT_FOUND",
      );
      await writeAudit(tx, job, {
        action: "media.job.failed",
        targetType: "media_job",
        targetId: job.id,
        outcome: "error",
        diff: { code: "ASSET_NOT_FOUND" },
      });
    });
    return { outcome: "failed", id: job.id, code: "ASSET_NOT_FOUND" };
  }

  // Idempotent replay: a committed ready variant means no re-processing.
  if (asset.state === "ready") {
    const existing = await findReadyVariant(db, asset.id, asset.version);
    if (existing) {
      await db.transaction(async (tx) => {
        await markJobTerminal(tx, job, workerIdentity, "ready", null);
        await writeAudit(tx, job, {
          action: "media.job.succeeded",
          targetType: "media_job",
          targetId: job.id,
          outcome: "allowed",
          diff: { replay: true, checksum: existing.checksum },
        });
      });
      return { outcome: "succeeded", id: job.id };
    }
    return await failJob(db, job, options, "READY_WITHOUT_VARIANT");
  }
  if (asset.state === "archived") {
    await db.transaction(async (tx) => {
      await markJobTerminal(
        tx,
        job,
        workerIdentity,
        "cancelled",
        "ASSET_ARCHIVED",
      );
      await writeAudit(tx, job, {
        action: "media.job.cancelled",
        targetType: "media_job",
        targetId: job.id,
        outcome: "denied",
        diff: { code: "ASSET_ARCHIVED" },
      });
    });
    return { outcome: "skipped", id: job.id };
  }
  if (asset.state === "rejected") {
    await db.transaction(async (tx) => {
      await markJobTerminal(
        tx,
        job,
        workerIdentity,
        "failed",
        "ASSET_REJECTED",
      );
      await writeAudit(tx, job, {
        action: "media.job.failed",
        targetType: "media_job",
        targetId: job.id,
        outcome: "error",
        diff: { code: "ASSET_REJECTED" },
      });
    });
    return { outcome: "skipped", id: job.id };
  }

  try {
    const existing = await findReadyVariant(db, asset.id, asset.version);
    if (existing) {
      await db.transaction(async (tx) => {
        await markAssetTerminal(tx, asset.id, "ready", {
          width: existing.width ?? 1,
          height: existing.height ?? 1,
          checksum: existing.checksum ?? asset.checksum,
          byteSize: Number(existing.byte_size),
          mime: existing.mime,
        });
        await markJobTerminal(tx, job, workerIdentity, "ready", null);
        await writeAudit(tx, job, {
          action: "media.job.succeeded",
          targetType: "media_job",
          targetId: job.id,
          outcome: "allowed",
          diff: { replay: true, checksum: existing.checksum },
        });
      });
      return { outcome: "succeeded", id: job.id };
    }

    let source: Buffer;
    try {
      source = await options.store.readSource({
        assetId: asset.id,
        quarantineKey: asset.quarantine_key,
      });
    } catch {
      return await retryOrFail(db, job, options, "SOURCE_UNAVAILABLE");
    }
    if (source.length > options.limits.maxInputBytes) {
      return await reject(db, job, options, "INPUT_BYTE_LIMIT");
    }

    // Revalidate the source against the immutable checksum/size recorded at
    // finalize time. A mismatch is a substitution/tamper signal: fail closed.
    const actualChecksum = sha256Hex(source);
    if (actualChecksum !== asset.checksum.toLowerCase()) {
      return await reject(db, job, options, "SOURCE_CHECKSUM_MISMATCH");
    }
    if (Number(asset.byte_size) !== source.length) {
      return await reject(db, job, options, "SOURCE_SIZE_MISMATCH");
    }

    await setAssetState(db, job, workerIdentity, now, "quarantined");
    await setAssetState(db, job, workerIdentity, now, "scanning");

    let verdict: MediaScanVerdict;
    try {
      verdict = await withTimeout(
        options.scanner.scan({ assetId: asset.id, bytes: source }),
        options.limits.scannerTimeoutMs,
        "scanner",
      );
    } catch {
      return await retryOrFail(db, job, options, "SCANNER_UNAVAILABLE");
    }

    if (verdict.status === "infected") {
      log({
        event: "media.scan.infected",
        assetId: asset.id,
        signature: verdict.signature ?? "unknown",
      });
      return await reject(db, job, options, "MALWARE_DETECTED", {
        signature: verdict.signature ?? "unknown",
      });
    }
    if (verdict.status === "test") {
      // A test scanner must never be treated as a production clean verdict.
      return await reject(db, job, options, "TEST_SCANNER_REJECTED");
    }
    if (verdict.status !== "clean") {
      return await retryOrFail(db, job, options, "SCANNER_UNAVAILABLE");
    }

    await setAssetState(db, job, workerIdentity, now, "processing");

    const processed = await options.transcoder.transcode({
      bytes: source,
      declaredMime: asset.mime_guessed,
      limits: options.limits,
    });
    if (!processed.ok) {
      if (processed.retryable) {
        return await retryOrFail(db, job, options, processed.code);
      }
      return await reject(db, job, options, processed.code);
    }
    if (processed.bytes.length > options.limits.maxOutputBytes) {
      return await reject(db, job, options, "OUTPUT_BYTE_LIMIT");
    }

    let written: { storageKey: string };
    try {
      written = await options.store.writeVariant({
        assetId: asset.id,
        version: asset.version,
        checksum: processed.checksum,
        format: processed.format,
        bytes: processed.bytes,
      });
    } catch {
      return await retryOrFail(db, job, options, "VARIANT_WRITE_FAILED");
    }

    try {
      await db.transaction(async (tx) => {
        const lockedJob = await tx.execute(sql`
          SELECT id, state, lease_owner, lease_expires_at
            FROM private_core.media_processing_jobs
           WHERE id = ${job.id}::uuid
           FOR UPDATE
        `);
        const jobRow = (
          lockedJob.rows as unknown as Array<{
            id: string;
            state: MediaJobState;
            lease_owner: string | null;
            lease_expires_at: Date | string | null;
          }>
        )[0];
        if (
          !jobRow ||
          jobRow.state !== "processing" ||
          jobRow.lease_owner !== workerIdentity ||
          !jobRow.lease_expires_at ||
          new Date(jobRow.lease_expires_at).getTime() <= now.getTime()
        ) {
          throw new LeaseLostError("job-check");
        }

        const lockedAsset = await tx.execute(sql`
          SELECT id, state, version
            FROM private_core.media_assets
           WHERE id = ${asset.id}::uuid
           FOR UPDATE
        `);
        const assetRow = (
          lockedAsset.rows as unknown as Array<{
            id: string;
            state: MediaAssetState;
            version: number;
          }>
        )[0];
        if (!assetRow || assetRow.state === "archived") {
          throw new LeaseLostError("asset-check");
        }
        if (assetRow.version !== asset.version) {
          throw workerError(
            "ASSET_VERSION_CHANGED",
            "Asset version changed during processing.",
          );
        }

        const inserted = await tx.execute(sql`
          INSERT INTO private_core.media_variants
            (asset_id, asset_version, variant, width, height, format, mime,
             checksum, byte_size, storage_key, state)
          VALUES (
            ${asset.id}::uuid, ${asset.version}, 'processed',
            ${processed.width}, ${processed.height}, ${processed.format},
            ${processed.mime}, ${processed.checksum},
            ${processed.bytes.length}, ${written.storageKey}, 'ready'
          )
          ON CONFLICT (asset_id, asset_version, variant) DO NOTHING
          RETURNING ${VARIANT_COLUMNS}
        `);
        if (inserted.rows.length === 0) {
          const existingVariant = await findReadyVariant(
            tx,
            asset.id,
            asset.version,
          );
          if (
            !existingVariant ||
            existingVariant.checksum !== processed.checksum ||
            existingVariant.format !== processed.format ||
            Number(existingVariant.byte_size) !== processed.bytes.length
          ) {
            throw workerError(
              "VARIANT_CONFLICT",
              "A conflicting immutable variant already exists.",
            );
          }
        }

        await markAssetTerminal(tx, asset.id, "ready", {
          width: processed.width,
          height: processed.height,
          checksum: processed.checksum,
          byteSize: processed.bytes.length,
          mime: processed.mime,
        });
        // Ready is only committed together with the immutable variant while
        // this worker still holds a live lease.
        await markJobTerminal(tx, job, workerIdentity, "ready", null);
        await writeAudit(tx, job, {
          action: "media.job.succeeded",
          targetType: "media_job",
          targetId: job.id,
          outcome: "allowed",
          diff: {
            checksum: processed.checksum,
            format: processed.format,
            width: processed.width,
            height: processed.height,
            byteSize: processed.bytes.length,
          },
        });
      });
    } catch (error) {
      // Never leave an orphaned private variant after a failed write/commit.
      await options.store
        .deleteVariant(written.storageKey)
        .catch(() => undefined);
      if (error instanceof LeaseLostError) {
        log({
          event: "media.lease_lost",
          stage: "commit",
          reason: error.stage,
          jobId: job.id,
        });
        return { outcome: "skipped", id: job.id };
      }
      const code = errorCode(error);
      if (code === "ASSET_VERSION_CHANGED" || code === "VARIANT_CONFLICT") {
        return await reject(db, job, options, code);
      }
      return await retryOrFail(db, job, options, "COMMIT_FAILED");
    }

    log({
      event: "media.processed",
      assetId: asset.id,
      jobId: job.id,
      checksum: processed.checksum,
      width: processed.width,
      height: processed.height,
      bytes: processed.bytes.length,
    });
    return { outcome: "succeeded", id: job.id };
  } catch (error) {
    if (error instanceof LeaseLostError) {
      log({
        event: "media.lease_lost",
        stage: "execution",
        reason: error.stage,
        jobId: job.id,
      });
      return { outcome: "skipped", id: job.id };
    }
    return await retryOrFail(
      db,
      job,
      options,
      errorCode(error) ?? "UNEXPECTED_ERROR",
    );
  }
}

async function reject(
  db: CmsDatabase,
  job: MediaJobRow,
  options: RunMediaJobsOptions & { now: Date },
  code: string,
  extra: Record<string, unknown> = {},
): Promise<ExecutionOutcome> {
  await db.transaction(async (tx) => {
    await markAssetTerminal(tx, job.asset_id, "rejected");
    await markJobTerminal(tx, job, options.workerIdentity, "failed", code);
    await writeAudit(tx, job, {
      action: "media.job.rejected",
      targetType: "media_job",
      targetId: job.id,
      outcome: "denied",
      diff: { code, ...extra },
    });
  });
  options.log?.({ event: "media.rejected", jobId: job.id, code });
  return { outcome: "rejected", id: job.id, code };
}

async function failJob(
  db: CmsDatabase,
  job: MediaJobRow,
  options: RunMediaJobsOptions & { now: Date },
  code: string,
): Promise<ExecutionOutcome> {
  await db.transaction(async (tx) => {
    await markAssetTerminal(tx, job.asset_id, "failed");
    await markJobTerminal(tx, job, options.workerIdentity, "failed", code);
    await writeAudit(tx, job, {
      action: "media.job.failed",
      targetType: "media_job",
      targetId: job.id,
      outcome: "error",
      diff: { code },
    });
  });
  return { outcome: "failed", id: job.id, code };
}

async function retryOrFail(
  db: CmsDatabase,
  job: MediaJobRow,
  options: RunMediaJobsOptions & {
    now: Date;
    maxAttempts: number;
  },
  code: string,
): Promise<ExecutionOutcome> {
  if (job.attempt_count < options.maxAttempts) {
    await db.transaction(async (tx) => {
      await releaseForRetry(tx, job, options.workerIdentity, code);
      await writeAudit(tx, job, {
        action: "media.job.retry",
        targetType: "media_job",
        targetId: job.id,
        outcome: "error",
        diff: { code, attempt: job.attempt_count },
      });
    });
    options.log?.({
      event: "media.retry",
      jobId: job.id,
      code,
      attempt: job.attempt_count,
    });
    return { outcome: "retried", id: job.id, code };
  }
  return await failJob(db, job, options, code);
}
