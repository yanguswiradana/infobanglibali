import "server-only";

import { sql } from "drizzle-orm";
import { recordAuthAuditEvent, type CmsDatabase } from "@ibb/db";
import {
  authorizeAction,
  type AuthzDecision,
  type GrantRecord,
  type ObjectScopeTarget,
  type Permission,
} from "@ibb/domain";
import { requireSealedRevision } from "./approval-guard.js";
import {
  assertApprovalsComplete,
  M04_APPROVAL_POLICY_VERSION,
} from "./workflow-approvals.js";
import { assertFreezeClear } from "./workflow-freeze.js";
import {
  publishArticleInTransaction,
  type PublicationGate,
} from "./workflow-publish.js";
import { syncPublicProjectionInTransaction } from "./workflow-publication.js";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";

export const SCHEDULE_STATES = [
  "active",
  "cancelled",
  "executed",
  "blocked",
  "failed",
] as const;
export type ScheduleState = (typeof SCHEDULE_STATES)[number];

export const MAX_SCHEDULE_ATTEMPTS = 5;
export const SCHEDULE_LEASE_MS = 60_000;
const MAX_SCHEDULE_BATCH = 25;

type SqlExecutor = Pick<CmsDatabase, "execute">;
type Tx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];

export interface PublicationScheduleDto {
  id: string;
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  requesterUserId: string;
  grantId: string;
  policyVersion: string;
  runAt: string;
  idempotencyKey: string;
  state: ScheduleState;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  attemptCount: number;
  lastError: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduleInput {
  revisionId: string;
  runAt: Date;
  idempotencyKey: string;
}

export interface CancelScheduleInput {
  reason: string;
  expectedVersion?: number;
}

export interface MediaTaxonomyCheckInput {
  articleId: string;
  revisionId: string;
  sealedDigest: string;
}

export type MediaTaxonomyGate = (
  input: MediaTaxonomyCheckInput,
) => Promise<{ ok: true } | { ok: false; code: string }>;

export interface ScheduleRevalidationDeps {
  mediaTaxonomy?: MediaTaxonomyGate;
}

export interface CreateScheduleResult {
  schedule: PublicationScheduleDto;
  replayed: boolean;
}

export interface ScheduleRunSummary {
  claimed: number;
  executed: string[];
  blocked: Array<{ id: string; code: string }>;
  retried: Array<{ id: string; code: string }>;
  failed: Array<{ id: string; code: string }>;
  skipped: string[];
}

interface ArticleRow {
  id: string;
  owner_user_id: string;
  desk_scope_key: string;
  working_revision_id: string | null;
}

interface ScheduleRow {
  id: string;
  article_id: string;
  revision_id: string;
  sealed_digest: string;
  requester_user_id: string;
  grant_id: string;
  policy_version: string;
  run_at: Date | string;
  idempotency_key: string;
  state: ScheduleState;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  attempt_count: number;
  last_error: string | null;
  version: string | number;
  created_at: Date | string;
  updated_at: Date | string;
}

function scheduleError(
  status: number,
  code: string,
  message: string,
): AuthHttpError {
  return new AuthHttpError(status, code, message);
}

class ProjectionIntegrityError extends AuthHttpError {
  readonly projectionRevisionId: string;
  readonly articleId: string;
  constructor(articleId: string, projectionRevisionId: string) {
    super(
      409,
      "PROJECTION_INTEGRITY",
      "The stored synthetic projection no longer matches the sealed revision.",
    );
    this.projectionRevisionId = projectionRevisionId;
    this.articleId = articleId;
  }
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

function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function toDto(row: ScheduleRow): PublicationScheduleDto {
  return {
    id: row.id,
    articleId: row.article_id,
    revisionId: row.revision_id,
    sealedDigest: row.sealed_digest,
    requesterUserId: row.requester_user_id,
    grantId: row.grant_id,
    policyVersion: row.policy_version,
    runAt: new Date(row.run_at).toISOString(),
    idempotencyKey: row.idempotency_key,
    state: row.state,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: iso(row.lease_expires_at),
    attemptCount: row.attempt_count,
    lastError: row.last_error,
    version: Number(row.version),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

const SCHEDULE_COLUMNS = sql`
  id, article_id, revision_id, sealed_digest, requester_user_id, grant_id,
  policy_version, run_at, idempotency_key, state, lease_owner, lease_expires_at,
  attempt_count, last_error, version, created_at, updated_at
`;

async function loadArticle(
  executor: SqlExecutor,
  articleId: string,
  lock: "update" | "share" | "none",
): Promise<ArticleRow | undefined> {
  const lockClause =
    lock === "update"
      ? sql`FOR UPDATE`
      : lock === "share"
        ? sql`FOR SHARE`
        : sql``;
  const result = await executor.execute(sql`
    SELECT id, owner_user_id, desk_scope_key, working_revision_id
      FROM private_core.articles
     WHERE id = ${articleId}::uuid
     ${lockClause}
  `);
  return (result.rows as unknown as ArticleRow[])[0];
}

async function loadSchedule(
  executor: SqlExecutor,
  scheduleId: string,
  lock: "update" | "none",
): Promise<ScheduleRow | undefined> {
  const lockClause = lock === "update" ? sql`FOR UPDATE` : sql``;
  const result = await executor.execute(sql`
    SELECT ${SCHEDULE_COLUMNS}
      FROM private_core.publication_schedules
     WHERE id = ${scheduleId}::uuid
     ${lockClause}
  `);
  return (result.rows as unknown as ScheduleRow[])[0];
}

function articleTarget(article: ArticleRow): ObjectScopeTarget {
  return { ownerId: article.owner_user_id, deskKey: article.desk_scope_key };
}

function assertPermission(
  ctx: AuthenticatedContext,
  permission: Permission,
  article: ArticleRow,
): void {
  const decision = authorizeAction({
    actor: ctx.actor,
    session: ctx.session,
    activeGrant: ctx.activeGrant,
    permission,
    target: articleTarget(article),
    now: ctx.now,
  });
  if (!decision.allowed) throw deny(decision);
}

function articleFreezeScopes(article: ArticleRow): string[] {
  return ["org", article.desk_scope_key];
}

async function loadLiveGrant(
  executor: SqlExecutor,
  grantId: string,
  userId: string,
): Promise<GrantRecord | undefined> {
  const result = await executor.execute(sql`
    SELECT id, user_id, role, scope_type, scope_key, revoked_at
      FROM private_core.role_grants
     WHERE id = ${grantId}::uuid
     LIMIT 1
  `);
  const row = (
    result.rows as unknown as Array<{
      id: string;
      user_id: string;
      role: GrantRecord["role"];
      scope_type: GrantRecord["scopeType"];
      scope_key: string;
      revoked_at: Date | string | null;
    }>
  )[0];
  if (!row || row.user_id !== userId || row.revoked_at !== null)
    return undefined;
  return {
    id: row.id,
    userId: row.user_id,
    role: row.role,
    scopeType: row.scope_type,
    scopeKey: row.scope_key,
    revokedAt: null,
  };
}

function grantCoversArticle(grant: GrantRecord, article: ArticleRow): boolean {
  switch (grant.scopeType) {
    case "org":
      return true;
    case "desk":
      return grant.scopeKey === article.desk_scope_key;
    case "own":
      return article.owner_user_id === grant.userId;
    case "assigned":
      return false;
    default:
      return false;
  }
}

async function assertRequesterAuthority(
  executor: SqlExecutor,
  schedule: {
    grantId: string;
    requesterUserId: string;
    policyVersion: string;
  },
  article: ArticleRow,
): Promise<GrantRecord> {
  if (schedule.policyVersion !== M04_APPROVAL_POLICY_VERSION) {
    throw scheduleError(
      409,
      "POLICY_STALE",
      "The schedule was created under a stale approval policy.",
    );
  }
  const grant = await loadLiveGrant(
    executor,
    schedule.grantId,
    schedule.requesterUserId,
  );
  if (!grant) {
    throw scheduleError(
      409,
      "REQUESTER_GRANT_REVOKED",
      "The requester's recorded grant is no longer live.",
    );
  }
  if (grant.role === "staff" || !grantCoversArticle(grant, article)) {
    throw scheduleError(
      409,
      "REQUESTER_SCOPE_DENIED",
      "The requester's recorded grant no longer covers the article.",
    );
  }
  return grant;
}

/**
 * SEC-16 detection point for the schedule side: if a synthetic projection row
 * exists, its stored `sealed_digest` must still match the live sealed manifest
 * of the revision it points at. Any divergence fails closed.
 */
async function assertProjectionIntegrity(
  executor: Tx,
  articleId: string,
): Promise<void> {
  const table = await executor.execute(sql`
    SELECT to_regclass('private_core.synthetic_projection')::text AS table_name
  `);
  if (
    (table.rows as unknown as Array<{ table_name: string | null }>)[0]
      ?.table_name === null
  ) {
    return;
  }
  const projectionResult = await executor.execute(sql`
    SELECT article_id, revision_id, sealed_digest
      FROM private_core.synthetic_projection
     WHERE article_id = ${articleId}::uuid
     LIMIT 1
     FOR SHARE
  `);
  const projection = (
    projectionResult.rows as unknown as Array<{
      article_id: string;
      revision_id: string;
      sealed_digest: string;
    }>
  )[0];
  if (!projection) return;

  let liveDigest: string | null;
  try {
    const evidence = await requireSealedRevision(
      executor,
      projection.revision_id,
    );
    liveDigest = evidence.digest;
  } catch {
    liveDigest = null;
  }
  if (!liveDigest || liveDigest !== projection.sealed_digest) {
    throw new ProjectionIntegrityError(articleId, projection.revision_id);
  }
}

/**
 * Full execution/create revalidation cascade (contract §4). Runs inside the
 * caller's transaction using live rows and the current approval policy.
 * `requireSealedRevision` and `assertApprovalsComplete` are Lane B's canonical
 * guards; this module never re-implements them.
 */
async function revalidateSchedule(
  executor: Tx,
  input: {
    article: ArticleRow;
    revisionId: string;
    expectedDigest?: string;
    runAt: Date;
    now: Date;
    deps: ScheduleRevalidationDeps;
    checkServerEmbargo: boolean;
  },
): Promise<void> {
  const sealed = await requireSealedRevision(executor, input.revisionId);
  if (sealed.revision.articleId !== input.article.id) {
    throw scheduleError(
      409,
      "REVISION_ARTICLE_MISMATCH",
      "Revision does not belong to the article.",
    );
  }
  if (input.expectedDigest && sealed.digest !== input.expectedDigest) {
    throw scheduleError(
      409,
      "SEALED_DIGEST_MISMATCH",
      "The schedule is bound to a different sealed digest.",
    );
  }

  await assertApprovalsComplete(executor, {
    articleId: input.article.id,
    revisionId: input.revisionId,
  });

  await assertProjectionIntegrity(executor, input.article.id);

  const embargoAt = sealed.revision.embargoAt
    ? new Date(sealed.revision.embargoAt)
    : null;
  if (
    input.checkServerEmbargo &&
    embargoAt &&
    input.now.getTime() < embargoAt.getTime()
  ) {
    throw scheduleError(
      409,
      "EMBARGO_NOT_PASSED",
      "Server time is before the revision embargo.",
    );
  }

  const gate = input.deps.mediaTaxonomy;
  if (!gate) {
    throw scheduleError(
      409,
      "MEDIA_TAXONOMY_BLOCKED",
      "Media/taxonomy eligibility is not available before M07.",
    );
  }
  const gateResult = await gate({
    articleId: input.article.id,
    revisionId: input.revisionId,
    sealedDigest: sealed.digest,
  });
  if (!gateResult.ok) {
    throw scheduleError(
      409,
      "MEDIA_TAXONOMY_BLOCKED",
      `Media/taxonomy revalidation blocked the schedule (${gateResult.code}).`,
    );
  }
}

async function writeAudit(
  executor: SqlExecutor,
  ctx: AuthenticatedContext | null,
  action: string,
  targetId: string,
  outcome: "allowed" | "denied" | "error",
  diff: Record<string, unknown>,
): Promise<void> {
  await recordAuthAuditEvent(executor, {
    actorUserId: ctx?.actor.id ?? null,
    actorActiveGrantId: ctx?.activeGrant.id ?? null,
    actorActiveRole: ctx?.activeGrant.role ?? "worker_publisher",
    action,
    targetType: "publication_schedule",
    targetId,
    outcome,
    traceId: ctx?.requestId ?? "worker",
    redactedDiff: diff,
  });
}

function assertIdempotencyKey(value: string): void {
  if (!/^[A-Za-z0-9._:-]{8,200}$/.test(value)) {
    throw scheduleError(
      422,
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key must be 8-200 safe characters.",
    );
  }
}

function compareBinding(
  row: ScheduleRow,
  articleId: string,
  input: CreateScheduleInput,
  ctx: AuthenticatedContext,
): boolean {
  return (
    row.article_id === articleId &&
    row.revision_id === input.revisionId &&
    new Date(row.run_at).getTime() === input.runAt.getTime() &&
    row.requester_user_id === ctx.actor.id &&
    row.grant_id === ctx.activeGrant.id
  );
}

function postgresErrorCode(error: unknown): string | undefined {
  const candidate = error as {
    code?: string;
    cause?: { code?: string };
  };
  return candidate.code ?? candidate.cause?.code;
}

export async function createSchedule(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  articleId: string,
  input: CreateScheduleInput,
  deps: ScheduleRevalidationDeps = {},
): Promise<CreateScheduleResult> {
  assertIdempotencyKey(input.idempotencyKey);
  if (!(input.runAt instanceof Date) || Number.isNaN(input.runAt.getTime())) {
    throw scheduleError(
      422,
      "INVALID_RUN_AT",
      "runAt must be a valid timestamp.",
    );
  }
  if (input.runAt.getTime() <= ctx.now.getTime()) {
    throw scheduleError(
      422,
      "RUN_TIME_NOT_FUTURE",
      "Scheduled run time must be in the future.",
    );
  }

  return db.transaction(async (tx) => {
    const article = await loadArticle(tx, articleId, "update");
    if (!article) throw scheduleError(404, "NOT_FOUND", "Article not found.");
    assertPermission(ctx, "article.schedule", article);

    const sealed = await requireSealedRevision(tx, input.revisionId);
    const embargoAt = sealed.revision.embargoAt
      ? new Date(sealed.revision.embargoAt)
      : null;
    if (embargoAt && input.runAt.getTime() < embargoAt.getTime()) {
      throw scheduleError(
        422,
        "RUN_BEFORE_EMBARGO",
        "Scheduled run time cannot precede the revision embargo.",
      );
    }

    await revalidateSchedule(tx, {
      article,
      revisionId: input.revisionId,
      expectedDigest: sealed.digest,
      runAt: input.runAt,
      now: ctx.now,
      deps,
      checkServerEmbargo: false,
    });
    await assertFreezeClear(tx, articleFreezeScopes(article));
    await assertRequesterAuthority(
      tx,
      {
        grantId: ctx.activeGrant.id,
        requesterUserId: ctx.actor.id,
        policyVersion: M04_APPROVAL_POLICY_VERSION,
      },
      article,
    );

    const existing = await tx.execute(sql`
      SELECT ${SCHEDULE_COLUMNS}
        FROM private_core.publication_schedules
       WHERE idempotency_key = ${input.idempotencyKey}
       LIMIT 1
    `);
    const existingRow = (existing.rows as unknown as ScheduleRow[])[0];
    if (existingRow) {
      if (!compareBinding(existingRow, articleId, input, ctx)) {
        throw scheduleError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used for a different schedule.",
        );
      }
      return { schedule: toDto(existingRow), replayed: true };
    }

    let inserted: ScheduleRow | undefined;
    try {
      const result = await tx.execute(sql`
        INSERT INTO private_core.publication_schedules
          (article_id, revision_id, sealed_digest, requester_user_id, grant_id,
           policy_version, run_at, idempotency_key, state)
        VALUES
          (${articleId}::uuid, ${input.revisionId}::uuid, ${sealed.digest},
           ${ctx.actor.id}::uuid, ${ctx.activeGrant.id}::uuid,
           ${M04_APPROVAL_POLICY_VERSION}, ${input.runAt}::timestamptz,
           ${input.idempotencyKey}, 'active')
        RETURNING ${SCHEDULE_COLUMNS}
      `);
      inserted = (result.rows as unknown as ScheduleRow[])[0];
    } catch (error) {
      if (postgresErrorCode(error) === "23505") {
        throw scheduleError(
          409,
          "SCHEDULE_DUPLICATE_ACTIVE",
          "An active schedule already exists for this article.",
        );
      }
      throw error;
    }
    if (!inserted) {
      throw scheduleError(
        503,
        "SCHEDULE_WRITE_FAILED",
        "Schedule was not created.",
      );
    }

    await writeAudit(
      tx,
      ctx,
      "article.schedule.create",
      inserted.id,
      "allowed",
      {
        articleId,
        revisionId: input.revisionId,
        sealedDigest: sealed.digest,
        runAt: input.runAt.toISOString(),
        policyVersion: M04_APPROVAL_POLICY_VERSION,
        idempotencyKey: input.idempotencyKey,
      },
    );
    return { schedule: toDto(inserted), replayed: false };
  });
}

export async function listSchedules(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  articleId: string,
): Promise<PublicationScheduleDto[]> {
  const article = await loadArticle(db, articleId, "none");
  if (!article) throw scheduleError(404, "NOT_FOUND", "Article not found.");
  assertPermission(ctx, "article.read", article);
  const result = await db.execute(sql`
    SELECT ${SCHEDULE_COLUMNS}
      FROM private_core.publication_schedules
     WHERE article_id = ${articleId}::uuid
     ORDER BY created_at DESC, id DESC
  `);
  return (result.rows as unknown as ScheduleRow[]).map(toDto);
}

export async function cancelSchedule(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  articleId: string,
  scheduleId: string,
  input: CancelScheduleInput,
): Promise<PublicationScheduleDto> {
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 500) {
    throw scheduleError(
      422,
      "INVALID_CANCEL_REASON",
      "A cancellation reason between 1 and 500 characters is required.",
    );
  }
  return db.transaction(async (tx) => {
    const article = await loadArticle(tx, articleId, "update");
    if (!article) throw scheduleError(404, "NOT_FOUND", "Article not found.");
    assertPermission(ctx, "article.schedule", article);

    const row = await loadSchedule(tx, scheduleId, "update");
    if (!row || row.article_id !== articleId) {
      throw scheduleError(404, "SCHEDULE_NOT_FOUND", "Schedule not found.");
    }
    if (
      input.expectedVersion !== undefined &&
      Number(row.version) !== input.expectedVersion
    ) {
      throw scheduleError(
        409,
        "VERSION_CONFLICT",
        "Schedule version is stale.",
      );
    }
    if (row.state !== "active") {
      throw scheduleError(
        409,
        "SCHEDULE_NOT_ACTIVE",
        "Only an active schedule can be cancelled.",
      );
    }
    const updated = await tx.execute(sql`
      UPDATE private_core.publication_schedules
         SET state = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
             last_error = NULL, version = version + 1
       WHERE id = ${scheduleId}::uuid
      RETURNING ${SCHEDULE_COLUMNS}
    `);
    const updatedRow = (updated.rows as unknown as ScheduleRow[])[0]!;
    await writeAudit(
      tx,
      ctx,
      "article.schedule.cancel",
      scheduleId,
      "allowed",
      {
        articleId,
        reason,
      },
    );
    return toDto(updatedRow);
  });
}

/**
 * Requeue a blocked/failed schedule after an operator fixes the blocker. The
 * schedule is never treated as permanent authority: the worker revalidates the
 * full cascade again before execution.
 */
export async function retrySchedule(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  articleId: string,
  scheduleId: string,
  deps: ScheduleRevalidationDeps = {},
): Promise<PublicationScheduleDto> {
  return db.transaction(async (tx) => {
    const article = await loadArticle(tx, articleId, "update");
    if (!article) throw scheduleError(404, "NOT_FOUND", "Article not found.");
    assertPermission(ctx, "article.schedule", article);
    const row = await loadSchedule(tx, scheduleId, "update");
    if (!row || row.article_id !== articleId) {
      throw scheduleError(404, "SCHEDULE_NOT_FOUND", "Schedule not found.");
    }
    if (row.state !== "blocked" && row.state !== "failed") {
      throw scheduleError(
        409,
        "SCHEDULE_NOT_RETRYABLE",
        "Only a blocked or failed schedule can be retried.",
      );
    }
    await revalidateSchedule(tx, {
      article,
      revisionId: row.revision_id,
      expectedDigest: row.sealed_digest,
      runAt: new Date(row.run_at),
      now: ctx.now,
      deps,
      checkServerEmbargo: true,
    });
    await assertFreezeClear(tx, articleFreezeScopes(article));
    const updated = await tx.execute(sql`
      UPDATE private_core.publication_schedules
         SET state = 'active', attempt_count = 0, lease_owner = NULL,
             lease_expires_at = NULL, last_error = NULL, version = version + 1,
             run_at = GREATEST(run_at, ${ctx.now}::timestamptz)
       WHERE id = ${scheduleId}::uuid
      RETURNING ${SCHEDULE_COLUMNS}
    `);
    const updatedRow = (updated.rows as unknown as ScheduleRow[])[0]!;
    await writeAudit(tx, ctx, "article.schedule.retry", scheduleId, "allowed", {
      articleId,
      priorState: row.state,
    });
    return toDto(updatedRow);
  });
}

function assertWorkerIdentity(workerIdentity: string): void {
  // Dedicated scheduled-worker identity, never a Staff cookie/session id.
  if (!/^worker_publisher:[A-Za-z0-9._:-]{3,120}$/.test(workerIdentity)) {
    throw scheduleError(
      422,
      "INVALID_WORKER_IDENTITY",
      "workerIdentity must be a dedicated worker_publisher:<name> identity.",
    );
  }
}

function toPublicationGate(gate: MediaTaxonomyGate): PublicationGate {
  return {
    async check(input) {
      const verdict = await gate({
        articleId: input.articleId,
        revisionId: input.revisionId,
        sealedDigest: input.sealedDigest,
      });
      return verdict.ok
        ? { ok: true }
        : { ok: false, blockers: [verdict.code] };
    },
  };
}

async function writeProjectionIntegrityAudit(
  executor: SqlExecutor,
  claimed: ScheduleRow,
  projectionRevisionId: string,
): Promise<void> {
  await recordAuthAuditEvent(executor, {
    actorUserId: null,
    actorActiveGrantId: null,
    actorActiveRole: "worker_publisher",
    action: "projection.integrity",
    targetType: "article",
    targetId: claimed.article_id,
    outcome: "error",
    traceId: `schedule:${claimed.id}`,
    redactedDiff: {
      code: "PROJECTION_INTEGRITY",
      projectionRevisionId,
      scheduleId: claimed.id,
    },
  });
}

type ExecutionOutcome =
  | { outcome: "executed" }
  | { outcome: "blocked"; code: string }
  | { outcome: "retried"; code: string }
  | { outcome: "failed"; code: string }
  | { outcome: "skipped" };

/**
 * Thrown when the executing worker no longer owns a live lease on the claimed
 * schedule row. The transaction must roll back so staged publication writes do
 * not commit after the lease was lost.
 */
class LeaseLostError extends Error {
  constructor() {
    super("LEASE_LOST");
    this.name = "LeaseLostError";
  }
}

async function executeLeasedRow(
  db: CmsDatabase,
  claimed: ScheduleRow,
  now: Date,
  workerIdentity: string,
  deps: ScheduleRevalidationDeps,
): Promise<ExecutionOutcome> {
  try {
    return await db.transaction(async (tx) => {
      // Canonical lock order starts with the article (FOR UPDATE so Lane D's
      // publish does not need to upgrade the lock after the freeze advisory).
      const article = await loadArticle(tx, claimed.article_id, "update");
      if (!article) {
        throw scheduleError(404, "NOT_FOUND", "Article not found.");
      }

      // Lock and verify the claimed schedule row before any publication work.
      // A concurrent expired-lease takeover blocks here until this transaction
      // commits or rolls back; a stale executor fails closed instead of
      // committing someone else's lease.
      const locked = await loadSchedule(tx, claimed.id, "update");
      if (
        !locked ||
        locked.state !== "active" ||
        locked.lease_owner !== workerIdentity ||
        !locked.lease_expires_at ||
        new Date(locked.lease_expires_at).getTime() <= now.getTime()
      ) {
        throw new LeaseLostError();
      }

      await revalidateSchedule(tx, {
        article,
        revisionId: locked.revision_id,
        expectedDigest: locked.sealed_digest,
        runAt: new Date(locked.run_at),
        now,
        deps,
        checkServerEmbargo: true,
      });
      const requesterGrant = await assertRequesterAuthority(
        tx,
        {
          grantId: locked.grant_id,
          requesterUserId: locked.requester_user_id,
          policyVersion: locked.policy_version,
        },
        article,
      );

      // Freeze advisory lock is taken AFTER the schedule row lock so the order
      // stays publication_schedules -> emergency_controls.
      await assertFreezeClear(tx, articleFreezeScopes(article));

      const publicationGates = deps.mediaTaxonomy
        ? (() => {
            const gate = toPublicationGate(deps.mediaTaxonomy!);
            return { mediaGate: gate, taxonomyGate: gate };
          })()
        : {};
      const publication = await publishArticleInTransaction(db, tx, {
        articleId: locked.article_id,
        revisionId: locked.revision_id,
        idempotencyKey: locked.idempotency_key,
        actorUserId: locked.requester_user_id,
        grantId: locked.grant_id,
        role: requesterGrant.role,
        requestId: `schedule:${locked.id}`,
        now,
        ...publicationGates,
      });

      // 00-08: Converge scheduled v3 revisions onto public_read.published_articles
      // inside the same transaction while preserving M04 v1/v2 defer behavior.
      const revRows = await tx.execute(sql`
        SELECT integrity_version, article_type
          FROM private_core.article_revisions
         WHERE id = ${locked.revision_id}::uuid
         LIMIT 1
      `);
      const revRow = revRows.rows[0] as
        { integrity_version?: string; article_type?: string } | undefined;
      if (revRow?.integrity_version === "v3") {
        await syncPublicProjectionInTransaction(db, tx, {
          articleId: locked.article_id,
          revisionId: locked.revision_id,
          articleType: revRow.article_type ?? "news",
          now,
        });
      }

      // Freeze recheck immediately before commit: a freeze that commits while
      // publication writes are staged aborts the whole transaction.
      await assertFreezeClear(tx, articleFreezeScopes(article));

      const executed = await tx.execute(sql`
        UPDATE private_core.publication_schedules
           SET state = 'executed', lease_owner = NULL, lease_expires_at = NULL,
               last_error = NULL
         WHERE id = ${locked.id}::uuid
           AND state IN ('active', 'cancelled')
           AND lease_owner = ${workerIdentity}
           AND lease_expires_at > ${now}::timestamptz
        RETURNING id
      `);
      if (executed.rows.length === 0) {
        // Never return "skipped" after publication writes were staged; throw
        // so the transaction rolls back rather than committing a lost lease.
        throw new LeaseLostError();
      }
      await writeAudit(
        tx,
        null,
        "article.schedule.executed",
        locked.id,
        "allowed",
        {
          articleId: locked.article_id,
          revisionId: locked.revision_id,
          sealedDigest: locked.sealed_digest,
          publicationEventId: publication.eventId,
          publicationReplay: publication.replay,
          attempt: locked.attempt_count,
        },
      );
      return { outcome: "executed" } as const;
    });
  } catch (error) {
    if (error instanceof LeaseLostError) {
      return { outcome: "skipped" };
    }
    const code =
      error instanceof AuthHttpError ? error.code : "RETRYABLE_ERROR";
    if (error instanceof ProjectionIntegrityError) {
      await db
        .transaction((tx) =>
          writeProjectionIntegrityAudit(
            tx,
            claimed,
            error.projectionRevisionId,
          ),
        )
        .catch(() => undefined);
    }
    const retryable = !(error instanceof AuthHttpError);
    if (retryable && claimed.attempt_count < MAX_SCHEDULE_ATTEMPTS) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`
          UPDATE private_core.publication_schedules
             SET state = 'active', lease_owner = NULL, lease_expires_at = NULL,
                 last_error = ${code}
           WHERE id = ${claimed.id}::uuid
             AND state = 'active'
             AND lease_owner = ${workerIdentity}
        `);
        await writeAudit(
          tx,
          null,
          "article.schedule.retry",
          claimed.id,
          "error",
          {
            code,
            attempt: claimed.attempt_count,
          },
        );
      });
      return { outcome: "retried", code };
    }
    const targetState = retryable ? "failed" : "blocked";
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE private_core.publication_schedules
           SET state = ${targetState}, lease_owner = NULL,
               lease_expires_at = NULL, last_error = ${code}
         WHERE id = ${claimed.id}::uuid
           AND state = 'active'
           AND lease_owner = ${workerIdentity}
      `);
      await writeAudit(
        tx,
        null,
        targetState === "failed"
          ? "article.schedule.failed"
          : "article.schedule.blocked",
        claimed.id,
        "denied",
        { code, attempt: claimed.attempt_count },
      );
    });
    return { outcome: targetState, code };
  }
}

/**
 * Execute one already-leased schedule as `workerIdentity`. Exposed for Lane E
 * concurrency probes/regression tests; `runDueSchedules` is the production
 * entry point.
 */
export async function executeLeasedSchedule(
  db: CmsDatabase,
  scheduleId: string,
  now: Date,
  workerIdentity: string,
  deps: ScheduleRevalidationDeps = {},
): Promise<ExecutionOutcome> {
  assertWorkerIdentity(workerIdentity);
  const row = await loadSchedule(db, scheduleId, "none");
  if (!row) return { outcome: "skipped" };
  return executeLeasedRow(db, row, now, workerIdentity, deps);
}

/**
 * Claim and execute due schedules as the dedicated `worker_publisher` identity.
 *
 * The same worker only claims bounded batches; concurrent distinct identities
 * are Lane E's concurrency surface. Revalidation runs per row inside a
 * transaction, then the completion UPDATE re-checks the lease atomically. A
 * failure releases the lease for a bounded retry; a revalidation denial is
 * `blocked` and requires an explicit operator retry.
 */
export async function runDueSchedules(
  db: CmsDatabase,
  now: Date,
  workerIdentity: string,
  deps: ScheduleRevalidationDeps = {},
): Promise<ScheduleRunSummary> {
  assertWorkerIdentity(workerIdentity);
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw scheduleError(422, "INVALID_NOW", "now must be a valid timestamp.");
  }
  const leaseExpiresAt = new Date(now.getTime() + SCHEDULE_LEASE_MS);

  const claimedResult = await db.execute(sql`
    UPDATE private_core.publication_schedules
       SET lease_owner = ${workerIdentity},
           lease_expires_at = ${leaseExpiresAt}::timestamptz,
           attempt_count = attempt_count + 1
     WHERE id IN (
       SELECT id
         FROM private_core.publication_schedules
        WHERE state = 'active'
          AND run_at <= ${now}::timestamptz
          AND (lease_expires_at IS NULL OR lease_expires_at <= ${now}::timestamptz)
          AND attempt_count < ${MAX_SCHEDULE_ATTEMPTS}
        ORDER BY run_at ASC, id ASC
        LIMIT ${MAX_SCHEDULE_BATCH}
        FOR UPDATE SKIP LOCKED
     )
     RETURNING ${SCHEDULE_COLUMNS}
  `);
  const claimed = claimedResult.rows as unknown as ScheduleRow[];

  const summary: ScheduleRunSummary = {
    claimed: claimed.length,
    executed: [],
    blocked: [],
    retried: [],
    failed: [],
    skipped: [],
  };

  for (const row of claimed) {
    const result = await executeLeasedRow(db, row, now, workerIdentity, deps);
    if (result.outcome === "executed") summary.executed.push(row.id);
    else if (result.outcome === "blocked")
      summary.blocked.push({ id: row.id, code: result.code });
    else if (result.outcome === "retried")
      summary.retried.push({ id: row.id, code: result.code });
    else if (result.outcome === "failed")
      summary.failed.push({ id: row.id, code: result.code });
    else summary.skipped.push(row.id);
  }
  return summary;
}

export type ScheduleTransaction = Tx;
