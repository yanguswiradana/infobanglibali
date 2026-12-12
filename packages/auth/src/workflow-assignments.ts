import "server-only";

import { and, asc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import {
  articleRevisions,
  articles,
  assignments,
  editorialProfiles,
  recordAuthAuditEvent,
  revisionAuthors,
  revisionContributors,
  roleGrants,
  users,
  type CmsDatabase,
} from "@ibb/db";
import {
  authorizeAction,
  roleHasPermission,
  validateSessionState,
  type AuthzDecision,
  type GrantRecord,
  type ObjectScopeTarget,
  type Permission,
} from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";

export const ASSIGNMENT_PRIORITIES = [
  "low",
  "normal",
  "high",
  "urgent",
] as const;
export type AssignmentPriority = (typeof ASSIGNMENT_PRIORITIES)[number];

export const ASSIGNMENT_STATES = ["open", "done", "revoked"] as const;
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];

export interface AssignmentDto {
  id: string;
  articleId: string;
  assigneeUserId: string;
  assignerUserId: string;
  deadline: string | null;
  priority: AssignmentPriority;
  state: AssignmentState;
  brief: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AssignmentBoardItemDto extends AssignmentDto {
  articleSlug: string;
  articleTitle: string;
  articleDeskScopeKey: string;
}

export interface AssignArticleInput {
  expectedVersion: number;
  assigneeUserId: string;
  deadline?: string | null;
  priority?: AssignmentPriority;
  brief?: string;
}

export interface WorkflowAssignmentsDeps {
  db: CmsDatabase;
  clock?: () => Date;
}

type WorkflowTx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];
export type WorkflowExecutor = CmsDatabase | WorkflowTx;

interface ArticleAccessRow {
  id: string;
  ownerUserId: string;
  deskScopeKey: string;
  workingRevisionId: string | null;
  version: number;
}

function toGrantRecord(row: typeof roleGrants.$inferSelect): GrantRecord {
  return {
    id: row.id,
    userId: row.userId,
    role: row.role as GrantRecord["role"],
    scopeType: row.scopeType as GrantRecord["scopeType"],
    scopeKey: row.scopeKey,
    revokedAt: row.revokedAt,
  };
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

/**
 * Re-reads the bound grant inside the operation. A session that was minted
 * before a grant was revoked must not keep working through a stale snapshot.
 */
export async function revalidateWorkflowGrant(
  executor: WorkflowExecutor,
  ctx: AuthenticatedContext,
  now: Date = ctx.now,
): Promise<GrantRecord> {
  const [row] = await executor
    .select()
    .from(roleGrants)
    .where(eq(roleGrants.id, ctx.activeGrant.id))
    .limit(1);
  if (!row) {
    throw new AuthHttpError(
      403,
      "GRANT_MISSING",
      "Active role grant is no longer available.",
    );
  }
  const grant = toGrantRecord(row);
  const decision = validateSessionState(ctx.actor, ctx.session, grant, now);
  if (!decision.allowed) throw toHttpError(decision);
  return grant;
}

export function assertWorkflowPermission(
  ctx: AuthenticatedContext,
  grant: GrantRecord,
  permission: Permission,
  target: ObjectScopeTarget | undefined,
  now: Date = ctx.now,
): void {
  const decision = authorizeAction({
    actor: ctx.actor,
    session: ctx.session,
    activeGrant: grant,
    permission,
    ...(target ? { target } : {}),
    now,
  });
  if (!decision.allowed) throw toHttpError(decision);
}

export async function recordWorkflowAudit(
  executor: Pick<CmsDatabase, "execute">,
  event: Parameters<typeof recordAuthAuditEvent>[1],
): Promise<void> {
  try {
    await recordAuthAuditEvent(executor, event);
  } catch {
    throw new AuthHttpError(
      503,
      "AUDIT_UNAVAILABLE",
      "Security audit logging is unavailable.",
    );
  }
}

function toArticleTarget(row: {
  ownerUserId: string;
  deskScopeKey: string;
}): ObjectScopeTarget {
  return { ownerId: row.ownerUserId, deskKey: row.deskScopeKey };
}

/**
 * Real assignment-backed own-or-assigned check. Desk membership alone is never
 * sufficient for staff. Exported so the review module shares the same rule.
 */
export async function actorCanReachArticleAsStaff(
  executor: WorkflowExecutor,
  ctx: AuthenticatedContext,
  article: {
    id: string;
    ownerUserId: string;
    workingRevisionId: string | null;
  },
): Promise<boolean> {
  if (article.ownerUserId === ctx.actor.id) return true;
  if (!article.workingRevisionId) return false;

  const [working] = await executor
    .select({ creatorUserId: articleRevisions.creatorUserId })
    .from(articleRevisions)
    .where(eq(articleRevisions.id, article.workingRevisionId))
    .limit(1);
  if (working?.creatorUserId === ctx.actor.id) return true;

  const [contributor] = await executor
    .select({ userId: revisionContributors.userId })
    .from(revisionContributors)
    .where(
      and(
        eq(revisionContributors.revisionId, article.workingRevisionId),
        eq(revisionContributors.userId, ctx.actor.id),
      ),
    )
    .limit(1);
  if (contributor) return true;

  const [author] = await executor
    .select({ profileId: revisionAuthors.profileId })
    .from(revisionAuthors)
    .innerJoin(
      editorialProfiles,
      eq(revisionAuthors.profileId, editorialProfiles.id),
    )
    .where(
      and(
        eq(revisionAuthors.revisionId, article.workingRevisionId),
        eq(editorialProfiles.userId, ctx.actor.id),
      ),
    )
    .limit(1);
  if (author) return true;

  const assigneeIds = await listLiveAssigneeUserIdsForArticle(
    executor,
    article.id,
  );
  return assigneeIds.includes(ctx.actor.id);
}

/**
 * Wave 0 `listAssignmentsForArticle` seam implementation. Returns the user ids
 * with a live, grant-backed open assignment for the article. The caller (the
 * auth service) then checks the requesting actor against this set, so the
 * query is intentionally article-scoped while still enforcing live grants.
 */
export async function listLiveAssigneeUserIdsForArticle(
  executor: WorkflowExecutor,
  articleId: string,
): Promise<readonly string[]> {
  const rows = await executor
    .selectDistinct({ userId: assignments.assigneeUserId })
    .from(assignments)
    .innerJoin(users, eq(users.id, assignments.assigneeUserId))
    .innerJoin(
      roleGrants,
      and(
        eq(roleGrants.userId, assignments.assigneeUserId),
        isNull(roleGrants.revokedAt),
      ),
    )
    .where(
      and(
        eq(assignments.articleId, articleId),
        eq(assignments.state, "open"),
        eq(users.status, "active"),
      ),
    );
  return rows.map((row) => row.userId);
}

function toAssignmentDto(row: typeof assignments.$inferSelect): AssignmentDto {
  return {
    id: row.id,
    articleId: row.articleId,
    assigneeUserId: row.assigneeUserId,
    assignerUserId: row.assignerUserId,
    deadline: row.deadline ? row.deadline.toISOString() : null,
    priority: row.priority as AssignmentPriority,
    state: row.state as AssignmentState,
    brief: row.brief,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function normalizePriority(value: AssignmentPriority | undefined) {
  return value ?? "normal";
}

export function createWorkflowAssignmentsService(
  deps: WorkflowAssignmentsDeps,
) {
  const clock = deps.clock ?? (() => new Date());

  async function assign(
    ctx: AuthenticatedContext,
    articleId: string,
    input: AssignArticleInput,
  ): Promise<AssignmentDto> {
    const now = clock();
    return deps.db.transaction(async (tx) => {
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

      const grant = await revalidateWorkflowGrant(tx, ctx, now);
      assertWorkflowPermission(
        ctx,
        grant,
        "article.assign",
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

      const userIds = Array.from(
        new Set([ctx.actor.id, input.assigneeUserId]),
      ).sort();
      const userRows = await tx
        .select()
        .from(users)
        .where(inArray(users.id, userIds))
        .orderBy(asc(users.id))
        .for("update");
      const assignee = userRows.find((row) => row.id === input.assigneeUserId);
      if (!assignee) {
        throw new AuthHttpError(
          404,
          "ASSIGNEE_NOT_FOUND",
          "Assignee is not available.",
        );
      }
      if (assignee.status !== "active") {
        throw new AuthHttpError(
          409,
          "ASSIGNEE_INACTIVE",
          "Assignee account is not active.",
        );
      }

      const assigneeGrants = await tx
        .select({ role: roleGrants.role })
        .from(roleGrants)
        .where(
          and(
            eq(roleGrants.userId, input.assigneeUserId),
            isNull(roleGrants.revokedAt),
          ),
        );
      const canEdit = assigneeGrants.some((row) =>
        roleHasPermission(row.role as GrantRecord["role"], "article.edit"),
      );
      if (!canEdit) {
        throw new AuthHttpError(
          409,
          "ASSIGNEE_NOT_ELIGIBLE",
          "Assignee has no live editorial grant.",
        );
      }

      const [existing] = await tx
        .select()
        .from(assignments)
        .where(
          and(
            eq(assignments.articleId, articleId),
            eq(assignments.assigneeUserId, input.assigneeUserId),
            eq(assignments.state, "open"),
          ),
        )
        .for("update")
        .limit(1);

      const priority = normalizePriority(input.priority);
      const deadline = input.deadline ? new Date(input.deadline) : null;
      const brief = input.brief ?? "";

      let saved: typeof assignments.$inferSelect | undefined;
      if (existing) {
        [saved] = await tx
          .update(assignments)
          .set({
            assignerUserId: ctx.actor.id,
            deadline,
            priority,
            brief,
            version: existing.version + 1,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(assignments.id, existing.id),
              eq(assignments.version, existing.version),
            ),
          )
          .returning();
      } else {
        [saved] = await tx
          .insert(assignments)
          .values({
            articleId,
            assigneeUserId: input.assigneeUserId,
            assignerUserId: ctx.actor.id,
            deadline,
            priority,
            state: "open",
            brief,
          })
          .returning();
      }
      if (!saved) {
        throw new AuthHttpError(
          503,
          "ASSIGNMENT_UNAVAILABLE",
          "Assignment could not be saved.",
        );
      }

      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: existing
          ? "article.assignment.update"
          : "article.assignment.create",
        targetType: "article_assignment",
        targetId: saved.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          articleId,
          revisionId: article.workingRevisionId,
          assigneeUserId: input.assigneeUserId,
          policyVersion: "m04-workflow/1",
          grantId: grant.id,
          assignmentVersion: saved.version,
        },
      });

      return toAssignmentDto(saved);
    });
  }

  async function getAssignment(
    ctx: AuthenticatedContext,
    assignmentId: string,
  ): Promise<AssignmentDto> {
    const now = clock();
    return deps.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(assignments)
        .where(eq(assignments.id, assignmentId))
        .limit(1);
      if (!row) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "Assignment is not available.",
        );
      }
      const [article] = await tx
        .select()
        .from(articles)
        .where(eq(articles.id, row.articleId))
        .limit(1);
      if (!article) {
        throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
      }
      const grant = await revalidateWorkflowGrant(tx, ctx, now);
      if (grant.role === "staff") {
        const reachable = await actorCanReachArticleAsStaff(tx, ctx, article);
        if (!reachable) {
          throw new AuthHttpError(
            403,
            "SCOPE_DENIED",
            "Assignment access is not available.",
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
      return toAssignmentDto(row);
    });
  }

  async function listAssignmentsForArticle(
    ctx: AuthenticatedContext,
    articleId: string,
  ): Promise<AssignmentDto[]> {
    const now = clock();
    return deps.db.transaction(async (tx) => {
      const [article] = await tx
        .select()
        .from(articles)
        .where(eq(articles.id, articleId))
        .limit(1);
      if (!article) {
        throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
      }
      const grant = await revalidateWorkflowGrant(tx, ctx, now);
      let onlyAssigneeId: string | null = null;
      if (grant.role === "staff") {
        const reachable = await actorCanReachArticleAsStaff(tx, ctx, article);
        if (!reachable) {
          throw new AuthHttpError(
            403,
            "SCOPE_DENIED",
            "Assignment access is not available.",
          );
        }
        if (article.ownerUserId !== ctx.actor.id) {
          onlyAssigneeId = ctx.actor.id;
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

      const conditions = [eq(assignments.articleId, articleId)];
      if (onlyAssigneeId) {
        conditions.push(eq(assignments.assigneeUserId, onlyAssigneeId));
      }
      const rows = await tx
        .select()
        .from(assignments)
        .where(and(...conditions))
        .orderBy(asc(assignments.createdAt));
      return rows.map(toAssignmentDto);
    });
  }

  async function listAssignmentBoard(
    ctx: AuthenticatedContext,
    options: {
      state?: AssignmentState | "all";
      from?: string;
      to?: string;
      limit?: number;
    } = {},
  ): Promise<AssignmentBoardItemDto[]> {
    const now = clock();
    const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
    assertWorkflowPermission(ctx, grant, "article.read", undefined, now);

    const conditions = [];
    if (grant.role === "staff" || grant.scopeType === "assigned") {
      conditions.push(eq(assignments.assigneeUserId, ctx.actor.id));
    } else if (grant.scopeType === "desk") {
      conditions.push(eq(articles.deskScopeKey, grant.scopeKey));
    } else if (grant.scopeType === "own") {
      conditions.push(eq(articles.ownerUserId, ctx.actor.id));
    }

    const state = options.state ?? "open";
    if (state !== "all") conditions.push(eq(assignments.state, state));
    if (options.from)
      conditions.push(gte(assignments.deadline, new Date(options.from)));
    if (options.to)
      conditions.push(lte(assignments.deadline, new Date(options.to)));

    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const rows = await deps.db
      .select({
        assignment: assignments,
        articleSlug: articles.slug,
        articleTitle: articleRevisions.title,
        articleDeskScopeKey: articles.deskScopeKey,
      })
      .from(assignments)
      .innerJoin(articles, eq(articles.id, assignments.articleId))
      .innerJoin(
        articleRevisions,
        eq(articleRevisions.id, articles.workingRevisionId),
      )
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(sql`${assignments.deadline} ASC NULLS LAST`)
      .limit(limit);

    return rows.map((row) => ({
      ...toAssignmentDto(row.assignment),
      articleSlug: row.articleSlug,
      articleTitle: row.articleTitle,
      articleDeskScopeKey: row.articleDeskScopeKey,
    }));
  }

  async function revokeAssignment(
    ctx: AuthenticatedContext,
    assignmentId: string,
    input: { expectedVersion: number; reason: string },
  ): Promise<AssignmentDto> {
    const now = clock();
    return deps.db.transaction(async (tx) => {
      const [existingLocator] = await tx
        .select({ articleId: assignments.articleId })
        .from(assignments)
        .where(eq(assignments.id, assignmentId))
        .limit(1);
      if (!existingLocator) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "Assignment is not available.",
        );
      }

      const [article] = await tx
        .select()
        .from(articles)
        .where(eq(articles.id, existingLocator.articleId))
        .for("update")
        .limit(1);
      if (!article) {
        throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
      }
      const [row] = await tx
        .select()
        .from(assignments)
        .where(eq(assignments.id, assignmentId))
        .for("update")
        .limit(1);
      if (!row) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "Assignment is not available.",
        );
      }

      const grant = await revalidateWorkflowGrant(tx, ctx, now);
      assertWorkflowPermission(
        ctx,
        grant,
        "article.assign",
        toArticleTarget(article),
        now,
      );

      if (row.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Assignment version mismatch.",
        );
      }
      if (row.state === "revoked") return toAssignmentDto(row);

      const [saved] = await tx
        .update(assignments)
        .set({
          state: "revoked",
          version: row.version + 1,
          updatedAt: sql`now()`,
        })
        .where(
          and(eq(assignments.id, row.id), eq(assignments.version, row.version)),
        )
        .returning();
      if (!saved) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Assignment version mismatch.",
        );
      }

      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "article.assignment.revoke",
        targetType: "article_assignment",
        targetId: saved.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          articleId: saved.articleId,
          revisionId: article.workingRevisionId,
          assigneeUserId: saved.assigneeUserId,
          policyVersion: "m04-workflow/1",
          grantId: grant.id,
          reason: input.reason,
          assignmentVersion: saved.version,
        },
      });

      return toAssignmentDto(saved);
    });
  }

  async function completeAssignment(
    ctx: AuthenticatedContext,
    assignmentId: string,
    input: { expectedVersion: number; reason?: string },
  ): Promise<AssignmentDto> {
    const now = clock();
    return deps.db.transaction(async (tx) => {
      const [locator] = await tx
        .select({ articleId: assignments.articleId })
        .from(assignments)
        .where(eq(assignments.id, assignmentId))
        .limit(1);
      if (!locator) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "Assignment is not available.",
        );
      }
      const [article] = await tx
        .select()
        .from(articles)
        .where(eq(articles.id, locator.articleId))
        .for("update")
        .limit(1);
      if (!article) {
        throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
      }
      const [row] = await tx
        .select()
        .from(assignments)
        .where(eq(assignments.id, assignmentId))
        .for("update")
        .limit(1);
      if (!row) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "Assignment is not available.",
        );
      }

      const grant = await revalidateWorkflowGrant(tx, ctx, now);
      const isAssignee = row.assigneeUserId === ctx.actor.id;
      if (grant.role === "staff") {
        if (!isAssignee) {
          throw new AuthHttpError(
            403,
            "SCOPE_DENIED",
            "Assignment access is not available.",
          );
        }
      } else {
        assertWorkflowPermission(
          ctx,
          grant,
          "article.assign",
          toArticleTarget(article),
          now,
        );
      }

      if (row.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Assignment version mismatch.",
        );
      }
      if (row.state === "done") return toAssignmentDto(row);
      if (row.state === "revoked") {
        throw new AuthHttpError(
          409,
          "ASSIGNMENT_REVOKED",
          "Assignment has been revoked.",
        );
      }

      const [saved] = await tx
        .update(assignments)
        .set({ state: "done", version: row.version + 1, updatedAt: sql`now()` })
        .where(
          and(eq(assignments.id, row.id), eq(assignments.version, row.version)),
        )
        .returning();
      if (!saved) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Assignment version mismatch.",
        );
      }

      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "article.assignment.complete",
        targetType: "article_assignment",
        targetId: saved.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          articleId: saved.articleId,
          revisionId: article.workingRevisionId,
          assigneeUserId: saved.assigneeUserId,
          policyVersion: "m04-workflow/1",
          grantId: grant.id,
          reason: input.reason ?? "",
          assignmentVersion: saved.version,
          publicationState: article.publicationState,
        },
      });

      return toAssignmentDto(saved);
    });
  }

  return {
    assign,
    getAssignment,
    listAssignmentsForArticle,
    listAssignmentBoard,
    revokeAssignment,
    completeAssignment,
  };
}

export type WorkflowAssignmentsService = ReturnType<
  typeof createWorkflowAssignmentsService
>;

export type { ArticleAccessRow };
