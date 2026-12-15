import "server-only";

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  articleRevisions,
  articles,
  outbox,
  previewGrants,
  publicationBreaking,
  publishedArticles,
  publishedMedia,
  recordAuthAuditEvent,
  type CmsDatabase,
} from "@ibb/db";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import { syncPublicProjectionInTransaction } from "./workflow-publication.js";
import {
  assertIdempotencyKey,
  assertLiveActor,
  type PublishIdentity,
} from "./workflow-publish.js";

/**
 * M07 Lane E — breaking/rollback journal (018) and projection purge.
 *
 * `declareBreaking` records an urgent supersession intent in
 * `private_core.publication_breaking`. `executePurge` reconciles the public
 * projection: media refs are deleted, the article row is kept and stamped
 * `withdrawn_at` for audit, and the journal row receives its purge receipt.
 * Both operations re-read the live grant/actor inside the transaction (the
 * same `assertLiveActor` pattern the M04 publish/withdraw paths use).
 *
 * Replay: the `article.public.purged` outbox row is the durable idempotency
 * record. Reusing a key for the same article is an idempotent replay; reusing
 * it for another article or event type is a conflict. A different key for the
 * same article is an allowed repurge that is a no-op once media is gone.
 */

type Tx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];

const BREAKING_REASON_MIN = 3;
const BREAKING_REASON_MAX = 500;
const PURGE_EVENT_TYPE = "article.public.purged" as const;

export interface BreakingServiceDeps {
  db: CmsDatabase;
  now?: () => Date;
}

export interface DeclareBreakingInput {
  supersedesRevisionId: string;
  reason: string;
  expiresAt?: string | Date | undefined;
}

export interface DeclareBreakingResult {
  id: string;
}

export interface ExecutePurgeInput {
  breakingId: string;
  idempotencyKey: string;
}

export interface PurgeResult {
  articleId: string;
  breakingId: string;
  purgedMedia: number;
  withdrawnAt: string;
  replay: boolean;
}

interface PurgeReceipt {
  purgedMedia?: unknown;
  at?: unknown;
}

function identityFromContext(ctx: AuthenticatedContext): PublishIdentity {
  return {
    userId: ctx.actor.id,
    grantId: ctx.activeGrant.id,
    role: ctx.activeGrant.role,
    requestId: ctx.requestId,
    now: ctx.now,
    sessionId: ctx.session.id,
  };
}

function assertBreakingReason(value: string): string {
  const reason = typeof value === "string" ? value.trim() : "";
  if (
    reason.length < BREAKING_REASON_MIN ||
    reason.length > BREAKING_REASON_MAX
  ) {
    throw new AuthHttpError(
      422,
      "INVALID_REASON",
      `Reason must be between ${BREAKING_REASON_MIN} and ${BREAKING_REASON_MAX} characters.`,
    );
  }
  return reason;
}

function receiptMediaCount(receipt: unknown): number {
  const value = (receipt as PurgeReceipt | null)?.purgedMedia;
  return typeof value === "number" ? value : 0;
}

async function lockArticle(
  tx: Tx,
  articleId: string,
): Promise<{
  id: string;
  ownerUserId: string;
  deskScopeKey: string;
}> {
  const [article] = await tx
    .select({
      id: articles.id,
      ownerUserId: articles.ownerUserId,
      deskScopeKey: articles.deskScopeKey,
    })
    .from(articles)
    .where(eq(articles.id, articleId))
    .for("update")
    .limit(1);
  if (!article) {
    throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
  }
  return article;
}

export function createBreakingService(deps: BreakingServiceDeps) {
  const nowFn = deps.now ?? (() => new Date());

  async function declareBreaking(
    ctx: AuthenticatedContext,
    articleId: string,
    input: DeclareBreakingInput,
  ): Promise<DeclareBreakingResult> {
    const reason = assertBreakingReason(input.reason);
    const now = ctx.now ?? nowFn();
    let expiresAt: Date | null = null;
    if (input.expiresAt !== undefined) {
      expiresAt =
        input.expiresAt instanceof Date
          ? input.expiresAt
          : new Date(input.expiresAt);
      if (
        Number.isNaN(expiresAt.getTime()) ||
        expiresAt.getTime() <= now.getTime()
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_EXPIRY",
          "Breaking expiry must be a valid future timestamp.",
        );
      }
    }

    return deps.db.transaction(async (tx) => {
      const article = await lockArticle(tx, articleId);
      await assertLiveActor(
        tx,
        identityFromContext(ctx),
        article,
        "article.publish",
        now,
      );

      const [revision] = await tx
        .select({
          id: articleRevisions.id,
          articleId: articleRevisions.articleId,
        })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, input.supersedesRevisionId))
        .limit(1);
      if (!revision) {
        throw new AuthHttpError(
          404,
          "REVISION_NOT_FOUND",
          "The superseded revision is not available.",
        );
      }
      if (revision.articleId !== articleId) {
        throw new AuthHttpError(
          409,
          "REVISION_MISMATCH",
          "The superseded revision does not belong to this article.",
        );
      }

      const [row] = await tx
        .insert(publicationBreaking)
        .values({
          articleId,
          supersedesRevisionId: revision.id,
          reason,
          expiresAt,
        })
        .returning({ id: publicationBreaking.id });
      if (!row) {
        throw new AuthHttpError(
          503,
          "BREAKING_UNAVAILABLE",
          "Breaking declaration could not be recorded.",
        );
      }

      await recordAuthAuditEvent(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: "article.breaking.declare",
        targetType: "article",
        targetId: articleId,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          breakingId: row.id,
          supersedesRevisionId: revision.id,
          reason,
        },
      });

      return { id: row.id };
    });
  }

  async function executePurge(
    ctx: AuthenticatedContext,
    articleId: string,
    input: ExecutePurgeInput,
  ): Promise<PurgeResult> {
    const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
    const now = ctx.now ?? nowFn();

    return deps.db.transaction(async (tx) => {
      const article = await lockArticle(tx, articleId);
      await assertLiveActor(
        tx,
        identityFromContext(ctx),
        article,
        "article.publish",
        now,
      );

      const [existingEvent] = await tx
        .select({
          id: outbox.id,
          aggregateId: outbox.aggregateId,
          eventType: outbox.eventType,
        })
        .from(outbox)
        .where(eq(outbox.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existingEvent) {
        if (
          existingEvent.aggregateId !== articleId ||
          existingEvent.eventType !== PURGE_EVENT_TYPE
        ) {
          throw new AuthHttpError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key was already used for a different purge.",
          );
        }
        const [journal] = await tx
          .select({
            id: publicationBreaking.id,
            receipt: publicationBreaking.receipt,
          })
          .from(publicationBreaking)
          .where(
            and(
              eq(publicationBreaking.id, input.breakingId),
              eq(publicationBreaking.articleId, articleId),
            ),
          )
          .limit(1);
        const [projection] = await tx
          .select({ withdrawnAt: publishedArticles.withdrawnAt })
          .from(publishedArticles)
          .where(eq(publishedArticles.articleId, articleId))
          .limit(1);
        return {
          articleId,
          breakingId: journal?.id ?? input.breakingId,
          purgedMedia: receiptMediaCount(journal?.receipt),
          withdrawnAt: (
            projection?.withdrawnAt ??
            new Date(receiptTime(journal?.receipt) ?? now)
          ).toISOString(),
          replay: true,
        };
      }

      const [journal] = await tx
        .select({
          id: publicationBreaking.id,
          supersedesRevisionId: publicationBreaking.supersedesRevisionId,
          purgedAt: publicationBreaking.purgedAt,
          receipt: publicationBreaking.receipt,
        })
        .from(publicationBreaking)
        .where(
          and(
            eq(publicationBreaking.id, input.breakingId),
            eq(publicationBreaking.articleId, articleId),
          ),
        )
        .for("update")
        .limit(1);
      if (!journal) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "The breaking journal entry is not available.",
        );
      }

      // 00-09: Revision-scoped purge — if a newer replacement revision is
      // already live in `published_articles`, a stale purge must NOT withdraw
      // the replacement or delete its shared media.
      const [liveProjection] = await tx
        .select({
          revisionId: publishedArticles.revisionId,
          withdrawnAt: publishedArticles.withdrawnAt,
        })
        .from(publishedArticles)
        .where(eq(publishedArticles.articleId, articleId))
        .limit(1);

      const isStaleTarget =
        liveProjection !== undefined &&
        liveProjection.revisionId !== journal.supersedesRevisionId;

      let deletedMediaCount = 0;
      let withdrawnAtResult: Date | null = liveProjection?.withdrawnAt ?? null;
      if (!isStaleTarget) {
        const deletedMedia = await tx
          .delete(publishedMedia)
          .where(eq(publishedMedia.articleId, articleId))
          .returning({ assetId: publishedMedia.assetId });
        deletedMediaCount = deletedMedia.length;

        const [projection] = await tx
          .update(publishedArticles)
          .set({ withdrawnAt: now })
          .where(
            and(
              eq(publishedArticles.articleId, articleId),
              eq(publishedArticles.revisionId, journal.supersedesRevisionId),
            ),
          )
          .returning({ withdrawnAt: publishedArticles.withdrawnAt });
        withdrawnAtResult = projection?.withdrawnAt ?? now;
      }

      // Revoke preview grants scoped to the superseded revision (or all when
      // not stale).
      await tx
        .update(previewGrants)
        .set({ revokedAt: now })
        .where(
          and(
            isNull(previewGrants.revokedAt),
            isStaleTarget
              ? eq(previewGrants.revisionId, journal.supersedesRevisionId)
              : inArray(
                  previewGrants.revisionId,
                  tx
                    .select({ id: articleRevisions.id })
                    .from(articleRevisions)
                    .where(eq(articleRevisions.articleId, articleId)),
                ),
          ),
        );

      const receipt = {
        purgedMedia: deletedMediaCount,
        staleSkipped: isStaleTarget,
        at: now.toISOString(),
      };
      await tx
        .update(publicationBreaking)
        .set({ purgedAt: journal.purgedAt ?? now, receipt })
        .where(eq(publicationBreaking.id, journal.id));

      await tx
        .insert(outbox)
        .values({
          aggregateType: "article",
          aggregateId: articleId,
          eventType: PURGE_EVENT_TYPE,
          payload: {
            articleId,
            breakingId: journal.id,
            staleSkipped: isStaleTarget,
          },
          idempotencyKey,
        })
        .onConflictDoNothing();

      await recordAuthAuditEvent(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: "article.breaking.purge",
        targetType: "article",
        targetId: articleId,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          breakingId: journal.id,
          purgedMedia: deletedMediaCount,
          staleSkipped: isStaleTarget,
        },
      });

      return {
        articleId,
        breakingId: journal.id,
        purgedMedia: deletedMediaCount,
        withdrawnAt: (withdrawnAtResult ?? now).toISOString(),
        replay: false,
      };
    });
  }

  async function isBreakingActive(
    articleId: string,
    at?: Date,
  ): Promise<boolean> {
    const checkAt = at ?? nowFn();
    const [latest] = await deps.db
      .select({
        expiresAt: publicationBreaking.expiresAt,
        purgedAt: publicationBreaking.purgedAt,
        rolledBackAt: publicationBreaking.rolledBackAt,
      })
      .from(publicationBreaking)
      .where(eq(publicationBreaking.articleId, articleId))
      .orderBy(desc(publicationBreaking.createdAt))
      .limit(1);
    if (!latest) return false;
    if (latest.purgedAt !== null || latest.rolledBackAt !== null) return false;
    if (
      latest.expiresAt !== null &&
      checkAt.getTime() >= latest.expiresAt.getTime()
    ) {
      return false;
    }
    return true;
  }

  async function rollbackToRevision(
    ctx: AuthenticatedContext,
    articleId: string,
    input: {
      breakingId: string;
      targetRevisionId: string;
      section?: string | null;
    },
  ): Promise<{
    articleId: string;
    breakingId: string;
    restoredRevisionId: string;
    payloadDigest: string;
  }> {
    const now = ctx.now ?? nowFn();
    return deps.db.transaction(async (tx) => {
      const [articleRow] = await tx
        .select({
          id: articles.id,
          ownerUserId: articles.ownerUserId,
          deskScopeKey: articles.deskScopeKey,
        })
        .from(articles)
        .where(eq(articles.id, articleId))
        .for("update")
        .limit(1);
      if (!articleRow) {
        throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
      }
      await assertLiveActor(
        tx,
        identityFromContext(ctx),
        articleRow,
        "article.publish",
        now,
      );

      const [targetRev] = await tx
        .select({ articleType: articleRevisions.articleType })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, input.targetRevisionId))
        .limit(1);

      const [journal] = await tx
        .select({ id: publicationBreaking.id })
        .from(publicationBreaking)
        .where(
          and(
            eq(publicationBreaking.id, input.breakingId),
            eq(publicationBreaking.articleId, articleId),
          ),
        )
        .for("update")
        .limit(1);
      if (!journal) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "The breaking journal entry is not available.",
        );
      }

      const synced = await syncPublicProjectionInTransaction(deps.db, tx, {
        articleId,
        revisionId: input.targetRevisionId,
        articleType: targetRev?.articleType ?? "news",
        now,
        section: input.section ?? null,
        eventType: "article.public.rolled_back",
      });

      await tx
        .update(publicationBreaking)
        .set({
          rolledBackAt: now,
          rolledBackBy: ctx.actor.id,
          rollbackToRevisionId: input.targetRevisionId,
        })
        .where(eq(publicationBreaking.id, journal.id));

      await recordAuthAuditEvent(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: "article.breaking.rollback",
        targetType: "article",
        targetId: articleId,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          breakingId: journal.id,
          restoredRevisionId: input.targetRevisionId,
          payloadDigest: synced.payloadDigest,
        },
      });

      return {
        articleId,
        breakingId: journal.id,
        restoredRevisionId: synced.revisionId,
        payloadDigest: synced.payloadDigest,
      };
    });
  }

  return {
    declareBreaking,
    executePurge,
    /** Idempotent purge retry: same key + article replays, never duplicates. */
    retryPurge: executePurge,
    isBreakingActive,
    rollbackToRevision,
  };
}

function receiptTime(receipt: unknown): Date | null {
  const at = (receipt as PurgeReceipt | null)?.at;
  if (typeof at !== "string") return null;
  const parsed = new Date(at);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
