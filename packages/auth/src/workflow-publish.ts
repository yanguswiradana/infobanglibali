import "server-only";

import { and, desc, eq, sql } from "drizzle-orm";
import {
  articleRevisions,
  articles,
  corrections,
  outbox,
  publicationEvents,
  recordAuthAuditEvent,
  roleGrants,
  sessions,
  syntheticProjection,
  users,
  withdrawals,
  type CmsDatabase,
} from "@ibb/db";
import { roleHasPermission, type Role } from "@ibb/domain";
import { requireSealedRevision } from "./approval-guard.js";
import {
  createDefaultMediaGate,
  createDefaultTaxonomyGate,
} from "./publication-gates-wiring.js";
import type { PublicationGateInput as GatesPublicationGateInput } from "./publication-gates.js";
import { AuthHttpError } from "./security.js";
import { assertApprovalsComplete } from "./workflow-approvals.js";
import { assertFreezeClear } from "./workflow-freeze.js";

/**
 * Lane D — transactional publication domain (WF-05) and corrections/withdrawal
 * (WF-06).
 *
 * `publishArticleInTransaction` is the worker-callable unit Lane C invokes from
 * inside `runDueSchedules` so schedule completion and publication commit in one
 * transaction. `publishArticle` is the manual CMS route path with in-txn
 * session revalidation.
 *
 * No production bypass flag exists for media/taxonomy: the default gates
 * check live eligibility (legacy v1/v2 revisions defer to the M04 path).
 * Only isolated test adapters may return eligible.
 */

type Tx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];
export type PublishTransaction = Tx;

export interface PublicationRevision {
  id: string;
  articleId: string;
  revisionNo: number;
  title: string;
  summary: string;
  articleType: string;
  riskFlags: unknown;
  embargoAt: Date | string | null;
  sealedAt?: Date | string | null;
  sealedDigest?: string | null;
  integrityVersion?: string | null;
  attributionManifest?: unknown;
}

export interface PublicationGateInput {
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  revision: PublicationRevision;
  manifest: { authors: readonly string[]; contributors: readonly string[] };
}

export type PublicationGateResult =
  { ok: true } | { ok: false; blockers: readonly string[] };

export interface PublicationGate {
  check(input: PublicationGateInput): Promise<PublicationGateResult>;
}

export interface ProjectionPayloadInput extends PublicationGateInput {
  publishedAt: Date;
}

export interface CorrectionSaveInput {
  expectedVersion: number;
  baseRevisionId: string;
  content: unknown;
  metadata: {
    title: string;
    summary?: string;
    seoTitle?: string;
    seoDescription?: string;
    articleType?: "news" | "feature" | "opinion" | "interview" | "analysis";
    riskFlags?: string[];
    embargoAt?: string | null;
  };
  authorProfileIds?: string[];
}

export interface CorrectionSaveResult {
  id: string;
  revisionNo: number;
  version: number;
  reviewState?: string;
}

export interface WorkflowPublicationDeps {
  db: CmsDatabase;
  /** Lane A/F service callback used so corrections always create a revision. */
  saveRevision(
    articleId: string,
    input: CorrectionSaveInput,
  ): Promise<CorrectionSaveResult>;
  now?: () => Date;
  freezeScope?: (article: { deskScopeKey: string }) => string;
  mediaGate?: PublicationGate;
  taxonomyGate?: PublicationGate;
  buildProjectionPayload?: (input: ProjectionPayloadInput) => unknown;
}

export interface PublishIdentity {
  userId: string;
  grantId: string;
  role: Role;
  requestId: string;
  now?: Date;
  /** Manual CMS requests re-read this session inside the publish transaction. */
  sessionId?: string;
}

export interface PublishArticleInput {
  /** Manual route semantics; scheduled execution may omit it. */
  expectedVersion?: number;
  revisionId: string;
  idempotencyKey: string;
}

/**
 * Worker-callable publication unit for Lane C's `runDueSchedules`.
 *
 * Call inside the schedule claim transaction (after the lease claim and
 * schedule-specific revalidation) so projection, pointer, event, audit and
 * outbox commit atomically with the schedule completion. This performs live
 * grant/actor checks but no route/cookie auth and no session re-read (the
 * worker identity has no CMS session).
 */
export interface TransactionalPublishInput {
  articleId: string;
  revisionId: string;
  idempotencyKey: string;
  actorUserId: string;
  grantId: string;
  role: Role;
  requestId: string;
  now: Date;
  expectedVersion?: number;
  mediaGate?: PublicationGate;
  taxonomyGate?: PublicationGate;
  buildProjectionPayload?: (input: ProjectionPayloadInput) => unknown;
}

export interface WithdrawArticleInput {
  expectedVersion: number;
  reason: string;
  noticeText: string;
  idempotencyKey: string;
}

export interface RequestCorrectionInput extends CorrectionSaveInput {
  reason: string;
  noticeText: string;
  idempotencyKey?: string;
}

export interface PublishResult {
  eventId: string;
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  fromState: string;
  toState: "published";
  version: number;
  replay: boolean;
}

export interface WithdrawResult {
  eventId: string;
  withdrawalId: string;
  articleId: string;
  revisionId: string;
  fromState: string;
  toState: "withdrawn";
  withdrawnAt: string;
  version: number;
  replay: boolean;
}

export interface CorrectionResult {
  correctionId: string;
  articleId: string;
  revisionId: string;
  revisionNo: number;
  supersedesRevisionId: string;
  reviewState: string;
}

type PublishOutcome =
  | { ok: true; value: PublishResult }
  | { ok: false; integrityIncident: { projectionRevisionId: string } }
  | {
      ok: false;
      gateIncident: {
        kind: "media" | "taxonomy";
        blockers: readonly string[];
      };
    };

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,200}$/;

export function assertIdempotencyKey(key: string): string {
  const trimmed = key.trim();
  if (!IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
    throw new AuthHttpError(
      422,
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key must be 8-200 safe characters.",
    );
  }
  return trimmed;
}

/**
 * Batch 2 — regional publication requires a primary region for news
 * articles; other types may publish without one. The taxonomy gate
 * enforces this; the M07 terminal block stays in force regardless.
 */
export const primaryRegionRule = {
  primaryRegionRequired: (input: GatesPublicationGateInput): boolean => {
    const revision = input.revision as { articleType?: unknown } | null;
    return revision?.articleType === "news";
  },
};

export function gateError(
  code: string,
  blockers: readonly string[],
  message: string,
): AuthHttpError {
  return new AuthHttpError(409, code, message, {
    blockers: [...blockers],
  });
}

function toRevisionRiskFlags(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((flag): flag is string => typeof flag === "string")
    : [];
}

function defaultProjectionPayload(input: ProjectionPayloadInput): unknown {
  return {
    articleId: input.articleId,
    revisionId: input.revisionId,
    revisionNo: input.revision.revisionNo,
    sealedDigest: input.sealedDigest,
    title: input.revision.title,
    summary: input.revision.summary,
    articleType: input.revision.articleType,
    riskFlags: toRevisionRiskFlags(input.revision.riskFlags),
    embargoAt:
      input.revision.embargoAt instanceof Date
        ? input.revision.embargoAt.toISOString()
        : input.revision.embargoAt,
    publishedAt: input.publishedAt.toISOString(),
    synthetic: true,
  };
}

export async function assertLiveActor(
  tx: Tx,
  identity: PublishIdentity,
  article: { id: string; ownerUserId: string; deskScopeKey: string },
  permission: "article.publish" | "article.withdraw" | "correction.manage",
  now: Date,
): Promise<void> {
  const [grant] = await tx
    .select()
    .from(roleGrants)
    .where(eq(roleGrants.id, identity.grantId))
    .limit(1);

  if (!grant || grant.revokedAt) {
    throw new AuthHttpError(
      403,
      "GRANT_REVOKED",
      "The active grant is no longer live.",
    );
  }
  if (grant.userId !== identity.userId) {
    throw new AuthHttpError(
      403,
      "GRANT_MISMATCH",
      "The active grant does not belong to the actor.",
    );
  }
  if (grant.role !== identity.role) {
    throw new AuthHttpError(
      403,
      "GRANT_MISMATCH",
      "The active grant role changed; refresh the session.",
    );
  }
  if (!roleHasPermission(grant.role as Role, permission)) {
    throw new AuthHttpError(
      403,
      "PERMISSION_DENIED",
      "The active grant cannot perform this action.",
    );
  }
  if (grant.scopeType === "desk" && grant.scopeKey !== article.deskScopeKey) {
    throw new AuthHttpError(
      403,
      "SCOPE_DENIED",
      "The grant scope does not cover this article.",
    );
  }
  if (permission === "correction.manage" && grant.role === "staff") {
    // Staff corrections remain own-or-assigned; desk membership alone never
    // widens the object scope.
    if (grant.scopeType === "own" && article.ownerUserId !== identity.userId) {
      throw new AuthHttpError(
        403,
        "SCOPE_DENIED",
        "Staff correction scope is limited to owned articles.",
      );
    }
    if (grant.scopeType === "assigned") {
      const assignment = await tx.execute(sql`
        SELECT 1 FROM private_core.assignments
         WHERE article_id = ${article.id}
           AND assignee_user_id = ${identity.userId}
           AND state = 'open'
         LIMIT 1
      `);
      if (assignment.rows.length === 0) {
        throw new AuthHttpError(
          403,
          "SCOPE_DENIED",
          "Staff correction scope is limited to assigned articles.",
        );
      }
    }
    if (grant.scopeType !== "own" && grant.scopeType !== "assigned") {
      throw new AuthHttpError(
        403,
        "SCOPE_DENIED",
        "Staff correction scope is limited to own or assigned articles.",
      );
    }
  }

  const [actor] = await tx
    .select({
      status: users.status,
      authzEpoch: users.authzEpoch,
    })
    .from(users)
    .where(eq(users.id, identity.userId))
    .limit(1);
  if (!actor || actor.status !== "active") {
    throw new AuthHttpError(
      403,
      "ACTOR_INACTIVE",
      "The actor account is not active.",
    );
  }

  if (identity.sessionId) {
    // Manual publish must prove the cookie session is still valid at commit
    // time, not just at route entry.
    const [session] = await tx
      .select()
      .from(sessions)
      .where(eq(sessions.id, identity.sessionId))
      .limit(1);
    if (!session || session.revokedAt) {
      throw new AuthHttpError(
        401,
        "SESSION_REVOKED",
        "The session is no longer valid.",
      );
    }
    if (session.userId !== identity.userId) {
      throw new AuthHttpError(
        401,
        "SESSION_MISMATCH",
        "The session does not belong to the actor.",
      );
    }
    if (session.activeGrantId !== identity.grantId) {
      throw new AuthHttpError(
        401,
        "SESSION_CHANGED",
        "The active grant changed; refresh the session.",
      );
    }
    if (
      session.expiresAt.getTime() <= now.getTime() ||
      session.absoluteExpiresAt.getTime() <= now.getTime()
    ) {
      throw new AuthHttpError(
        401,
        "SESSION_EXPIRED",
        "The session has expired.",
      );
    }
    if (session.authzEpoch !== actor.authzEpoch) {
      throw new AuthHttpError(
        401,
        "STALE_EPOCH",
        "The session authorization epoch is stale.",
      );
    }
  }
}

async function cancelActiveSchedules(tx: Tx, articleId: string): Promise<void> {
  // updated_at is trigger-maintained (Lane C grant covers the lease/lifecycle
  // columns), so do not write it here.
  await tx.execute(sql`
    UPDATE private_core.publication_schedules
       SET state = 'cancelled'
     WHERE article_id = ${articleId}
       AND state = 'active'
  `);
}

export async function recordGateBlockedIncident(
  db: CmsDatabase,
  identity: PublishIdentity,
  articleId: string,
  revisionId: string,
  input: { kind: "media" | "taxonomy"; blockers: readonly string[] },
  idempotencyKey: string,
): Promise<void> {
  const code = input.kind === "media" ? "MEDIA_BLOCKED" : "TAXONOMY_BLOCKED";
  await db.transaction(async (tx) => {
    await recordAuthAuditEvent(tx, {
      actorUserId: identity.userId,
      actorActiveGrantId: identity.grantId,
      actorActiveRole: identity.role,
      action: "publication.gate.blocked",
      targetType: "article",
      targetId: articleId,
      outcome: "denied",
      traceId: identity.requestId,
      redactedDiff: {
        code,
        kind: input.kind,
        revisionId,
        blockers: [...input.blockers],
      },
    });
    await tx
      .insert(outbox)
      .values({
        aggregateType: "article",
        aggregateId: articleId,
        eventType: "integrity.gate",
        payload: {
          articleId,
          revisionId,
          code,
          kind: input.kind,
          blockers: [...input.blockers],
        },
        idempotencyKey: `${idempotencyKey}:gate`,
      })
      .onConflictDoNothing();
  });
}

export async function recordProjectionIntegrityIncident(
  db: CmsDatabase,
  identity: PublishIdentity,
  articleId: string,
  projectionRevisionId: string,
  idempotencyKey: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await recordAuthAuditEvent(tx, {
      actorUserId: identity.userId,
      actorActiveGrantId: identity.grantId,
      actorActiveRole: identity.role,
      action: "projection.integrity",
      targetType: "article",
      targetId: articleId,
      outcome: "error",
      traceId: identity.requestId,
      redactedDiff: {
        code: "PROJECTION_INTEGRITY",
        projectionRevisionId,
      },
    });
    await tx
      .insert(outbox)
      .values({
        aggregateType: "article",
        aggregateId: articleId,
        eventType: "integrity.projection",
        payload: {
          articleId,
          projectionRevisionId,
          code: "PROJECTION_INTEGRITY",
        },
        idempotencyKey: `${idempotencyKey}:integrity`,
      })
      .onConflictDoNothing();
  });
}

async function runPublishInTransaction(
  tx: Tx,
  identity: PublishIdentity,
  articleId: string,
  input: {
    revisionId: string;
    idempotencyKey: string;
    expectedVersion?: number;
  },
  options: {
    now: Date;
    mediaGate: PublicationGate;
    taxonomyGate: PublicationGate;
    buildProjectionPayload: (input: ProjectionPayloadInput) => unknown;
    freezeScope: (article: { deskScopeKey: string }) => string;
  },
): Promise<PublishOutcome> {
  const [article] = await tx
    .select()
    .from(articles)
    .where(eq(articles.id, articleId))
    .for("update")
    .limit(1);
  if (!article) {
    throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
  }

  await assertLiveActor(tx, identity, article, "article.publish", options.now);

  // Idempotency replay is checked BEFORE If-Match/expectedVersion so a retry
  // with the original version still replays instead of 409ing on the bump.
  const [existingByKey] = await tx
    .select()
    .from(publicationEvents)
    .where(eq(publicationEvents.idempotencyKey, input.idempotencyKey))
    .limit(1);
  if (existingByKey) {
    if (
      existingByKey.articleId !== articleId ||
      existingByKey.revisionId !== input.revisionId ||
      existingByKey.toState !== "published"
    ) {
      throw new AuthHttpError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key was already used for a different publication.",
      );
    }
    return {
      ok: true,
      value: {
        eventId: existingByKey.id,
        articleId,
        revisionId: existingByKey.revisionId,
        sealedDigest: existingByKey.sealedDigest,
        fromState: existingByKey.fromState,
        toState: "published" as const,
        version: article.version,
        replay: true,
      },
    };
  }

  if (
    input.expectedVersion !== undefined &&
    article.version !== input.expectedVersion
  ) {
    throw new AuthHttpError(
      409,
      "VERSION_CONFLICT",
      "Article version mismatch.",
    );
  }

  const evidence = await requireSealedRevision(tx, input.revisionId);
  if (evidence.revision.articleId !== articleId) {
    throw new AuthHttpError(
      409,
      "REVISION_MISMATCH",
      "The revision does not belong to this article.",
    );
  }

  const [latestForRevision] = await tx
    .select()
    .from(publicationEvents)
    .where(
      and(
        eq(publicationEvents.articleId, articleId),
        eq(publicationEvents.revisionId, input.revisionId),
        eq(publicationEvents.toState, "published"),
      ),
    )
    .orderBy(desc(publicationEvents.createdAt))
    .limit(1);

  if (
    latestForRevision &&
    article.publicationState === "published" &&
    article.publishedRevisionId === input.revisionId
  ) {
    return {
      ok: true,
      value: {
        eventId: latestForRevision.id,
        articleId,
        revisionId: latestForRevision.revisionId,
        sealedDigest: latestForRevision.sealedDigest,
        fromState: latestForRevision.fromState,
        toState: "published" as const,
        version: article.version,
        replay: true,
      },
    };
  }

  await assertApprovalsComplete(tx, {
    articleId,
    revisionId: evidence.revision.id,
  });

  const embargoAt = evidence.revision.embargoAt
    ? new Date(evidence.revision.embargoAt)
    : null;
  if (embargoAt && embargoAt.getTime() > options.now.getTime()) {
    throw new AuthHttpError(
      409,
      "EMBARGO_ACTIVE",
      "The revision embargo has not passed.",
    );
  }

  const gateInput: PublicationGateInput = {
    articleId,
    revisionId: evidence.revision.id,
    sealedDigest: evidence.digest,
    revision: evidence.revision,
    manifest: evidence.manifest,
  };

  const media = await options.mediaGate.check(gateInput);
  if (!media.ok) {
    return {
      ok: false,
      gateIncident: { kind: "media" as const, blockers: media.blockers },
    };
  }
  const taxonomy = await options.taxonomyGate.check(gateInput);
  if (!taxonomy.ok) {
    return {
      ok: false,
      gateIncident: { kind: "taxonomy" as const, blockers: taxonomy.blockers },
    };
  }

  // SEC-16 detection point: the stored synthetic projection must still match
  // the live sealed manifest of the revision it points at.
  const [projection] = await tx
    .select()
    .from(syntheticProjection)
    .where(eq(syntheticProjection.articleId, articleId))
    .for("update")
    .limit(1);
  if (projection) {
    let storedDigest: string | null;
    try {
      const projectionEvidence = await requireSealedRevision(
        tx,
        projection.revisionId,
      );
      storedDigest = projectionEvidence.digest;
    } catch {
      storedDigest = null;
    }
    if (!storedDigest || storedDigest !== projection.sealedDigest) {
      return {
        ok: false,
        integrityIncident: { projectionRevisionId: projection.revisionId },
      };
    }
  }

  const payload = options.buildProjectionPayload({
    ...gateInput,
    publishedAt: options.now,
  });
  await tx
    .insert(syntheticProjection)
    .values({
      articleId,
      revisionId: evidence.revision.id,
      sealedDigest: evidence.digest,
      payload,
      updatedAt: options.now,
    })
    .onConflictDoUpdate({
      target: syntheticProjection.articleId,
      set: {
        revisionId: evidence.revision.id,
        sealedDigest: evidence.digest,
        payload,
        updatedAt: options.now,
      },
    });

  const fromState = article.publicationState;
  const nextVersion = article.version + 1;
  await tx
    .update(articles)
    .set({
      publishedRevisionId: evidence.revision.id,
      publicationState: "published",
      version: nextVersion,
      updatedAt: options.now,
    })
    .where(eq(articles.id, articleId));

  await cancelActiveSchedules(tx, articleId);

  const [event] = await tx
    .insert(publicationEvents)
    .values({
      articleId,
      revisionId: evidence.revision.id,
      sealedDigest: evidence.digest,
      fromState,
      toState: "published",
      actorUserId: identity.userId,
      grantId: identity.grantId,
      idempotencyKey: input.idempotencyKey,
    })
    .returning();

  await tx
    .insert(outbox)
    .values({
      aggregateType: "article",
      aggregateId: articleId,
      eventType: "article.published",
      payload: {
        articleId,
        revisionId: evidence.revision.id,
        sealedDigest: evidence.digest,
      },
      idempotencyKey: input.idempotencyKey,
    })
    .onConflictDoNothing();

  await recordAuthAuditEvent(tx, {
    actorUserId: identity.userId,
    actorActiveGrantId: identity.grantId,
    actorActiveRole: identity.role,
    action: "article.publish",
    targetType: "article",
    targetId: articleId,
    outcome: "allowed",
    traceId: identity.requestId,
    redactedDiff: {
      revisionId: evidence.revision.id,
      sealedDigest: evidence.digest,
      fromState,
      toState: "published",
    },
  });

  // Mirror Lane C's assertFreezeClear: after all staging writes, take the
  // freeze row locks and re-check so a concurrent freeze cannot lose the race
  // before commit.
  await assertFreezeClear(tx, [options.freezeScope(article)]);

  return {
    ok: true,
    value: {
      eventId: event!.id,
      articleId,
      revisionId: evidence.revision.id,
      sealedDigest: evidence.digest,
      fromState,
      toState: "published" as const,
      version: nextVersion,
      replay: false,
    },
  };
}

/**
 * Worker/scheduled publication entry point. The caller owns the transaction so
 * the schedule completion UPDATE can commit with the publication writes.
 */
export async function publishArticleInTransaction(
  db: CmsDatabase,
  tx: PublishTransaction,
  input: TransactionalPublishInput,
): Promise<PublishResult> {
  const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
  const identity: PublishIdentity = {
    userId: input.actorUserId,
    grantId: input.grantId,
    role: input.role,
    requestId: input.requestId,
    now: input.now,
  };
  const outcome = await runPublishInTransaction(
    tx,
    identity,
    input.articleId,
    {
      revisionId: input.revisionId,
      idempotencyKey,
      ...(input.expectedVersion !== undefined
        ? { expectedVersion: input.expectedVersion }
        : {}),
    },
    {
      now: input.now,
      // Batch 2 — real eligibility over live rows (legacy v1/v2 defer to
      // the M04 path inside the gates). Explicit per-call gates still win.
      mediaGate: input.mediaGate ?? createDefaultMediaGate(db),
      taxonomyGate:
        input.taxonomyGate ?? createDefaultTaxonomyGate(db, primaryRegionRule),
      buildProjectionPayload:
        input.buildProjectionPayload ?? defaultProjectionPayload,
      // The article's desk scope; assertFreezeClear/isFrozen always add org.
      freezeScope: (article) => article.deskScopeKey,
    },
  );
  if (!outcome.ok) {
    if ("gateIncident" in outcome) {
      await recordGateBlockedIncident(
        db,
        identity,
        input.articleId,
        input.revisionId,
        outcome.gateIncident,
        idempotencyKey,
      );
      const code =
        outcome.gateIncident.kind === "media"
          ? "MEDIA_BLOCKED"
          : "TAXONOMY_BLOCKED";
      throw gateError(
        code,
        outcome.gateIncident.blockers,
        "Media and taxonomy eligibility is not satisfied.",
      );
    }
    await recordProjectionIntegrityIncident(
      db,
      identity,
      input.articleId,
      outcome.integrityIncident.projectionRevisionId,
      idempotencyKey,
    );
    throw new AuthHttpError(
      409,
      "PROJECTION_INTEGRITY",
      "The synthetic projection no longer matches the sealed revision.",
    );
  }
  return outcome.value;
}

/** Explicit alias for Lane C's runDueSchedules wiring. */
export const publishScheduledArticle = publishArticleInTransaction;

export function createWorkflowPublicationService(
  deps: WorkflowPublicationDeps,
) {
  const nowFn = deps.now ?? (() => new Date());
  const freezeScope =
    deps.freezeScope ??
    ((article: { deskScopeKey: string }) => article.deskScopeKey);
  const mediaGate = deps.mediaGate ?? createDefaultMediaGate(deps.db);
  const taxonomyGate =
    deps.taxonomyGate ?? createDefaultTaxonomyGate(deps.db, primaryRegionRule);
  const buildProjectionPayload =
    deps.buildProjectionPayload ?? defaultProjectionPayload;

  return {
    async publishArticle(
      identity: PublishIdentity,
      articleId: string,
      input: PublishArticleInput,
    ): Promise<PublishResult> {
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
      const now = identity.now ?? nowFn();

      const outcome = await deps.db.transaction((tx) =>
        runPublishInTransaction(
          tx,
          identity,
          articleId,
          {
            revisionId: input.revisionId,
            idempotencyKey,
            ...(input.expectedVersion !== undefined
              ? { expectedVersion: input.expectedVersion }
              : {}),
          },
          { now, mediaGate, taxonomyGate, buildProjectionPayload, freezeScope },
        ),
      );

      if (!outcome.ok) {
        if ("gateIncident" in outcome) {
          await recordGateBlockedIncident(
            deps.db,
            identity,
            articleId,
            input.revisionId,
            outcome.gateIncident,
            idempotencyKey,
          );
          const code =
            outcome.gateIncident.kind === "media"
              ? "MEDIA_BLOCKED"
              : "TAXONOMY_BLOCKED";
          throw gateError(
            code,
            outcome.gateIncident.blockers,
            "Media and taxonomy eligibility is not satisfied.",
          );
        }
        await recordProjectionIntegrityIncident(
          deps.db,
          identity,
          articleId,
          outcome.integrityIncident.projectionRevisionId,
          idempotencyKey,
        );
        throw new AuthHttpError(
          409,
          "PROJECTION_INTEGRITY",
          "The synthetic projection no longer matches the sealed revision.",
        );
      }

      return outcome.value;
    },

    async withdrawArticle(
      identity: PublishIdentity,
      articleId: string,
      input: WithdrawArticleInput,
    ): Promise<WithdrawResult> {
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
      const now = identity.now ?? nowFn();

      return deps.db.transaction(async (tx) => {
        const [article] = await tx
          .select()
          .from(articles)
          .where(eq(articles.id, articleId))
          .for("update")
          .limit(1);
        if (!article) {
          throw new AuthHttpError(
            404,
            "NOT_FOUND",
            "Article is not available.",
          );
        }

        await assertLiveActor(tx, identity, article, "article.withdraw", now);

        // Replay before If-Match, exactly like publish.
        const [existingByKey] = await tx
          .select()
          .from(publicationEvents)
          .where(eq(publicationEvents.idempotencyKey, idempotencyKey))
          .limit(1);
        if (existingByKey) {
          if (
            existingByKey.articleId !== articleId ||
            existingByKey.toState !== "withdrawn"
          ) {
            throw new AuthHttpError(
              409,
              "IDEMPOTENCY_CONFLICT",
              "Idempotency-Key was already used for a different action.",
            );
          }
          const [existingWithdrawal] = await tx
            .select()
            .from(withdrawals)
            .where(
              and(
                eq(withdrawals.articleId, articleId),
                eq(withdrawals.revisionId, existingByKey.revisionId),
              ),
            )
            .orderBy(desc(withdrawals.withdrawnAt))
            .limit(1);
          if (!existingWithdrawal) {
            throw new AuthHttpError(
              409,
              "IDEMPOTENCY_CONFLICT",
              "Withdrawal record is missing for the replayed event.",
            );
          }
          return {
            eventId: existingByKey.id,
            withdrawalId: existingWithdrawal.id,
            articleId,
            revisionId: existingByKey.revisionId,
            fromState: existingByKey.fromState,
            toState: "withdrawn" as const,
            withdrawnAt: existingWithdrawal.withdrawnAt.toISOString(),
            version: article.version,
            replay: true,
          };
        }

        if (article.version !== input.expectedVersion) {
          throw new AuthHttpError(
            409,
            "VERSION_CONFLICT",
            "Article version mismatch.",
          );
        }

        if (
          article.publicationState !== "published" ||
          !article.publishedRevisionId
        ) {
          throw new AuthHttpError(
            409,
            "NOT_PUBLISHED",
            "Only a published article can be withdrawn.",
          );
        }

        const evidence = await requireSealedRevision(
          tx,
          article.publishedRevisionId,
        );

        const [withdrawal] = await tx
          .insert(withdrawals)
          .values({
            articleId,
            revisionId: evidence.revision.id,
            reason: input.reason.trim(),
            noticeText: input.noticeText.trim(),
            actorUserId: identity.userId,
            withdrawnAt: now,
          })
          .returning();

        const fromState = article.publicationState;
        const nextVersion = article.version + 1;
        await tx
          .update(articles)
          .set({
            publicationState: "withdrawn",
            version: nextVersion,
            updatedAt: now,
          })
          .where(eq(articles.id, articleId));

        await tx
          .delete(syntheticProjection)
          .where(eq(syntheticProjection.articleId, articleId));

        await cancelActiveSchedules(tx, articleId);

        const [event] = await tx
          .insert(publicationEvents)
          .values({
            articleId,
            revisionId: evidence.revision.id,
            sealedDigest: evidence.digest,
            fromState,
            toState: "withdrawn",
            actorUserId: identity.userId,
            grantId: identity.grantId,
            idempotencyKey,
          })
          .returning();

        await tx
          .insert(outbox)
          .values({
            aggregateType: "article",
            aggregateId: articleId,
            eventType: "article.withdrawn",
            payload: {
              articleId,
              revisionId: evidence.revision.id,
              sealedDigest: evidence.digest,
            },
            idempotencyKey,
          })
          .onConflictDoNothing();

        await recordAuthAuditEvent(tx, {
          actorUserId: identity.userId,
          actorActiveGrantId: identity.grantId,
          actorActiveRole: identity.role,
          action: "article.withdraw",
          targetType: "article",
          targetId: articleId,
          outcome: "allowed",
          traceId: identity.requestId,
          redactedDiff: {
            revisionId: evidence.revision.id,
            fromState,
            toState: "withdrawn",
            reason: input.reason.trim(),
            noticeLength: input.noticeText.trim().length,
          },
        });

        return {
          eventId: event!.id,
          withdrawalId: withdrawal!.id,
          articleId,
          revisionId: evidence.revision.id,
          fromState,
          toState: "withdrawn" as const,
          withdrawnAt: withdrawal!.withdrawnAt.toISOString(),
          version: nextVersion,
          replay: false,
        };
      });
    },

    async requestCorrection(
      identity: PublishIdentity,
      articleId: string,
      input: RequestCorrectionInput,
    ): Promise<CorrectionResult> {
      const db = deps.db;
      const now = identity.now ?? nowFn();

      // Read the article to ensure a correction targets a published article.
      const [article] = await db
        .select()
        .from(articles)
        .where(eq(articles.id, articleId))
        .limit(1);
      if (!article) {
        throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
      }
      if (
        article.publicationState !== "published" ||
        !article.publishedRevisionId
      ) {
        throw new AuthHttpError(
          409,
          "NOT_PUBLISHED",
          "Corrections can only target a published article.",
        );
      }

      const saved = await deps.saveRevision(articleId, {
        expectedVersion: input.expectedVersion,
        baseRevisionId: input.baseRevisionId,
        content: input.content,
        metadata: input.metadata,
        ...(input.authorProfileIds
          ? { authorProfileIds: input.authorProfileIds }
          : {}),
      });

      return db.transaction(async (tx) => {
        const [locked] = await tx
          .select()
          .from(articles)
          .where(eq(articles.id, articleId))
          .for("update")
          .limit(1);
        if (!locked) {
          throw new AuthHttpError(
            404,
            "NOT_FOUND",
            "Article is not available.",
          );
        }
        await assertLiveActor(tx, identity, locked, "correction.manage", now);

        if (
          locked.publicationState !== "published" ||
          !locked.publishedRevisionId
        ) {
          throw new AuthHttpError(
            409,
            "NOT_PUBLISHED",
            "The article is no longer published.",
          );
        }

        const [revision] = await tx
          .select({
            id: articleRevisions.id,
            articleId: articleRevisions.articleId,
            revisionNo: articleRevisions.revisionNo,
          })
          .from(articleRevisions)
          .where(eq(articleRevisions.id, saved.id))
          .limit(1);
        if (!revision || revision.articleId !== articleId) {
          throw new AuthHttpError(
            409,
            "REVISION_MISMATCH",
            "The correction revision does not belong to this article.",
          );
        }
        if (revision.id === locked.publishedRevisionId) {
          throw new AuthHttpError(
            409,
            "NO_CORRECTION",
            "A correction must create a new revision.",
          );
        }

        let correctionRow: { id: string; createdAt: Date } | undefined;
        try {
          [correctionRow] = await tx
            .insert(corrections)
            .values({
              articleId,
              revisionId: revision.id,
              supersedesRevisionId: locked.publishedRevisionId,
              reason: input.reason.trim(),
              noticeText: input.noticeText.trim(),
              actorUserId: identity.userId,
            })
            .returning({
              id: corrections.id,
              createdAt: corrections.createdAt,
            });
        } catch (error) {
          const code =
            (error as { code?: string }).code ??
            (error as { cause?: { code?: string } }).cause?.code;
          if (code === "23505") {
            throw new AuthHttpError(
              409,
              "CORRECTION_REPLAY",
              "A correction already exists for this revision.",
            );
          }
          throw error;
        }
        if (!correctionRow) {
          throw new AuthHttpError(
            503,
            "CORRECTION_UNAVAILABLE",
            "Correction could not be recorded.",
          );
        }

        await recordAuthAuditEvent(tx, {
          actorUserId: identity.userId,
          actorActiveGrantId: identity.grantId,
          actorActiveRole: identity.role,
          action: "article.correction.request",
          targetType: "article",
          targetId: articleId,
          outcome: "allowed",
          traceId: identity.requestId,
          redactedDiff: {
            revisionId: revision.id,
            revisionNo: revision.revisionNo,
            supersedesRevisionId: locked.publishedRevisionId,
            reason: input.reason.trim(),
            noticeLength: input.noticeText.trim().length,
          },
        });

        return {
          correctionId: correctionRow.id,
          articleId,
          revisionId: revision.id,
          revisionNo: revision.revisionNo,
          supersedesRevisionId: locked.publishedRevisionId,
          reviewState: saved.reviewState ?? "draft",
        };
      });
    },
  };
}
