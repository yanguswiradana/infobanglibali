import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { recordAuthAuditEvent, type CmsDatabase } from "@ibb/db";
import {
  authorizeAction,
  type AuthzDecision,
  type ObjectScopeTarget,
  type Permission,
} from "@ibb/domain";
import {
  MEDIA_LIMITS,
  attachRevisionMediaSchema,
  archiveMediaSchema,
  createMediaUploadIntentSchema,
  mediaListQuerySchema,
  updateMediaMetadataSchema,
  type AttachRevisionMediaInput,
  type ArchiveMediaInput,
  type CreateMediaUploadIntentInput,
  type MediaKind,
  type MediaListQuery,
  type MediaRetention,
  type MediaState,
  type MediaUploadFormat,
  type UpdateMediaMetadataInput,
} from "@ibb/validation";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";

type SqlExecutor = Pick<CmsDatabase, "execute">;
type Tx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];

export const MEDIA_STORAGE_CAPABILITIES = [
  "quarantine",
  "originals",
  "variants",
] as const;
export type MediaStorageCapability =
  (typeof MEDIA_STORAGE_CAPABILITIES)[number];

/**
 * Port implemented by packages/storage-s3 (and by test doubles). No method
 * returns a public URL; only short-lived signed PUT capabilities are exposed.
 */
export interface MediaStoragePort {
  createPresignedPutUrl(input: {
    capability: MediaStorageCapability;
    key: string;
    expiresInSeconds: number;
  }): Promise<{ url: string; method: string; expiresAt: string }>;
  headObject(input: {
    capability: MediaStorageCapability;
    key: string;
  }): Promise<{ byteSize: number; etag?: string | null } | null>;
  getObject(input: {
    capability: MediaStorageCapability;
    key: string;
    maxBytes: number;
  }): Promise<{ body: Uint8Array; byteSize: number }>;
  deleteObject(input: {
    capability: MediaStorageCapability;
    key: string;
  }): Promise<void>;
}

export interface MediaAssetDto {
  id: string;
  ownerUserId: string;
  deskScopeKey: string;
  kind: MediaKind;
  state: MediaState;
  checksum: string;
  byteSize: number;
  mimeType: string;
  width: number | null;
  height: number | null;
  license: string;
  credit: string;
  altText: string;
  caption: string;
  sourceNote: string;
  retention: MediaRetention;
  version: number;
  rightsComplete: boolean;
  referenced: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MediaUploadIntentDto {
  id: string;
  uploadUrl: string;
  uploadMethod: string;
  expiresAt: string;
  expectedBytes: number;
  expectedFormat: MediaUploadFormat;
  expectedChecksum: string;
  kind: MediaKind;
  deskScopeKey: string;
}

export interface MediaProcessingJobDto {
  id: string;
  assetId: string;
  state: string;
  idempotencyKey: string;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface FinalizeMediaResult {
  asset: MediaAssetDto;
  job: MediaProcessingJobDto;
  replay: boolean;
}

export interface MediaPreview {
  asset: MediaAssetDto;
  body: Uint8Array;
  contentType: string;
  disposition: "attachment";
  fileName: string;
}

interface MediaAssetRow {
  id: string;
  owner_user_id: string;
  desk_scope_key: string;
  kind: MediaKind;
  state: MediaState;
  checksum: string;
  byte_size: string | number;
  mime_guessed: string;
  width: number | null;
  height: number | null;
  quarantine_key: string;
  license: string;
  credit: string;
  alt_text: string;
  caption: string;
  source_note: string;
  retention: MediaRetention;
  version: string | number;
  created_at: Date | string;
  updated_at: Date | string;
  referenced?: boolean;
}

interface IntentRow {
  id: string;
  key: string;
  kind: MediaKind;
  expected_bytes: string | number;
  expected_format: MediaUploadFormat;
  expected_checksum: string;
  owner_user_id: string;
  desk_scope_key: string;
  expires_at: Date | string;
  state: "open" | "finalized" | "expired" | "cancelled";
  asset_id: string | null;
  finalize_idempotency_key: string | null;
  created_at: Date | string;
}

interface JobRow {
  id: string;
  asset_id: string;
  state: string;
  idempotency_key: string;
  attempt_count: number;
  created_at: Date | string;
  updated_at: Date | string;
}

const MIME_BY_FORMAT: Readonly<Record<MediaUploadFormat, string>> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

const EXTENSION_BY_FORMAT: Readonly<Record<MediaUploadFormat, string>> = {
  jpeg: "jpg",
  png: "png",
  webp: "webp",
};

const SAFE_MIME_TYPES: ReadonlySet<string> = new Set(
  Object.values(MIME_BY_FORMAT),
);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]{8,200}$/;

export const MEDIA_FINALIZE_JOB_PREFIX = "media-processing";

function mediaError(
  status: number,
  code: string,
  message: string,
): AuthHttpError {
  return new AuthHttpError(status, code, message);
}

function deny(
  decision: Extract<AuthzDecision, { allowed: false }>,
): AuthHttpError {
  switch (decision.code) {
    case "UNAUTHENTICATED":
    case "SESSION_EXPIRED":
    case "SESSION_IDLE_EXPIRED":
    case "SESSION_REVOKED":
    case "STALE_EPOCH":
      return new AuthHttpError(401, decision.code, decision.reason);
    default:
      return new AuthHttpError(403, decision.code, decision.reason);
  }
}

function assetTarget(row: MediaAssetRow): ObjectScopeTarget {
  return { ownerId: row.owner_user_id, deskKey: row.desk_scope_key };
}

function assertPermission(
  ctx: AuthenticatedContext,
  permission: Permission,
  target: ObjectScopeTarget,
): void {
  const decision = authorizeAction({
    actor: ctx.actor,
    session: ctx.session,
    activeGrant: ctx.activeGrant,
    permission,
    target,
    now: ctx.now,
  });
  if (!decision.allowed) throw deny(decision);
}

function assertUuid(value: string, label: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw mediaError(400, "INVALID_ID", `Invalid ${label} UUID.`);
  }
  return value;
}

function assertIdempotencyKey(value: string): string {
  const trimmed = value.trim();
  if (!IDEMPOTENCY_PATTERN.test(trimmed)) {
    throw mediaError(
      400,
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key must be 8-200 safe characters.",
    );
  }
  return trimmed;
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function rightsComplete(row: {
  license: string;
  credit: string;
  alt_text?: string;
  altText?: string;
}): boolean {
  const alt = row.alt_text ?? row.altText ?? "";
  return (
    row.license.trim().length > 0 &&
    row.credit.trim().length > 0 &&
    alt.trim().length > 0
  );
}

function toAssetDto(row: MediaAssetRow): MediaAssetDto {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    deskScopeKey: row.desk_scope_key,
    kind: row.kind,
    state: row.state,
    checksum: row.checksum,
    byteSize: Number(row.byte_size),
    mimeType: row.mime_guessed,
    width: row.width,
    height: row.height,
    license: row.license,
    credit: row.credit,
    altText: row.alt_text,
    caption: row.caption,
    sourceNote: row.source_note,
    retention: row.retention,
    version: Number(row.version),
    rightsComplete: rightsComplete(row),
    referenced: row.referenced ?? false,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toJobDto(row: JobRow): MediaProcessingJobDto {
  return {
    id: row.id,
    assetId: row.asset_id,
    state: row.state,
    idempotencyKey: row.idempotency_key,
    attemptCount: row.attempt_count,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const ASSET_COLUMNS = sql`
  a.id, a.owner_user_id, a.desk_scope_key, a.kind, a.state, a.checksum,
  a.byte_size, a.mime_guessed, a.width, a.height, a.quarantine_key, a.license,
  a.credit, a.alt_text, a.caption, a.source_note, a.retention, a.version,
  a.created_at, a.updated_at,
  EXISTS (
    SELECT 1 FROM private_core.revision_media rm WHERE rm.asset_id = a.id
  ) AS referenced
`;

const INTENT_COLUMNS = sql`
  id, key, kind, expected_bytes, expected_format, expected_checksum, owner_user_id,
  desk_scope_key, expires_at, state, asset_id, finalize_idempotency_key,
  created_at
`;

const JOB_COLUMNS = sql`
  id, asset_id, state, idempotency_key, attempt_count, created_at, updated_at
`;

async function loadAsset(
  executor: SqlExecutor,
  assetId: string,
  lock: "update" | "none" = "none",
): Promise<MediaAssetRow | undefined> {
  const lockClause = lock === "update" ? sql`FOR UPDATE OF a` : sql``;
  const result = await executor.execute(sql`
    SELECT ${ASSET_COLUMNS}
      FROM private_core.media_assets a
     WHERE a.id = ${assetId}::uuid
     ${lockClause}
  `);
  return (result.rows as unknown as MediaAssetRow[])[0];
}

async function loadIntent(
  executor: SqlExecutor,
  intentId: string,
  lock: "update" | "none",
): Promise<IntentRow | undefined> {
  const lockClause = lock === "update" ? sql`FOR UPDATE` : sql``;
  const result = await executor.execute(sql`
    SELECT ${INTENT_COLUMNS}
      FROM private_core.media_upload_intents
     WHERE id = ${intentId}::uuid
     ${lockClause}
  `);
  return (result.rows as unknown as IntentRow[])[0];
}

function resolveDeskScope(
  ctx: AuthenticatedContext,
  requested: string | undefined,
): string {
  const grant = ctx.activeGrant;
  if (grant.scopeType === "desk") {
    if (requested && requested !== grant.scopeKey) {
      throw mediaError(
        403,
        "SCOPE_DENIED",
        "Desk-scoped actor cannot upload media for another desk.",
      );
    }
    return grant.scopeKey;
  }
  if (grant.scopeType === "org") {
    return requested ?? "desk:umum";
  }
  // Own/assigned actors cannot place media into an arbitrary desk namespace.
  return "desk:umum";
}

async function assertUploadQuota(
  tx: SqlExecutor,
  input: {
    userId: string;
    expectedBytes: number;
    now: Date;
  },
): Promise<void> {
  // Serialize concurrent intent creation for this owner. Advisory xact locks
  // close the count-then-insert race that plain aggregate locks cannot.
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${`media-quota:${input.userId}`}, 0))
  `);
  await tx.execute(sql`
    SELECT id
      FROM private_core.media_upload_intents
     WHERE owner_user_id = ${input.userId}::uuid
       AND state = 'open'
     FOR UPDATE
  `);

  const open = await tx.execute(sql`
    SELECT count(*)::int AS open_count,
           COALESCE(sum(expected_bytes), 0)::bigint AS open_bytes
      FROM private_core.media_upload_intents
     WHERE owner_user_id = ${input.userId}::uuid
       AND state = 'open'
       AND expires_at > ${input.now}::timestamptz
  `);
  const openRow = (
    open.rows as unknown as Array<{ open_count: number; open_bytes: string }>
  )[0];
  if (
    Number(openRow?.open_count ?? 0) >= MEDIA_LIMITS.maxOpenIntentsPerUser ||
    Number(openRow?.open_bytes ?? 0) + input.expectedBytes >
      MEDIA_LIMITS.maxOpenBytesPerUser
  ) {
    throw mediaError(
      429,
      "MEDIA_QUOTA_EXCEEDED",
      "Open media upload quota exceeded.",
    );
  }

  const hourly = await tx.execute(sql`
    SELECT count(*)::int AS intent_count
      FROM private_core.media_upload_intents
     WHERE owner_user_id = ${input.userId}::uuid
       AND created_at > ${input.now}::timestamptz - interval '1 hour'
  `);
  const hourlyRow = (
    hourly.rows as unknown as Array<{ intent_count: number }>
  )[0];
  if (
    Number(hourlyRow?.intent_count ?? 0) >=
    MEDIA_LIMITS.maxIntentsPerUserPerHour
  ) {
    throw mediaError(
      429,
      "MEDIA_RATE_LIMITED",
      "Media upload intent rate limit exceeded.",
    );
  }
}

function generateUnpredictableKey(): string {
  return `media/${randomBytes(24).toString("hex")}`;
}

export function sniffUploadFormat(bytes: Uint8Array): MediaUploadFormat | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }
  return null;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function writeAudit(
  executor: SqlExecutor,
  ctx: AuthenticatedContext,
  action: string,
  targetType: string,
  targetId: string,
  outcome: "allowed" | "denied" | "error",
  diff: Record<string, unknown>,
): Promise<void> {
  await recordAuthAuditEvent(executor, {
    actorUserId: ctx.actor.id,
    actorActiveGrantId: ctx.activeGrant.id,
    actorActiveRole: ctx.activeGrant.role,
    action,
    targetType,
    targetId,
    outcome,
    traceId: ctx.requestId,
    redactedDiff: diff,
  });
}

export async function createMediaUploadIntent(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  storage: MediaStoragePort,
  input: CreateMediaUploadIntentInput,
): Promise<MediaUploadIntentDto> {
  const parsed = createMediaUploadIntentSchema.safeParse(input);
  if (!parsed.success) {
    throw new AuthHttpError(
      422,
      "VALIDATION_ERROR",
      "Request validation failed.",
      { expectedBytes: parsed.error.issues.map((issue) => issue.message) },
    );
  }
  const data = parsed.data;
  const deskScopeKey = resolveDeskScope(ctx, data.deskScopeKey);
  assertPermission(ctx, "media.upload", {
    ownerId: ctx.actor.id,
    deskKey: deskScopeKey,
  });

  const key = generateUnpredictableKey();
  const expiresAt = new Date(
    ctx.now.getTime() + MEDIA_LIMITS.capabilityTtlSeconds * 1000,
  );

  return db.transaction(async (tx) => {
    await assertUploadQuota(tx, {
      userId: ctx.actor.id,
      expectedBytes: data.expectedBytes,
      now: ctx.now,
    });
    const inserted = await tx.execute(sql`
      INSERT INTO private_core.media_upload_intents
        (key, kind, expected_bytes, expected_format, expected_checksum, owner_user_id,
         desk_scope_key, expires_at, state)
      VALUES
        (${key}, ${data.kind}, ${data.expectedBytes}, ${data.expectedFormat},
         ${data.expectedChecksum}, ${ctx.actor.id}::uuid, ${deskScopeKey},
         ${expiresAt}::timestamptz, 'open')
      RETURNING ${INTENT_COLUMNS}
    `);
    const intent = (inserted.rows as unknown as IntentRow[])[0]!;
    const presigned = await storage.createPresignedPutUrl({
      capability: "quarantine",
      key,
      expiresInSeconds: MEDIA_LIMITS.capabilityTtlSeconds,
    });
    await writeAudit(
      tx,
      ctx,
      "media.upload.intent",
      "media_upload_intent",
      intent.id,
      "allowed",
      {
        expectedBytes: data.expectedBytes,
        expectedFormat: data.expectedFormat,
        deskScopeKey,
        expiresAt: iso(expiresAt),
      },
    );
    return {
      id: intent.id,
      uploadUrl: presigned.url,
      uploadMethod: presigned.method,
      expiresAt: iso(expiresAt),
      expectedBytes: Number(intent.expected_bytes),
      expectedFormat: intent.expected_format,
      expectedChecksum: intent.expected_checksum,
      kind: data.kind,
      deskScopeKey,
    };
  });
}

type FinalizeOutcome =
  | { kind: "expired" }
  | { kind: "finalized"; asset: MediaAssetRow; job: JobRow; replay: boolean };

async function loadFinalizedIntentOutcome(
  executor: SqlExecutor,
  intent: IntentRow,
  idempotencyKey: string,
): Promise<FinalizeOutcome> {
  if (
    intent.finalize_idempotency_key &&
    intent.finalize_idempotency_key !== idempotencyKey
  ) {
    throw mediaError(
      409,
      "IDEMPOTENCY_CONFLICT",
      "Upload intent was already finalized with another Idempotency-Key.",
    );
  }
  if (!intent.asset_id) {
    throw mediaError(
      409,
      "INTENT_INCONSISTENT",
      "Finalized intent is missing its asset.",
    );
  }
  const asset = await loadAsset(executor, intent.asset_id);
  const jobResult = await executor.execute(sql`
    SELECT ${JOB_COLUMNS}
      FROM private_core.media_processing_jobs
     WHERE asset_id = ${intent.asset_id}::uuid
     ORDER BY created_at ASC
     LIMIT 1
  `);
  const job = (jobResult.rows as unknown as JobRow[])[0];
  if (!asset || !job) {
    throw mediaError(
      409,
      "INTENT_INCONSISTENT",
      "Finalized intent is missing its asset or job.",
    );
  }
  return { kind: "finalized", asset, job, replay: true };
}

function toFinalizeResult(outcome: FinalizeOutcome): FinalizeMediaResult {
  if (outcome.kind === "expired") {
    throw mediaError(410, "INTENT_EXPIRED", "Upload intent has expired.");
  }
  return {
    asset: toAssetDto(outcome.asset),
    job: toJobDto(outcome.job),
    replay: outcome.replay,
  };
}

export async function finalizeMediaUpload(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  storage: MediaStoragePort,
  intentId: string,
  input: { idempotencyKey: string },
): Promise<FinalizeMediaResult> {
  const intentUuid = assertUuid(intentId, "upload intent");
  const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);

  // Phase 1: read the binding without row locks. Permission and expiry checks
  // must not require holding a lock while the storage backend is called.
  const snapshot = await loadIntent(db, intentUuid, "none");
  if (!snapshot) {
    throw mediaError(404, "INTENT_NOT_FOUND", "Upload intent not found.");
  }
  assertPermission(ctx, "media.upload", {
    ownerId: snapshot.owner_user_id,
    deskKey: snapshot.desk_scope_key,
  });
  if (snapshot.state === "finalized") {
    return toFinalizeResult(
      await db.transaction((tx) =>
        loadFinalizedIntentOutcome(tx, snapshot, idempotencyKey),
      ),
    );
  }
  if (snapshot.state !== "open") {
    throw mediaError(
      409,
      "INTENT_NOT_OPEN",
      "Upload intent is no longer open.",
    );
  }
  if (ctx.now.getTime() >= new Date(snapshot.expires_at).getTime()) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE private_core.media_upload_intents
           SET state = 'expired'
         WHERE id = ${snapshot.id}::uuid AND state = 'open'
      `);
      await writeAudit(
        tx,
        ctx,
        "media.upload.finalize",
        "media_upload_intent",
        snapshot.id,
        "error",
        { code: "INTENT_EXPIRED" },
      );
    });
    throw mediaError(410, "INTENT_EXPIRED", "Upload intent has expired.");
  }

  // Phase 2: verify actual bytes with NO row lock held. Checksum/format/size
  // are derived from the stored object, never from client headers.
  const expectedBytes = Number(snapshot.expected_bytes);
  const stat = await storage.headObject({
    capability: "quarantine",
    key: snapshot.key,
  });
  if (!stat) {
    throw mediaError(
      409,
      "UPLOAD_NOT_FOUND",
      "No uploaded object exists for this intent.",
    );
  }
  if (stat.byteSize !== expectedBytes) {
    throw mediaError(
      422,
      "SIZE_MISMATCH",
      "Uploaded bytes do not match the declared size.",
    );
  }
  const object = await storage.getObject({
    capability: "quarantine",
    key: snapshot.key,
    maxBytes: MEDIA_LIMITS.maxUploadBytes,
  });
  if (object.byteSize !== expectedBytes) {
    throw mediaError(
      422,
      "SIZE_MISMATCH",
      "Uploaded bytes do not match the declared size.",
    );
  }
  const verifiedChecksum = sha256Hex(object.body);
  if (verifiedChecksum !== snapshot.expected_checksum) {
    throw mediaError(
      422,
      "CHECKSUM_MISMATCH",
      "Uploaded bytes do not match the declared checksum.",
    );
  }
  const sniffed = sniffUploadFormat(object.body);
  if (!sniffed || sniffed !== snapshot.expected_format) {
    throw mediaError(
      422,
      "FORMAT_MISMATCH",
      "Uploaded bytes do not match the declared format.",
    );
  }

  // Phase 3: short transaction re-locks the intent, re-checks state and commits
  // asset + durable job atomically. Storage bytes are already verified above.
  const outcome = await db.transaction<FinalizeOutcome>(async (tx) => {
    const intent = await loadIntent(tx, intentUuid, "update");
    if (!intent) {
      throw mediaError(404, "INTENT_NOT_FOUND", "Upload intent not found.");
    }
    assertPermission(ctx, "media.upload", {
      ownerId: intent.owner_user_id,
      deskKey: intent.desk_scope_key,
    });

    if (intent.state === "finalized") {
      return loadFinalizedIntentOutcome(tx, intent, idempotencyKey);
    }
    if (intent.state !== "open") {
      throw mediaError(
        409,
        "INTENT_NOT_OPEN",
        "Upload intent is no longer open.",
      );
    }
    if (ctx.now.getTime() >= new Date(intent.expires_at).getTime()) {
      await tx.execute(sql`
        UPDATE private_core.media_upload_intents
           SET state = 'expired'
         WHERE id = ${intent.id}::uuid AND state = 'open'
      `);
      await writeAudit(
        tx,
        ctx,
        "media.upload.finalize",
        "media_upload_intent",
        intent.id,
        "error",
        { code: "INTENT_EXPIRED" },
      );
      return { kind: "expired" };
    }
    // The immutable binding must still match the bytes verified above.
    if (
      intent.key !== snapshot.key ||
      Number(intent.expected_bytes) !== object.byteSize ||
      intent.expected_checksum !== verifiedChecksum ||
      intent.expected_format !== sniffed
    ) {
      throw mediaError(
        409,
        "INTENT_CHANGED",
        "Upload intent binding changed during finalize.",
      );
    }

    const insertedAsset = await tx.execute(sql`
      INSERT INTO private_core.media_assets
        (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
         mime_guessed, quarantine_key, license, credit, alt_text, caption,
         source_note, retention)
      VALUES
        (${intent.owner_user_id}::uuid, ${intent.desk_scope_key}, ${intent.kind},
         'pending', ${verifiedChecksum}, ${object.byteSize},
         ${MIME_BY_FORMAT[sniffed]}, ${intent.key}, '', '', '', '', '',
         'standard')
      RETURNING id
    `);
    const assetId = (insertedAsset.rows as unknown as Array<{ id: string }>)[0]!
      .id;
    const asset = (await loadAsset(tx, assetId))!;

    const jobIdempotencyKey = `${MEDIA_FINALIZE_JOB_PREFIX}:${intent.id}`;
    const insertedJob = await tx.execute(sql`
      INSERT INTO private_core.media_processing_jobs
        (asset_id, state, idempotency_key)
      VALUES (${asset.id}::uuid, 'queued', ${jobIdempotencyKey})
      RETURNING ${JOB_COLUMNS}
    `);
    const job = (insertedJob.rows as unknown as JobRow[])[0]!;

    const updated = await tx.execute(sql`
      UPDATE private_core.media_upload_intents
         SET state = 'finalized', asset_id = ${asset.id}::uuid,
             finalize_idempotency_key = ${idempotencyKey}
       WHERE id = ${intent.id}::uuid AND state = 'open'
      RETURNING id
    `);
    if (updated.rows.length === 0) {
      throw mediaError(
        409,
        "INTENT_NOT_OPEN",
        "Upload intent is no longer open.",
      );
    }

    await writeAudit(
      tx,
      ctx,
      "media.upload.finalize",
      "media_upload_intent",
      intent.id,
      "allowed",
      {
        assetId: asset.id,
        jobId: job.id,
        byteSize: object.byteSize,
        format: sniffed,
        kind: intent.kind,
      },
    );
    return { kind: "finalized", asset, job, replay: false };
  });

  if (outcome.kind === "expired") {
    throw mediaError(410, "INTENT_EXPIRED", "Upload intent has expired.");
  }
  return toFinalizeResult(outcome);
}

export async function listMedia(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  query: MediaListQuery,
): Promise<MediaAssetDto[]> {
  const parsed = mediaListQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new AuthHttpError(422, "VALIDATION_ERROR", "Invalid media query.");
  }
  const data = parsed.data;
  const decision = authorizeAction({
    actor: ctx.actor,
    session: ctx.session,
    activeGrant: ctx.activeGrant,
    permission: "media.read",
    now: ctx.now,
  });
  if (!decision.allowed) throw deny(decision);

  const conditions = [sql`1 = 1`];
  if (data.state) conditions.push(sql`a.state = ${data.state}`);
  if (data.kind) conditions.push(sql`a.kind = ${data.kind}`);
  if (data.deskScopeKey) {
    conditions.push(sql`a.desk_scope_key = ${data.deskScopeKey}`);
  }
  switch (ctx.activeGrant.scopeType) {
    case "org":
      break;
    case "desk":
      conditions.push(sql`a.desk_scope_key = ${ctx.activeGrant.scopeKey}`);
      break;
    case "own":
    case "assigned":
      conditions.push(sql`a.owner_user_id = ${ctx.actor.id}::uuid`);
      break;
    default:
      conditions.push(sql`a.owner_user_id = ${ctx.actor.id}::uuid`);
      break;
  }

  const result = await db.execute(sql`
    SELECT ${ASSET_COLUMNS}
      FROM private_core.media_assets a
     WHERE ${sql.join(conditions, sql` AND `)}
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT ${data.limit}
  `);
  return (result.rows as unknown as MediaAssetRow[]).map(toAssetDto);
}

export interface MediaVariantDto {
  id: string;
  assetId: string;
  assetVersion: number;
  variant: string;
  width: number | null;
  height: number | null;
  format: string;
  mime: string;
  checksum: string | null;
  byteSize: number;
  state: string;
  createdAt: string;
}

export async function listMediaVariants(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  assetId: string,
): Promise<MediaVariantDto[]> {
  const id = assertUuid(assetId, "media asset");
  const row = await loadAsset(db, id);
  if (!row) throw mediaError(404, "MEDIA_NOT_FOUND", "Media asset not found.");
  assertPermission(ctx, "media.read", assetTarget(row));
  const result = await db.execute(sql`
    SELECT id, asset_id, asset_version, variant, width, height, format,
           mime, checksum, byte_size, state, created_at
      FROM private_core.media_variants
     WHERE asset_id = ${id}::uuid
     ORDER BY asset_version DESC, created_at DESC
  `);
  return (
    result.rows as unknown as Array<{
      id: string;
      asset_id: string;
      asset_version: string | number;
      variant: string;
      width: number | null;
      height: number | null;
      format: string;
      mime: string;
      checksum: string | null;
      byte_size: string | number;
      state: string;
      created_at: Date | string;
    }>
  ).map((variant) => ({
    id: variant.id,
    assetId: variant.asset_id,
    assetVersion: Number(variant.asset_version),
    variant: variant.variant,
    width: variant.width,
    height: variant.height,
    format: variant.format,
    mime: variant.mime,
    checksum: variant.checksum,
    byteSize: Number(variant.byte_size),
    state: variant.state,
    createdAt: iso(variant.created_at),
  }));
}

export async function getMedia(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  assetId: string,
): Promise<MediaAssetDto> {
  const id = assertUuid(assetId, "media asset");
  const row = await loadAsset(db, id);
  if (!row) throw mediaError(404, "MEDIA_NOT_FOUND", "Media asset not found.");
  assertPermission(ctx, "media.read", assetTarget(row));
  return toAssetDto(row);
}

export async function getMediaPreview(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  storage: MediaStoragePort,
  assetId: string,
): Promise<MediaPreview> {
  const id = assertUuid(assetId, "media asset");
  const row = await loadAsset(db, id);
  if (!row) throw mediaError(404, "MEDIA_NOT_FOUND", "Media asset not found.");
  assertPermission(ctx, "media.read", assetTarget(row));
  // Archiving revokes previously granted private preview access; no signed or
  // stable URL exists, so every read is re-authorized here.
  if (row.state === "archived") {
    throw mediaError(
      410,
      "MEDIA_PREVIEW_REVOKED",
      "Private preview is revoked for archived media.",
    );
  }
  if (row.state !== "ready") {
    // Never serve pre-scan/quarantine bytes through the preview route.
    throw mediaError(
      410,
      "MEDIA_PREVIEW_NOT_READY",
      "Private preview is unavailable until media is processed and ready.",
    );
  }
  const withdrawal = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1
        FROM private_core.revision_media rm
        JOIN private_core.withdrawals w ON w.revision_id = rm.revision_id
       WHERE rm.asset_id = ${row.id}::uuid
    ) AS withdrawn
  `);
  if (
    (withdrawal.rows as unknown as Array<{ withdrawn: boolean }>)[0]?.withdrawn
  ) {
    throw mediaError(
      410,
      "MEDIA_PREVIEW_REVOKED",
      "Private preview is revoked for media on withdrawn content.",
    );
  }
  const variantResult = await db.execute(sql`
    SELECT storage_key
      FROM private_core.media_variants
     WHERE asset_id = ${row.id}::uuid
       AND variant = 'processed'
       AND state = 'ready'
     ORDER BY asset_version DESC
     LIMIT 1
  `);
  const variant = (
    variantResult.rows as unknown as Array<{ storage_key: string }>
  )[0];
  if (!variant) {
    throw mediaError(
      409,
      "MEDIA_VARIANT_MISSING",
      "Ready media has no processed variant.",
    );
  }
  let object: { body: Uint8Array; byteSize: number };
  try {
    object = await storage.getObject({
      capability: "variants",
      key: variant.storage_key,
      maxBytes: MEDIA_LIMITS.maxVariantBytes,
    });
  } catch {
    throw mediaError(
      409,
      "MEDIA_VARIANT_OBJECT_MISSING",
      "Processed variant bytes are unavailable.",
    );
  }
  const format = sniffUploadFormat(object.body);
  // Sniff-safe type: never echo the stored/declared MIME for rendering.
  const contentType = format
    ? MIME_BY_FORMAT[format]
    : "application/octet-stream";
  const extension = format ? EXTENSION_BY_FORMAT[format] : "bin";
  return {
    asset: toAssetDto(row),
    body: object.body,
    contentType,
    disposition: "attachment",
    // Opaque identifier only; never a client filename.
    fileName: `${row.id}.${extension}`,
  };
}

export async function updateMediaMetadata(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  assetId: string,
  expectedVersion: number,
  input: UpdateMediaMetadataInput,
): Promise<MediaAssetDto> {
  const id = assertUuid(assetId, "media asset");
  const parsed = updateMediaMetadataSchema.safeParse(input);
  if (!parsed.success) {
    throw new AuthHttpError(
      422,
      "VALIDATION_ERROR",
      "Request validation failed.",
      { metadata: parsed.error.issues.map((issue) => issue.message) },
    );
  }
  const data = parsed.data;
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw mediaError(400, "INVALID_VERSION", "Expected version is required.");
  }

  return db.transaction(async (tx) => {
    const row = await loadAsset(tx, id, "update");
    if (!row)
      throw mediaError(404, "MEDIA_NOT_FOUND", "Media asset not found.");
    assertPermission(ctx, "media.edit", assetTarget(row));
    if (Number(row.version) !== expectedVersion) {
      throw mediaError(
        409,
        "VERSION_CONFLICT",
        "Media asset version is stale.",
      );
    }
    if (row.state === "archived") {
      throw mediaError(409, "ASSET_ARCHIVED", "Archived media is read-only.");
    }

    const updated = await tx.execute(sql`
      UPDATE private_core.media_assets
         SET license = ${data.license ?? row.license},
             credit = ${data.credit ?? row.credit},
             alt_text = ${data.altText ?? row.alt_text},
             caption = ${data.caption ?? row.caption},
             source_note = ${data.sourceNote ?? row.source_note},
             retention = ${data.retention ?? row.retention},
             version = version + 1
       WHERE id = ${id}::uuid
      RETURNING id
    `);
    if (updated.rows.length === 0) {
      throw mediaError(404, "MEDIA_NOT_FOUND", "Media asset not found.");
    }
    const next = (await loadAsset(tx, id))!;
    await writeAudit(
      tx,
      ctx,
      "media.metadata.update",
      "media_asset",
      id,
      "allowed",
      {
        version: Number(next.version),
        rightsComplete: rightsComplete(next),
        fields: Object.keys(data),
      },
    );
    return toAssetDto(next);
  });
}

export async function archiveMedia(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  assetId: string,
  expectedVersion: number,
  input: ArchiveMediaInput = {},
): Promise<MediaAssetDto> {
  const id = assertUuid(assetId, "media asset");
  const parsed = archiveMediaSchema.safeParse(input);
  if (!parsed.success) {
    throw new AuthHttpError(
      422,
      "VALIDATION_ERROR",
      "Invalid archive request.",
    );
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw mediaError(400, "INVALID_VERSION", "Expected version is required.");
  }

  return db.transaction(async (tx) => {
    const row = await loadAsset(tx, id, "update");
    if (!row)
      throw mediaError(404, "MEDIA_NOT_FOUND", "Media asset not found.");
    assertPermission(ctx, "media.archive", assetTarget(row));
    if (Number(row.version) !== expectedVersion) {
      throw mediaError(
        409,
        "VERSION_CONFLICT",
        "Media asset version is stale.",
      );
    }
    if (row.state === "archived") {
      throw mediaError(
        409,
        "ASSET_ALREADY_ARCHIVED",
        "Media is already archived.",
      );
    }

    const updated = await tx.execute(sql`
      UPDATE private_core.media_assets
         SET state = 'archived', version = version + 1
       WHERE id = ${id}::uuid
      RETURNING id
    `);
    if (updated.rows.length === 0) {
      throw mediaError(404, "MEDIA_NOT_FOUND", "Media asset not found.");
    }
    const next = (await loadAsset(tx, id))!;
    await writeAudit(tx, ctx, "media.archive", "media_asset", id, "allowed", {
      reason: parsed.data.reason ?? "",
      referenced: next.referenced ?? false,
    });
    return toAssetDto(next);
  });
}

export type MediaReferenceVerdict = { ok: true } | { ok: false; code: string };

/**
 * Attach-time validation shared with Lane F's publication gate. Never trusts
 * caller-supplied binding: re-reads the variant and asset rows.
 */
export async function validateMediaReference(
  executor: SqlExecutor,
  input: { assetId: string; variantId: string },
): Promise<MediaReferenceVerdict> {
  const result = await executor.execute(sql`
    SELECT a.state AS asset_state, a.license, a.credit, a.alt_text,
           v.asset_id AS variant_asset, v.state AS variant_state
      FROM private_core.media_assets a
      LEFT JOIN private_core.media_variants v ON v.id = ${input.variantId}::uuid
     WHERE a.id = ${input.assetId}::uuid
  `);
  const row = (
    result.rows as unknown as Array<{
      asset_state: MediaState | null;
      license: string | null;
      credit: string | null;
      alt_text: string | null;
      variant_asset: string | null;
      variant_state: string | null;
    }>
  )[0];
  if (!row || !row.asset_state) {
    return { ok: false, code: "MEDIA_ASSET_MISSING" };
  }
  if (row.asset_state !== "ready") {
    return { ok: false, code: "MEDIA_ASSET_NOT_READY" };
  }
  if (!row.license?.trim() || !row.credit?.trim() || !row.alt_text?.trim()) {
    return { ok: false, code: "MEDIA_RIGHTS_INCOMPLETE" };
  }
  if (!row.variant_asset) {
    return { ok: false, code: "MEDIA_VARIANT_MISSING" };
  }
  if (row.variant_asset !== input.assetId) {
    return { ok: false, code: "MEDIA_VARIANT_ASSET_MISMATCH" };
  }
  if (row.variant_state !== "ready") {
    return { ok: false, code: "MEDIA_VARIANT_NOT_READY" };
  }
  return { ok: true };
}

export async function attachMediaToRevision(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  revisionId: string,
  input: AttachRevisionMediaInput,
): Promise<{
  id: string;
  revisionId: string;
  assetId: string;
  variantId: string;
}> {
  const revisionUuid = assertUuid(revisionId, "revision");
  const parsed = attachRevisionMediaSchema.safeParse(input);
  if (!parsed.success) {
    throw new AuthHttpError(
      422,
      "VALIDATION_ERROR",
      "Invalid media reference.",
    );
  }
  const data = parsed.data;

  return db.transaction(async (tx) => {
    const revisionResult = await tx.execute(sql`
      SELECT r.id, r.sealed_at, a.id AS article_id, a.owner_user_id,
             a.desk_scope_key
        FROM private_core.article_revisions r
        JOIN private_core.articles a ON a.id = r.article_id
       WHERE r.id = ${revisionUuid}::uuid
       FOR UPDATE OF r
    `);
    const revision = (
      revisionResult.rows as unknown as Array<{
        id: string;
        sealed_at: Date | string | null;
        article_id: string;
        owner_user_id: string;
        desk_scope_key: string;
      }>
    )[0];
    if (!revision) {
      throw mediaError(404, "REVISION_NOT_FOUND", "Revision not found.");
    }
    assertPermission(ctx, "article.edit", {
      ownerId: revision.owner_user_id,
      deskKey: revision.desk_scope_key,
    });
    if (revision.sealed_at !== null) {
      throw mediaError(
        409,
        "REVISION_SEALED",
        "Media references cannot be changed after revision sealing.",
      );
    }

    const verdict = await validateMediaReference(tx, {
      assetId: data.assetId,
      variantId: data.variantId,
    });
    if (!verdict.ok) {
      throw mediaError(409, verdict.code, "Media reference is not eligible.");
    }

    const inserted = await tx.execute(sql`
      INSERT INTO private_core.revision_media
        (revision_id, asset_id, variant_id, role, position)
      VALUES (${revisionUuid}::uuid, ${data.assetId}::uuid,
              ${data.variantId}::uuid, ${data.role}, ${data.position})
      RETURNING id, revision_id, asset_id, variant_id
    `);
    const row = (
      inserted.rows as unknown as Array<{
        id: string;
        revision_id: string;
        asset_id: string;
        variant_id: string;
      }>
    )[0]!;
    await writeAudit(
      tx,
      ctx,
      "media.reference.attach",
      "article_revision",
      revisionUuid,
      "allowed",
      { assetId: data.assetId, variantId: data.variantId, role: data.role },
    );
    return {
      id: row.id,
      revisionId: row.revision_id,
      assetId: row.asset_id,
      variantId: row.variant_id,
    };
  });
}

/**
 * Abandoned-upload cleanup. Only `open` intents without an asset are expired
 * and their quarantine objects deleted. Finalized/referenced media is never
 * touched (archive is separate and never destructive).
 */
export async function expireAbandonedUploads(
  db: CmsDatabase,
  storage: MediaStoragePort,
  now: Date,
  limit: number = 25,
): Promise<{ expired: number; deletedObjects: number }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw mediaError(400, "INVALID_LIMIT", "Cleanup limit is invalid.");
  }
  const expiredRows = await db.transaction(async (tx) => {
    const selected = await tx.execute(sql`
      SELECT id, key
        FROM private_core.media_upload_intents
       WHERE state = 'open'
         AND asset_id IS NULL
         AND expires_at <= ${now}::timestamptz
       ORDER BY expires_at ASC
       LIMIT ${limit}
       FOR UPDATE SKIP LOCKED
    `);
    const rows = selected.rows as unknown as Array<{ id: string; key: string }>;
    for (const row of rows) {
      await tx.execute(sql`
        UPDATE private_core.media_upload_intents
           SET state = 'expired'
         WHERE id = ${row.id}::uuid AND state = 'open'
      `);
    }
    return rows;
  });

  let deletedObjects = 0;
  for (const row of expiredRows) {
    try {
      await storage.deleteObject({ capability: "quarantine", key: row.key });
      deletedObjects += 1;
    } catch {
      // Best-effort storage cleanup; the intent is already durably expired.
    }
  }
  return { expired: expiredRows.length, deletedObjects };
}

export function mediaPreviewHeaders(preview: {
  contentType: string;
  fileName: string;
}): Record<string, string> {
  const contentType = SAFE_MIME_TYPES.has(preview.contentType)
    ? preview.contentType
    : "application/octet-stream";
  const safeFileName = preview.fileName.replace(/[^A-Za-z0-9._-]/g, "_");
  return {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename="${safeFileName}"`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
}

export type MediaTransaction = Tx;
