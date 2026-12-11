import "server-only";

import { and, desc, eq, sql } from "drizzle-orm";
import {
  articleRevisions,
  articles,
  assignments,
  reviews,
  revisionWorkflow,
  type CmsDatabase,
} from "@ibb/db";
import type { ObjectScopeTarget } from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  actorCanReachArticleAsStaff,
  assertWorkflowPermission,
  recordWorkflowAudit,
  revalidateWorkflowGrant,
  type WorkflowExecutor,
} from "./workflow-assignments.js";

/**
 * Normative M04 revision-workflow transition registry (service-enforced).
 *
 * `changes_requested` is intentionally terminal for the reviewed revision: an
 * edit creates a NEW immutable revision whose own workflow row starts at
 * `draft`, so the author resubmits a different exact revision. `approved` is
 * entered only by Lane B approval completion, never by this module.
 */
export const REVIEW_STATES = [
  "draft",
  "in_review",
  "changes_requested",
  "approved",
  "rejected",
] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export const REVIEW_STATE_TRANSITIONS: Readonly<
  Record<ReviewState, readonly ReviewState[]>
> = Object.freeze({
  draft: ["in_review"],
  in_review: ["changes_requested", "approved", "rejected"],
  changes_requested: [],
  approved: [],
  rejected: [],
});

export const REVIEW_DECISIONS = [
  "submitted",
  "commented",
  "changes_requested",
  "rejected",
] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const WORKFLOW_POLICY_VERSION = "m04-workflow/1";

export function isAllowedReviewTransition(
  from: ReviewState,
  to: ReviewState,
): boolean {
  return REVIEW_STATE_TRANSITIONS[from].includes(to);
}

export function assertReviewTransition(
  from: ReviewState,
  to: ReviewState,
): void {
  if (!isAllowedReviewTransition(from, to)) {
    throw new AuthHttpError(
      409,
      "INVALID_REVIEW_TRANSITION",
      `Review state cannot move from ${from} to ${to}.`,
    );
  }
}

export interface ReviewDto {
  id: string;
  articleId: string;
  revisionId: string;
  reviewerUserId: string;
  decision: ReviewDecision;
  body: string;
  createdAt: string;
}

export interface ReviewQueueItemDto {
  articleId: string;
  articleSlug: string;
  articleTitle: string;
  articleDeskScopeKey: string;
  revisionId: string;
  revisionNo: number;
  reviewState: ReviewState;
  workflowVersion: number;
  updatedAt: string;
}

export interface SubmitForReviewInput {
  expectedVersion: number;
  revisionId: string;
  note?: string;
  expectedWorkflowVersion?: number;
}

export interface ReviewDecisionInput {
  expectedVersion: number;
  revisionId: string;
  reason?: string;
  body?: string;
  expectedWorkflowVersion?: number;
}

export interface WorkflowReviewsDeps {
  db: CmsDatabase;
  clock?: () => Date;
}

interface ArticleRow {
  id: string;
  ownerUserId: string;
  deskScopeKey: string;
  workingRevisionId: string | null;
  version: number;
}

function toArticleTarget(row: {
  ownerUserId: string;
  deskScopeKey: string;
}): ObjectScopeTarget {
  return { ownerId: row.ownerUserId, deskKey: row.deskScopeKey };
}

function toReviewDto(row: typeof reviews.$inferSelect): ReviewDto {
  return {
    id: row.id,
    articleId: row.articleId,
    revisionId: row.revisionId,
    reviewerUserId: row.reviewerUserId,
    decision: row.decision as ReviewDecision,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  };
}

async function loadArticleForUpdate(
  tx: WorkflowExecutor,
  articleId: string,
): Promise<ArticleRow> {
  const [article] = await tx
    .select({
      id: articles.id,
      ownerUserId: articles.ownerUserId,
      deskScopeKey: articles.deskScopeKey,
      workingRevisionId: articles.workingRevisionId,
      version: articles.version,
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

export function createWorkflowReviewsService(deps: WorkflowReviewsDeps) {
  const clock = deps.clock ?? (() => new Date());

  async function submitForReview(
    ctx: AuthenticatedContext,
    articleId: string,
    input: SubmitForReviewInput,
  ) {
    const now = clock();
    return deps.db.transaction(async (tx) => {
      const article = await loadArticleForUpdate(tx, articleId);
      const grant = await revalidateWorkflowGrant(tx, ctx, now);
      assertWorkflowPermission(
        ctx,
        grant,
        "article.submit",
        toArticleTarget(article),
        now,
      );
      if (grant.role === "staff") {
        const reachable = await actorCanReachArticleAsStaff(tx, ctx, article);
        if (!reachable) {
          throw new AuthHttpError(
            403,
            "SCOPE_DENIED",
            "Article access is not available.",
          );
        }
      }
      if (article.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Article version mismatch.",
        );
      }
      if (article.workingRevisionId !== input.revisionId) {
        throw new AuthHttpError(
          409,
          "STALE_REVISION",
          "Submission must target the exact current working revision.",
        );
      }

      const [revision] = await tx
        .select({
          id: articleRevisions.id,
          articleId: articleRevisions.articleId,
          sealedAt: articleRevisions.sealedAt,
        })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, input.revisionId))
        .limit(1);
      if (!revision || revision.articleId !== articleId) {
        throw new AuthHttpError(
          404,
          "REVISION_NOT_FOUND",
          "Revision is not available.",
        );
      }
      if (!revision.sealedAt) {
        throw new AuthHttpError(
          409,
          "REVISION_NOT_SEALED",
          "Only a sealed revision can be submitted.",
        );
      }

      const [workflow] = await tx
        .select()
        .from(revisionWorkflow)
        .where(eq(revisionWorkflow.revisionId, revision.id))
        .for("update")
        .limit(1);
      if (!workflow) {
        throw new AuthHttpError(
          503,
          "WORKFLOW_UNAVAILABLE",
          "Revision workflow is unavailable.",
        );
      }
      if (
        input.expectedWorkflowVersion !== undefined &&
        workflow.version !== input.expectedWorkflowVersion
      ) {
        throw new AuthHttpError(
          409,
          "WORKFLOW_VERSION_CONFLICT",
          "Workflow version mismatch.",
        );
      }
      const fromState = workflow.reviewState as ReviewState;
      assertReviewTransition(fromState, "in_review");

      const nextVersion = workflow.version + 1;
      const [updated] = await tx
        .update(revisionWorkflow)
        .set({
          reviewState: "in_review",
          version: nextVersion,
          policyVersion: WORKFLOW_POLICY_VERSION,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(revisionWorkflow.revisionId, revision.id),
            eq(revisionWorkflow.version, workflow.version),
          ),
        )
        .returning({ version: revisionWorkflow.version });
      if (!updated) {
        throw new AuthHttpError(
          409,
          "WORKFLOW_VERSION_CONFLICT",
          "Workflow version mismatch.",
        );
      }

      const [review] = await tx
        .insert(reviews)
        .values({
          articleId,
          revisionId: revision.id,
          reviewerUserId: ctx.actor.id,
          decision: "submitted",
          body: input.note ?? "",
        })
        .returning();

      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "article.review.submit",
        targetType: "article",
        targetId: articleId,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          grantId: grant.id,
          revisionId: revision.id,
          policyVersion: WORKFLOW_POLICY_VERSION,
          reason: input.note ?? "",
          fromState,
          toState: "in_review",
          workflowVersion: nextVersion,
        },
      });

      return {
        articleId,
        revisionId: revision.id,
        reviewId: review?.id ?? null,
        reviewState: "in_review" as const,
        workflowVersion: nextVersion,
        articleVersion: article.version,
      };
    });
  }

  async function decide(
    ctx: AuthenticatedContext,
    articleId: string,
    input: ReviewDecisionInput,
    decision: Exclude<ReviewDecision, "submitted">,
  ) {
    const now = clock();
    return deps.db.transaction(async (tx) => {
      const article = await loadArticleForUpdate(tx, articleId);
      const grant = await revalidateWorkflowGrant(tx, ctx, now);
      assertWorkflowPermission(
        ctx,
        grant,
        "article.review",
        toArticleTarget(article),
        now,
      );
      if (article.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Article version mismatch.",
        );
      }

      const [revision] = await tx
        .select({
          id: articleRevisions.id,
          articleId: articleRevisions.articleId,
        })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, input.revisionId))
        .limit(1);
      if (!revision || revision.articleId !== articleId) {
        throw new AuthHttpError(
          404,
          "REVISION_NOT_FOUND",
          "Revision is not available.",
        );
      }

      const [workflow] = await tx
        .select()
        .from(revisionWorkflow)
        .where(eq(revisionWorkflow.revisionId, revision.id))
        .for("update")
        .limit(1);
      if (!workflow) {
        throw new AuthHttpError(
          503,
          "WORKFLOW_UNAVAILABLE",
          "Revision workflow is unavailable.",
        );
      }
      if (
        input.expectedWorkflowVersion !== undefined &&
        workflow.version !== input.expectedWorkflowVersion
      ) {
        throw new AuthHttpError(
          409,
          "WORKFLOW_VERSION_CONFLICT",
          "Workflow version mismatch.",
        );
      }

      const fromState = workflow.reviewState as ReviewState;
      if (fromState !== "in_review") {
        throw new AuthHttpError(
          409,
          "INVALID_REVIEW_TRANSITION",
          "Review decisions require an in-review revision.",
        );
      }
      const toState: ReviewState =
        decision === "commented" ? "in_review" : decision;
      if (toState !== fromState) {
        assertReviewTransition(fromState, toState);
      }

      const reason = input.reason?.trim() ?? "";
      const body = decision === "commented" ? (input.body ?? "") : reason;
      if (decision !== "commented" && reason.length === 0) {
        throw new AuthHttpError(
          422,
          "REASON_REQUIRED",
          "A reason is required for this review decision.",
        );
      }

      const nextVersion = workflow.version + 1;
      const [updated] = await tx
        .update(revisionWorkflow)
        .set({
          reviewState: toState,
          version: nextVersion,
          policyVersion: WORKFLOW_POLICY_VERSION,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(revisionWorkflow.revisionId, revision.id),
            eq(revisionWorkflow.version, workflow.version),
          ),
        )
        .returning({ version: revisionWorkflow.version });
      if (!updated) {
        throw new AuthHttpError(
          409,
          "WORKFLOW_VERSION_CONFLICT",
          "Workflow version mismatch.",
        );
      }

      const [review] = await tx
        .insert(reviews)
        .values({
          articleId,
          revisionId: revision.id,
          reviewerUserId: ctx.actor.id,
          decision,
          body,
        })
        .returning();

      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: `article.review.${decision}`,
        targetType: "article",
        targetId: articleId,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          grantId: grant.id,
          revisionId: revision.id,
          policyVersion: WORKFLOW_POLICY_VERSION,
          reason,
          decision,
          fromState,
          toState,
          workflowVersion: nextVersion,
        },
      });

      return {
        articleId,
        revisionId: revision.id,
        reviewId: review?.id ?? null,
        reviewState: toState,
        workflowVersion: nextVersion,
        articleVersion: article.version,
      };
    });
  }

  function submitFeedback(
    ctx: AuthenticatedContext,
    articleId: string,
    input: ReviewDecisionInput,
  ) {
    return decide(ctx, articleId, input, "commented");
  }

  function requestChanges(
    ctx: AuthenticatedContext,
    articleId: string,
    input: ReviewDecisionInput,
  ) {
    return decide(ctx, articleId, input, "changes_requested");
  }

  function rejectReview(
    ctx: AuthenticatedContext,
    articleId: string,
    input: ReviewDecisionInput,
  ) {
    return decide(ctx, articleId, input, "rejected");
  }

  async function listReviews(
    ctx: AuthenticatedContext,
    articleId: string,
    options: { limit?: number } = {},
  ): Promise<ReviewDto[]> {
    const now = clock();
    const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
    const [article] = await deps.db
      .select({
        id: articles.id,
        ownerUserId: articles.ownerUserId,
        deskScopeKey: articles.deskScopeKey,
        workingRevisionId: articles.workingRevisionId,
      })
      .from(articles)
      .where(eq(articles.id, articleId))
      .limit(1);
    if (!article) {
      throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
    }
    if (grant.role === "staff") {
      const reachable = await actorCanReachArticleAsStaff(
        deps.db,
        ctx,
        article,
      );
      if (!reachable) {
        throw new AuthHttpError(
          403,
          "SCOPE_DENIED",
          "Review access is not available.",
        );
      }
    } else {
      assertWorkflowPermission(
        ctx,
        grant,
        "article.read",
        toArticleTarget(article),
        now,
      );
    }

    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const rows = await deps.db
      .select()
      .from(reviews)
      .where(eq(reviews.articleId, articleId))
      .orderBy(desc(reviews.createdAt))
      .limit(limit);
    return rows.map(toReviewDto);
  }

  async function listReviewQueue(
    ctx: AuthenticatedContext,
    options: { limit?: number } = {},
  ): Promise<ReviewQueueItemDto[]> {
    const now = clock();
    const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
    assertWorkflowPermission(ctx, grant, "article.review", undefined, now);

    const conditions = [eq(revisionWorkflow.reviewState, "in_review")];
    if (grant.scopeType === "desk") {
      conditions.push(eq(articles.deskScopeKey, grant.scopeKey));
    } else if (grant.scopeType === "own") {
      conditions.push(eq(articles.ownerUserId, ctx.actor.id));
    }

    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const baseQuery = deps.db
      .select({
        articleId: articles.id,
        articleSlug: articles.slug,
        articleTitle: articleRevisions.title,
        articleDeskScopeKey: articles.deskScopeKey,
        revisionId: revisionWorkflow.revisionId,
        revisionNo: articleRevisions.revisionNo,
        reviewState: revisionWorkflow.reviewState,
        workflowVersion: revisionWorkflow.version,
        updatedAt: revisionWorkflow.updatedAt,
      })
      .from(revisionWorkflow)
      .innerJoin(
        articles,
        eq(articles.workingRevisionId, revisionWorkflow.revisionId),
      )
      .innerJoin(
        articleRevisions,
        eq(articleRevisions.id, revisionWorkflow.revisionId),
      );
    // An `assigned` scope reaches the queue through a live, open assignment,
    // never through article ownership.
    const scopedQuery =
      grant.scopeType === "assigned"
        ? baseQuery.innerJoin(
            assignments,
            and(
              eq(assignments.articleId, articles.id),
              eq(assignments.assigneeUserId, ctx.actor.id),
              eq(assignments.state, "open"),
            ),
          )
        : baseQuery;

    const rows = await scopedQuery
      .where(and(...conditions))
      .orderBy(desc(revisionWorkflow.updatedAt))
      .limit(limit);

    return rows.map((row) => ({
      articleId: row.articleId,
      articleSlug: row.articleSlug,
      articleTitle: row.articleTitle,
      articleDeskScopeKey: row.articleDeskScopeKey,
      revisionId: row.revisionId,
      revisionNo: row.revisionNo,
      reviewState: row.reviewState as ReviewState,
      workflowVersion: row.workflowVersion,
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  return {
    submitForReview,
    submitFeedback,
    requestChanges,
    rejectReview,
    listReviews,
    listReviewQueue,
  };
}

export type WorkflowReviewsService = ReturnType<
  typeof createWorkflowReviewsService
>;
