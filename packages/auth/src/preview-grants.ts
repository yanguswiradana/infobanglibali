import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lt } from "drizzle-orm";
import {
  articleRevisions,
  articles,
  editorialProfiles,
  previewGrants,
  revisionAuthors,
  revisionContributors,
  type CmsDatabase,
} from "@ibb/db";
import {
  authorizeAction,
  type AuthzDecision,
  type GrantRecord,
} from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  listLiveAssigneeUserIdsForArticle,
  recordWorkflowAudit,
  revalidateWorkflowGrant,
} from "./workflow-assignments.js";

/**
 * M07 PUB-04 — protected draft preview grants (018).
 *
 * A grant is a single-exchange bearer token bound to one revision. Only the
 * sha256 hash is persisted; the clear token is returned exactly once at issue
 * time and is never logged. Every rejection path (unknown, expired, revoked/
 * consumed) collapses into one stable code so the endpoint cannot be used to
 * probe for token existence.
 */

export const PREVIEW_GRANT_TTL_MINUTES = 15;
export const PREVIEW_GRANT_TOKEN_BYTES = 32;
export const PREVIEW_GRANT_PURGE_GRACE_MS = 24 * 60 * 60 * 1000;

const MIN_PREVIEW_GRANT_TTL_MINUTES = 1;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export interface PreviewGrantServiceDeps {
  db: CmsDatabase;
  clock?: () => Date;
}

export interface IssuedPreviewGrant {
  id: string;
  token: string;
  expiresAt: Date;
}

export interface RedeemedPreviewGrant {
  revisionId: string;
}

export interface IssueGrantOptions {
  /** Route-level article binding: reject a revision owned by another article. */
  articleId?: string;
}

export function hashPreviewGrantToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function assertPreviewTtl(ttlMinutes: number | undefined): number {
  const ttl = ttlMinutes ?? PREVIEW_GRANT_TTL_MINUTES;
  if (
    !Number.isInteger(ttl) ||
    ttl < MIN_PREVIEW_GRANT_TTL_MINUTES ||
    ttl > PREVIEW_GRANT_TTL_MINUTES
  ) {
    throw new AuthHttpError(
      422,
      "INVALID_PREVIEW_TTL",
      `Preview grant TTL must be between ${MIN_PREVIEW_GRANT_TTL_MINUTES} and ${PREVIEW_GRANT_TTL_MINUTES} minutes.`,
    );
  }
  return ttl;
}

function toHttpError(decision: Extract<AuthzDecision, { allowed: false }>) {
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

function previewUnavailable(): AuthHttpError {
  // Unknown, expired, revoked and already-redeemed tokens are indistinguishable.
  return new AuthHttpError(
    410,
    "PREVIEW_REVOKED",
    "Preview link is not available.",
  );
}

export function createPreviewGrantService(deps: PreviewGrantServiceDeps) {
  const clock = deps.clock ?? (() => new Date());

  async function readGrant(
    ctx: AuthenticatedContext,
  ): Promise<{ now: Date; grant: GrantRecord }> {
    const now = clock();
    const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
    return { now, grant };
  }

  async function loadRevisionArticle(revisionId: string) {
    const [row] = await deps.db
      .select({
        revisionId: articleRevisions.id,
        articleId: articles.id,
        ownerUserId: articles.ownerUserId,
        deskScopeKey: articles.deskScopeKey,
        workingRevisionId: articles.workingRevisionId,
      })
      .from(articleRevisions)
      .innerJoin(articles, eq(articles.id, articleRevisions.articleId))
      .where(eq(articleRevisions.id, revisionId))
      .limit(1);
    return row;
  }

  /**
   * Staff reach = own-or-assigned under the active grant (same rule as
   * article revisions/preview): assignment, ownership, working-revision
   * creator, contributor, or attributed author. Desk membership alone is not
   * enough.
   */
  async function staffCanReachArticle(
    ctx: AuthenticatedContext,
    row: {
      articleId: string;
      ownerUserId: string;
      workingRevisionId: string | null;
    },
  ): Promise<boolean> {
    const assignees = await listLiveAssigneeUserIdsForArticle(
      deps.db,
      row.articleId,
    );
    if (assignees.includes(ctx.actor.id)) return true;
    if (row.ownerUserId === ctx.actor.id) return true;
    if (!row.workingRevisionId) return false;
    const [working] = await deps.db
      .select({ creatorUserId: articleRevisions.creatorUserId })
      .from(articleRevisions)
      .where(eq(articleRevisions.id, row.workingRevisionId))
      .limit(1);
    if (!working) return false;
    if (working.creatorUserId === ctx.actor.id) return true;
    const [contributor] = await deps.db
      .select({ userId: revisionContributors.userId })
      .from(revisionContributors)
      .where(
        and(
          eq(revisionContributors.revisionId, row.workingRevisionId),
          eq(revisionContributors.userId, ctx.actor.id),
        ),
      )
      .limit(1);
    if (contributor) return true;
    const [author] = await deps.db
      .select({ profileId: revisionAuthors.profileId })
      .from(revisionAuthors)
      .innerJoin(
        editorialProfiles,
        eq(revisionAuthors.profileId, editorialProfiles.id),
      )
      .where(
        and(
          eq(revisionAuthors.revisionId, row.workingRevisionId),
          eq(editorialProfiles.userId, ctx.actor.id),
        ),
      )
      .limit(1);
    return Boolean(author);
  }

  async function assertReadableRevision(
    ctx: AuthenticatedContext,
    revisionId: string,
    expectedArticleId: string | undefined,
    now: Date,
    grant: GrantRecord,
  ): Promise<{ articleId: string }> {
    const row = await loadRevisionArticle(revisionId);
    if (
      !row ||
      (expectedArticleId !== undefined && row.articleId !== expectedArticleId)
    ) {
      throw new AuthHttpError(404, "NOT_FOUND", "Revision is not available.");
    }
    const decision = authorizeAction({
      actor: ctx.actor,
      session: ctx.session,
      activeGrant: grant,
      permission: "article.read",
      ...(grant.role === "staff"
        ? {}
        : {
            target: {
              ownerId: row.ownerUserId,
              deskKey: row.deskScopeKey,
            },
          }),
      now,
    });
    if (!decision.allowed) throw toHttpError(decision);
    // Owners hold org-wide article.read but never reach draft preview paths.
    if (grant.role !== "staff" && grant.role !== "admin") {
      throw new AuthHttpError(
        403,
        "SCOPE_DENIED",
        "Draft preview requires a Staff or Admin grant.",
      );
    }
    if (grant.role === "staff" && !(await staffCanReachArticle(ctx, row))) {
      throw new AuthHttpError(
        403,
        "SCOPE_DENIED",
        "Active grant scope does not cover this article.",
      );
    }
    return { articleId: row.articleId };
  }

  async function issueGrant(
    ctx: AuthenticatedContext,
    revisionId: string,
    ttlMinutes?: number,
    options: IssueGrantOptions = {},
  ): Promise<IssuedPreviewGrant> {
    const ttl = assertPreviewTtl(ttlMinutes);
    const { now, grant } = await readGrant(ctx);
    const { articleId } = await assertReadableRevision(
      ctx,
      revisionId,
      options.articleId,
      now,
      grant,
    );
    const token = randomBytes(PREVIEW_GRANT_TOKEN_BYTES).toString("hex");
    const tokenHash = hashPreviewGrantToken(token);
    const expiresAt = new Date(now.getTime() + ttl * 60 * 1000);

    const [row] = await deps.db
      .insert(previewGrants)
      .values({
        tokenHash,
        revisionId,
        expiresAt,
        createdByUserId: ctx.actor.id,
      })
      .returning({ id: previewGrants.id });
    if (!row) {
      throw new AuthHttpError(
        503,
        "PREVIEW_GRANT_UNAVAILABLE",
        "Preview grant could not be issued.",
      );
    }

    await recordWorkflowAudit(deps.db, {
      actorUserId: ctx.actor.id,
      actorActiveGrantId: grant.id,
      actorActiveRole: grant.role,
      action: "article.preview_grant.issue",
      targetType: "article_revision",
      targetId: revisionId,
      outcome: "allowed",
      traceId: ctx.requestId,
      // Never the token or its hash: only non-secret binding metadata.
      redactedDiff: {
        articleId,
        expiresAt: expiresAt.toISOString(),
        ttlMinutes: ttl,
        grantId: grant.id,
      },
    });

    return { id: row.id, token, expiresAt };
  }

  /**
   * Single-use exchange. The UPDATE is the atomic consume: a token can only
   * transition from live to revoked once, and expiry/revocation/absence all
   * fall through to the same 410 PREVIEW_REVOKED.
   */
  async function redeemGrant(token: string): Promise<RedeemedPreviewGrant> {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      throw previewUnavailable();
    }
    const now = clock();
    const [row] = await deps.db
      .update(previewGrants)
      .set({ revokedAt: now })
      .where(
        and(
          eq(previewGrants.tokenHash, hashPreviewGrantToken(token)),
          isNull(previewGrants.revokedAt),
          gt(previewGrants.expiresAt, now),
        ),
      )
      .returning({ revisionId: previewGrants.revisionId });
    if (!row) throw previewUnavailable();
    return { revisionId: row.revisionId };
  }

  /**
   * Orchestrator hook for withdraw/supersede. Deliberately unguarded: callers
   * inside the publish/withdraw transaction must be able to revoke without an
   * editorial actor context.
   */
  async function revokeGrantsForRevision(
    revisionId: string,
  ): Promise<{ revokedCount: number }> {
    const now = clock();
    const rows = await deps.db
      .update(previewGrants)
      .set({ revokedAt: now })
      .where(
        and(
          eq(previewGrants.revisionId, revisionId),
          isNull(previewGrants.revokedAt),
        ),
      )
      .returning({ id: previewGrants.id });
    return { revokedCount: rows.length };
  }

  async function revokeGrantsForArticle(
    ctx: AuthenticatedContext,
    articleId: string,
    revisionId: string,
  ): Promise<{ revokedCount: number }> {
    const { now, grant } = await readGrant(ctx);
    await assertReadableRevision(ctx, revisionId, articleId, now, grant);
    const result = await revokeGrantsForRevision(revisionId);
    await recordWorkflowAudit(deps.db, {
      actorUserId: ctx.actor.id,
      actorActiveGrantId: grant.id,
      actorActiveRole: grant.role,
      action: "article.preview_grant.revoke",
      targetType: "article_revision",
      targetId: revisionId,
      outcome: "allowed",
      traceId: ctx.requestId,
      redactedDiff: {
        articleId,
        revokedCount: result.revokedCount,
        grantId: grant.id,
      },
    });
    return result;
  }

  /**
   * Maintenance purge: expired grants are removed only once they are well past
   * expiry, keeping a 24h forensic window. Runs under the maintenance role.
   */
  async function purgeExpired(): Promise<number> {
    const cutoff = new Date(clock().getTime() - PREVIEW_GRANT_PURGE_GRACE_MS);
    const rows = await deps.db
      .delete(previewGrants)
      .where(lt(previewGrants.expiresAt, cutoff))
      .returning({ id: previewGrants.id });
    return rows.length;
  }

  return {
    issueGrant,
    redeemGrant,
    revokeGrantsForRevision,
    revokeGrantsForArticle,
    purgeExpired,
  };
}

export type PreviewGrantService = ReturnType<typeof createPreviewGrantService>;
