import "server-only";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  approvals,
  articles,
  recordAuthAuditEvent,
  revisionWorkflow,
  roleGrants,
  sessions,
  users,
  type CmsDatabase,
} from "@ibb/db";
import {
  authorizeAction,
  validateSessionState,
  type AuthActor,
  type AuthSessionState,
  type AuthzDecision,
  type GrantRecord,
  type Permission,
  type Role,
  type ScopeType,
  type UserStatus,
} from "@ibb/domain";
import type { AuthenticatedContext } from "./service.js";
import { AuthHttpError } from "./security.js";
import {
  createDefaultMediaGate,
  createDefaultTaxonomyGate,
} from "./publication-gates-wiring.js";
import {
  isMaterialContributor,
  requireSealedRevision,
  type ApprovalQueryable,
} from "./approval-guard.js";
import {
  assertReviewTransition,
  WORKFLOW_POLICY_VERSION,
} from "./workflow-reviews.js";

export const M04_APPROVAL_POLICY_VERSION = "m04-approval/1" as const;

export const APPROVAL_STAGES = [
  "standard",
  "high1",
  "high2",
  "breaking2",
] as const;
export type ApprovalStage = (typeof APPROVAL_STAGES)[number];

export type ApprovalRiskTier = "standard" | "high" | "breaking" | "sponsored";

export interface ApprovalRequirement {
  policyVersion: typeof M04_APPROVAL_POLICY_VERSION;
  riskTier: ApprovalRiskTier;
  /** Ordered stages an approver must complete; empty when blocked. */
  stages: readonly ApprovalStage[];
  permission: Extract<
    Permission,
    "article.approve.standard" | "article.approve.high"
  >;
  /** Stages whose approval demands `factsVerified = true`. */
  factsVerifiedStages: readonly ApprovalStage[];
  blocked: boolean;
  blockedReason: "SPONSORED_M10" | null;
}

export interface ApprovalDto {
  id: string;
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  policyVersion: string;
  stage: ApprovalStage;
  approverUserId: string;
  grantId: string;
  decision: "approved";
  decidedAt: string;
  factsVerified: boolean;
}

export interface ApprovalEvaluation {
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  policyVersion: typeof M04_APPROVAL_POLICY_VERSION;
  riskTier: ApprovalRiskTier;
  requiredStages: readonly ApprovalStage[];
  recordedStages: readonly ApprovalStage[];
  missingStages: readonly ApprovalStage[];
  approvals: readonly ApprovalDto[];
  isCurrentWorkingRevision: boolean;
  reviewState: string;
  stalePolicy: boolean;
  blocked: boolean;
  blockedReason: "SPONSORED_M10" | null;
  stageComplete: boolean;
  approvalComplete: boolean;
}

export interface RecordApprovalResult {
  approval: ApprovalDto;
  replayed: boolean;
  requirement: ApprovalRequirement;
  missingStages: readonly ApprovalStage[];
  stageComplete: boolean;
  approvalComplete: boolean;
}

type ApprovalRow = typeof approvals.$inferSelect;

function normalizeToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
}

/**
 * Server-derived risk policy `m04-approval/1`.
 *
 * Client-supplied `riskTier` is never read: sponsored fails closed until M10,
 * breaking/high-risk demand two distinct independent Admins, else standard.
 */
export function deriveApprovalRequirement(revision: {
  articleType: string;
  riskFlags: unknown;
}): ApprovalRequirement {
  const flags = Array.isArray(revision.riskFlags)
    ? revision.riskFlags
        .filter((flag): flag is string => typeof flag === "string")
        .map(normalizeToken)
    : [];
  const articleType = normalizeToken(revision.articleType);

  if (articleType === "sponsored" || flags.includes("sponsored")) {
    return {
      policyVersion: M04_APPROVAL_POLICY_VERSION,
      riskTier: "sponsored",
      stages: [],
      permission: "article.approve.standard",
      factsVerifiedStages: [],
      blocked: true,
      blockedReason: "SPONSORED_M10",
    };
  }

  if (flags.includes("breaking")) {
    return {
      policyVersion: M04_APPROVAL_POLICY_VERSION,
      riskTier: "breaking",
      stages: ["high1", "breaking2"],
      permission: "article.approve.high",
      factsVerifiedStages: ["breaking2"],
      blocked: false,
      blockedReason: null,
    };
  }

  if (flags.includes("high-risk") || flags.includes("highrisk")) {
    return {
      policyVersion: M04_APPROVAL_POLICY_VERSION,
      riskTier: "high",
      stages: ["high1", "high2"],
      permission: "article.approve.high",
      factsVerifiedStages: ["high2"],
      blocked: false,
      blockedReason: null,
    };
  }

  return {
    policyVersion: M04_APPROVAL_POLICY_VERSION,
    riskTier: "standard",
    stages: ["standard"],
    permission: "article.approve.standard",
    factsVerifiedStages: [],
    blocked: false,
    blockedReason: null,
  };
}

function isApprovalStage(value: string): value is ApprovalStage {
  return (APPROVAL_STAGES as readonly string[]).includes(value);
}

function toApprovalDto(row: ApprovalRow): ApprovalDto {
  if (!isApprovalStage(row.stage)) {
    throw new AuthHttpError(
      503,
      "APPROVAL_CORRUPT",
      "Approval record has an unknown stage.",
    );
  }
  return {
    id: row.id,
    articleId: row.articleId,
    revisionId: row.revisionId,
    sealedDigest: row.sealedDigest,
    policyVersion: row.policyVersion,
    stage: row.stage,
    approverUserId: row.approverUserId,
    grantId: row.grantId,
    decision: "approved",
    decidedAt: row.decidedAt.toISOString(),
    factsVerified: row.factsVerified,
  };
}

function denialStatus(decision: Extract<AuthzDecision, { allowed: false }>) {
  switch (decision.code) {
    case "UNAUTHENTICATED":
    case "SESSION_EXPIRED":
    case "SESSION_IDLE_EXPIRED":
    case "SESSION_REVOKED":
    case "STALE_EPOCH":
      return 401;
    default:
      return 403;
  }
}

function toGrantRecord(row: typeof roleGrants.$inferSelect): GrantRecord {
  return {
    id: row.id,
    userId: row.userId,
    role: row.role as Role,
    scopeType: row.scopeType as ScopeType,
    scopeKey: row.scopeKey,
    revokedAt: row.revokedAt,
  };
}

function toActorRecord(
  row: typeof users.$inferSelect,
): AuthActor & { email: string; name: string; version: number } {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    status: row.status as UserStatus,
    accountTier: row.accountTier as AuthActor["accountTier"],
    switchEligible: row.switchEligible,
    homeGrantId: row.homeGrantId,
    authzEpoch: row.authzEpoch,
    twoFactorEnabled: row.twoFactorEnabled,
    version: row.version,
  };
}

function toSessionRecord(row: typeof sessions.$inferSelect): AuthSessionState {
  return {
    id: row.id,
    userId: row.userId,
    activeGrantId: row.activeGrantId,
    authzEpoch: row.authzEpoch,
    expiresAt: row.expiresAt,
    absoluteExpiresAt: row.absoluteExpiresAt,
    lastActivityAt: row.lastActivityAt,
    mfaVerifiedAt: row.mfaVerifiedAt,
    revokedAt: row.revokedAt,
  };
}

async function recordAuditFailClosed(
  db: Pick<CmsDatabase, "execute">,
  event: Parameters<typeof recordAuthAuditEvent>[1],
): Promise<void> {
  try {
    await recordAuthAuditEvent(db, event);
  } catch {
    throw new AuthHttpError(
      503,
      "AUDIT_UNAVAILABLE",
      "Security audit logging is unavailable.",
    );
  }
}

/**
 * Compute the effective approval state for an exact revision.
 *
 * Supersession is computed: approvals whose `revision_id` is not the article's
 * current working revision never count. Approvals must match the live sealed
 * digest and current policy version, and the approver's recorded grant must
 * still be a live Admin grant. Sponsored content is always blocked.
 */
export async function evaluateApprovalState(
  db: ApprovalQueryable,
  input: { articleId: string; revisionId: string },
): Promise<ApprovalEvaluation> {
  const [article] = await db
    .select()
    .from(articles)
    .where(eq(articles.id, input.articleId))
    .limit(1);
  if (!article) {
    throw new AuthHttpError(404, "NOT_FOUND", "Article not found.");
  }

  const sealed = await requireSealedRevision(db, input.revisionId);
  if (sealed.revision.articleId !== input.articleId) {
    throw new AuthHttpError(
      409,
      "APPROVAL_INELIGIBLE",
      "Revision does not belong to the article.",
    );
  }

  const requirement = deriveApprovalRequirement(sealed.revision);

  const [workflow] = await db
    .select()
    .from(revisionWorkflow)
    .where(eq(revisionWorkflow.revisionId, input.revisionId))
    .limit(1);

  const rows = await db
    .select()
    .from(approvals)
    .where(eq(approvals.articleId, input.articleId))
    .orderBy(asc(approvals.decidedAt), asc(approvals.id));

  const forRevision = rows.filter(
    (row) =>
      row.revisionId === input.revisionId && row.sealedDigest === sealed.digest,
  );

  const stalePolicy = forRevision.some(
    (row) => row.policyVersion !== requirement.policyVersion,
  );

  const grantIds = Array.from(new Set(forRevision.map((row) => row.grantId)));
  const grantRows =
    grantIds.length > 0
      ? await db
          .select()
          .from(roleGrants)
          .where(inArray(roleGrants.id, grantIds))
      : [];
  const grantById = new Map(grantRows.map((row) => [row.id, row]));

  const validStages = new Set<ApprovalStage>();
  const seenApprovers = new Set<string>();
  for (const row of forRevision) {
    if (!isApprovalStage(row.stage)) continue;
    if (!requirement.stages.includes(row.stage)) continue;
    if (row.policyVersion !== requirement.policyVersion) continue;
    if (
      requirement.factsVerifiedStages.includes(row.stage) &&
      !row.factsVerified
    ) {
      continue;
    }
    const grant = grantById.get(row.grantId);
    if (
      !grant ||
      grant.userId !== row.approverUserId ||
      grant.revokedAt !== null ||
      grant.role !== "admin"
    ) {
      continue;
    }
    if (seenApprovers.has(row.approverUserId)) continue;
    seenApprovers.add(row.approverUserId);
    validStages.add(row.stage);
  }

  const recordedStages = requirement.stages.filter((stage) =>
    validStages.has(stage),
  );
  const missingStages = requirement.stages.filter(
    (stage) => !validStages.has(stage),
  );
  const isCurrentWorkingRevision =
    article.workingRevisionId === input.revisionId;
  const reviewState = workflow?.reviewState ?? "draft";
  const stageComplete = !requirement.blocked && missingStages.length === 0;
  const approvalComplete =
    stageComplete &&
    !stalePolicy &&
    isCurrentWorkingRevision &&
    (reviewState === "in_review" || reviewState === "approved");

  return {
    articleId: input.articleId,
    revisionId: input.revisionId,
    sealedDigest: sealed.digest,
    policyVersion: requirement.policyVersion,
    riskTier: requirement.riskTier,
    requiredStages: requirement.stages,
    recordedStages,
    missingStages,
    approvals: forRevision.map(toApprovalDto),
    isCurrentWorkingRevision,
    reviewState,
    stalePolicy,
    blocked: requirement.blocked,
    blockedReason: requirement.blockedReason,
    stageComplete,
    approvalComplete,
  };
}

/**
 * Consumer guard for schedule/publish lanes: throws unless the exact revision
 * is sealed, current, policy-complete and all approver grants remain live.
 */
export async function assertApprovalsComplete(
  db: ApprovalQueryable,
  input: { articleId: string; revisionId: string },
): Promise<ApprovalEvaluation> {
  const evaluation = await evaluateApprovalState(db, input);
  if (evaluation.blocked) {
    throw new AuthHttpError(
      409,
      "APPROVAL_BLOCKED",
      "Sponsored content cannot be approved before M10 commercial eligibility.",
    );
  }
  if (evaluation.stalePolicy) {
    throw new AuthHttpError(
      409,
      "APPROVAL_POLICY_STALE",
      "Approval records use a stale risk policy version.",
    );
  }
  if (!evaluation.isCurrentWorkingRevision) {
    throw new AuthHttpError(
      409,
      "APPROVAL_STALE_REVISION",
      "Approval is bound to a superseded revision.",
    );
  }
  if (!evaluation.stageComplete) {
    throw new AuthHttpError(
      409,
      "APPROVAL_INCOMPLETE",
      "Required independent approvals are incomplete.",
    );
  }
  if (!evaluation.approvalComplete) {
    throw new AuthHttpError(
      409,
      "APPROVAL_INCOMPLETE",
      "Revision is not in an approval-eligible workflow state.",
    );
  }
  return evaluation;
}

export interface RecordApprovalInput {
  db: CmsDatabase;
  ctx: AuthenticatedContext;
  articleId: string;
  revisionId: string;
  /** Optional client assertion; must equal the server-derived next stage. */
  requestedStage?: ApprovalStage | null;
  /** Claim ignored by design — risk is always server-derived. */
  claimedRiskTier?: string | null;
  /** Optional client hash assertion; never trusted, mismatch fails closed. */
  clientDigest?: string | null;
  factsVerified?: boolean;
}

/**
 * Record one exact-revision approval with full in-transaction revalidation:
 * live session/grant, current working revision, sealed digest, derived risk
 * policy, independent Reviewer identity, stage ordering and duplicate-identity
 * rejection. The approvals table is append-only.
 */
export async function recordArticleApproval(
  input: RecordApprovalInput,
): Promise<RecordApprovalResult> {
  const { db, ctx } = input;
  const auditBase = {
    actorUserId: ctx.actor.id,
    actorActiveGrantId: ctx.activeGrant.id,
    actorActiveRole: ctx.activeGrant.role,
    action: "article.approval.record",
    targetType: "article",
    targetId: input.articleId,
    traceId: ctx.requestId,
  } as const;

  const outcome = await db.transaction(async (tx) => {
    const [article] = await tx
      .select()
      .from(articles)
      .where(eq(articles.id, input.articleId))
      .for("update")
      .limit(1);
    if (!article) {
      return {
        ok: false as const,
        status: 404,
        code: "NOT_FOUND",
        message: "Article not found.",
        detail: {},
      };
    }

    const [actorRow] = await tx
      .select()
      .from(users)
      .where(eq(users.id, ctx.actor.id))
      .for("update")
      .limit(1);
    const [sessionRow] = await tx
      .select()
      .from(sessions)
      .where(eq(sessions.id, ctx.session.id))
      .for("update")
      .limit(1);
    const [grantRow] = await tx
      .select()
      .from(roleGrants)
      .where(eq(roleGrants.id, ctx.activeGrant.id))
      .for("update")
      .limit(1);

    if (!actorRow || !sessionRow || !grantRow) {
      return {
        ok: false as const,
        status: 401,
        code: "UNAUTHENTICATED",
        message: "Session or grant is no longer available.",
        detail: {},
      };
    }

    const actor = toActorRecord(actorRow);
    const session = toSessionRecord(sessionRow);
    const activeGrant = toGrantRecord(grantRow);
    const now = new Date();
    const sessionDecision = validateSessionState(
      actor,
      session,
      activeGrant,
      now,
    );
    if (!sessionDecision.allowed) {
      return {
        ok: false as const,
        status: denialStatus(sessionDecision),
        code: sessionDecision.code,
        message: sessionDecision.reason,
        detail: { code: sessionDecision.code },
      };
    }

    if (article.workingRevisionId !== input.revisionId) {
      return {
        ok: false as const,
        status: 409,
        code: "STALE_REVISION",
        message: "Approval must target the current working revision.",
        detail: { code: "STALE_REVISION" },
      };
    }

    let sealed;
    try {
      sealed = await requireSealedRevision(tx, input.revisionId);
    } catch (error) {
      if (error instanceof AuthHttpError) {
        return {
          ok: false as const,
          status: error.status,
          code: error.code,
          message: error.message,
          detail: { code: error.code },
        };
      }
      throw error;
    }

    if (sealed.revision.articleId !== input.articleId) {
      return {
        ok: false as const,
        status: 409,
        code: "APPROVAL_INELIGIBLE",
        message: "Revision does not belong to the article.",
        detail: { code: "REVISION_ARTICLE_MISMATCH" },
      };
    }

    if (input.clientDigest && input.clientDigest !== sealed.digest) {
      return {
        ok: false as const,
        status: 409,
        code: "DIGEST_MISMATCH",
        message: "Submitted revision hash does not match the sealed digest.",
        detail: { code: "DIGEST_MISMATCH" },
      };
    }

    const [workflow] = await tx
      .select()
      .from(revisionWorkflow)
      .where(eq(revisionWorkflow.revisionId, input.revisionId))
      .for("update")
      .limit(1);
    if (!workflow) {
      return {
        ok: false as const,
        status: 409,
        code: "REVISION_NOT_IN_REVIEW",
        message: "Only a revision in review can be approved.",
        detail: { code: "REVISION_NOT_IN_REVIEW" },
      };
    }
    // `approved` remains reachable only to replay the exact final approval;
    // any other new approval is rejected below as APPROVALS_COMPLETE.
    if (
      workflow.reviewState !== "in_review" &&
      workflow.reviewState !== "approved"
    ) {
      return {
        ok: false as const,
        status: 409,
        code: "REVISION_NOT_IN_REVIEW",
        message: "Only a revision in review can be approved.",
        detail: { code: "REVISION_NOT_IN_REVIEW" },
      };
    }

    // Risk is derived from the sealed revision, never from the request body.
    void input.claimedRiskTier;
    const requirement = deriveApprovalRequirement(sealed.revision);
    if (requirement.blocked) {
      return {
        ok: false as const,
        status: 409,
        code: "APPROVAL_BLOCKED",
        message:
          "Sponsored content cannot be approved before M10 commercial eligibility.",
        detail: { code: requirement.blockedReason ?? "APPROVAL_BLOCKED" },
      };
    }

    const authz = authorizeAction({
      actor,
      session,
      activeGrant,
      permission: requirement.permission,
      target: {
        ownerId: article.ownerUserId,
        deskKey: article.deskScopeKey,
      },
      now,
    });
    if (!authz.allowed) {
      return {
        ok: false as const,
        status: denialStatus(authz),
        code: authz.code,
        message: authz.reason,
        detail: { code: authz.code },
      };
    }

    // Independent review: immutable actor id vs frozen author/contributor
    // manifest and revision creator. Role switching cannot evade this.
    if (
      sealed.revision.creatorUserId === actor.id ||
      isMaterialContributor(actor.id, sealed.manifest)
    ) {
      return {
        ok: false as const,
        status: 403,
        code: "APPROVAL_INDEPENDENCE_DENIED",
        message: "A material contributor cannot approve their own revision.",
        detail: { code: "APPROVAL_INDEPENDENCE_DENIED" },
      };
    }

    // Batch 2 — media/taxonomy eligibility at approval time. Legacy v1/v2
    // revisions defer to the M04 path inside the gates.
    {
      const gateInput = {
        articleId: input.articleId,
        revisionId: input.revisionId,
        sealedDigest: sealed.digest,
        revision: sealed.revision,
        manifest: sealed.manifest,
      };
      const mediaGate = createDefaultMediaGate(tx);
      const taxonomyGate = createDefaultTaxonomyGate(tx, {
        primaryRegionRequired:
          (sealed.revision.articleType as string | undefined) === "news",
      });
      const media = await mediaGate.check(gateInput);
      if (!media.ok) {
        return {
          ok: false as const,
          status: 409,
          code: "APPROVAL_INELIGIBLE",
          message: "Revision media references are not eligible.",
          detail: { code: "MEDIA_BLOCKED", blockers: [...media.blockers] },
        };
      }
      const taxonomy = await taxonomyGate.check(gateInput);
      if (!taxonomy.ok) {
        return {
          ok: false as const,
          status: 409,
          code: "APPROVAL_INELIGIBLE",
          message: "Revision classification is not eligible.",
          detail: {
            code: "TAXONOMY_BLOCKED",
            blockers: [...taxonomy.blockers],
          },
        };
      }
    }

    const rows = await tx
      .select()
      .from(approvals)
      .where(eq(approvals.articleId, input.articleId))
      .orderBy(asc(approvals.decidedAt), asc(approvals.id));

    const sameRevision = rows.filter(
      (row) =>
        row.revisionId === input.revisionId &&
        row.sealedDigest === sealed.digest,
    );

    // Stored policy must equal the current server policy version.
    if (
      sameRevision.some(
        (row) => row.policyVersion !== requirement.policyVersion,
      )
    ) {
      return {
        ok: false as const,
        status: 409,
        code: "APPROVAL_POLICY_STALE",
        message: "Existing approvals use a stale risk policy version.",
        detail: { code: "APPROVAL_POLICY_STALE" },
      };
    }

    const existingSameRevision = sameRevision.find(
      (row) => row.approverUserId === actor.id,
    );
    if (existingSameRevision) {
      const stageAssertionOk =
        !input.requestedStage ||
        existingSameRevision.stage === input.requestedStage;
      const isSameApproval =
        stageAssertionOk &&
        existingSameRevision.sealedDigest === sealed.digest &&
        existingSameRevision.policyVersion === requirement.policyVersion &&
        existingSameRevision.factsVerified === (input.factsVerified === true);
      if (isSameApproval) {
        return {
          ok: true as const,
          approval: toApprovalDto(existingSameRevision),
          replayed: true,
          requirement,
          missingStages: requirement.stages.filter((stage) => {
            return !sameRevision.some(
              (row) =>
                row.stage === stage &&
                row.policyVersion === requirement.policyVersion,
            );
          }),
        };
      }
      return {
        ok: false as const,
        status: 409,
        code: "APPROVAL_REPLAY",
        message:
          "This actor already recorded an approval for this revision; one actor cannot satisfy more than one stage.",
        detail: { code: "APPROVAL_REPLAY" },
      };
    }

    const grantIds = Array.from(
      new Set(sameRevision.map((row) => row.grantId)),
    );
    const grantRows =
      grantIds.length > 0
        ? await tx
            .select()
            .from(roleGrants)
            .where(inArray(roleGrants.id, grantIds))
        : [];
    const grantById = new Map(grantRows.map((row) => [row.id, row]));

    const validStages = new Set<ApprovalStage>();
    for (const row of sameRevision) {
      if (!isApprovalStage(row.stage)) continue;
      if (!requirement.stages.includes(row.stage)) continue;
      if (
        requirement.factsVerifiedStages.includes(row.stage) &&
        !row.factsVerified
      ) {
        continue;
      }
      const grant = grantById.get(row.grantId);
      if (
        !grant ||
        grant.userId !== row.approverUserId ||
        grant.revokedAt !== null ||
        grant.role !== "admin"
      ) {
        continue;
      }
      validStages.add(row.stage);
    }

    const nextStage = requirement.stages.find(
      (stage) => !validStages.has(stage),
    );
    if (!nextStage) {
      return {
        ok: false as const,
        status: 409,
        code: "APPROVALS_COMPLETE",
        message: "All required approval stages are already complete.",
        detail: { code: "APPROVALS_COMPLETE" },
      };
    }

    if (input.requestedStage && input.requestedStage !== nextStage) {
      return {
        ok: false as const,
        status: 409,
        code: "STAGE_MISMATCH",
        message: `Next required approval stage is ${nextStage}.`,
        detail: { nextStage },
      };
    }

    if (
      requirement.factsVerifiedStages.includes(nextStage) &&
      input.factsVerified !== true
    ) {
      return {
        ok: false as const,
        status: 422,
        code: "FACTS_VERIFIED_REQUIRED",
        message: "This approval stage requires verified facts.",
        detail: { nextStage },
      };
    }

    let inserted: ApprovalRow | undefined;
    try {
      [inserted] = await tx
        .insert(approvals)
        .values({
          articleId: input.articleId,
          revisionId: input.revisionId,
          sealedDigest: sealed.digest,
          policyVersion: requirement.policyVersion,
          stage: nextStage,
          approverUserId: actor.id,
          grantId: activeGrant.id,
          decision: "approved",
          factsVerified: input.factsVerified === true,
        })
        .returning();
    } catch (error) {
      const code =
        (error as { code?: string }).code ??
        (error as { cause?: { code?: string } }).cause?.code;
      if (code === "23505" || code === "23514") {
        return {
          ok: false as const,
          status: 409,
          code: "APPROVAL_ALREADY_RECORDED",
          message: "Approval conflicts with an existing approval record.",
          detail: { code: "APPROVAL_ALREADY_RECORDED", dbCode: code },
        };
      }
      throw error;
    }

    if (!inserted) {
      throw new AuthHttpError(
        503,
        "APPROVAL_UNAVAILABLE",
        "Approval recording failed.",
      );
    }

    validStages.add(nextStage);
    const missingStages = requirement.stages.filter(
      (stage) => !validStages.has(stage),
    );

    // Stage completion enters the normative `approved` state through Lane A's
    // transition registry (read-only import; this module never forks it).
    if (missingStages.length === 0 && workflow.reviewState === "in_review") {
      assertReviewTransition("in_review", "approved");
      const [approved] = await tx
        .update(revisionWorkflow)
        .set({
          reviewState: "approved",
          version: workflow.version + 1,
          policyVersion: WORKFLOW_POLICY_VERSION,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(revisionWorkflow.revisionId, input.revisionId),
            eq(revisionWorkflow.version, workflow.version),
          ),
        )
        .returning({ version: revisionWorkflow.version });
      if (!approved) {
        return {
          ok: false as const,
          status: 409,
          code: "WORKFLOW_VERSION_CONFLICT",
          message: "Revision workflow changed during approval completion.",
          detail: { code: "WORKFLOW_VERSION_CONFLICT" },
        };
      }
    }

    return {
      ok: true as const,
      approval: toApprovalDto(inserted),
      replayed: false,
      requirement,
      missingStages,
      reviewState: missingStages.length === 0 ? "approved" : "in_review",
    };
  });

  if (!outcome.ok) {
    await recordAuditFailClosed(db, {
      ...auditBase,
      outcome: "denied",
      redactedDiff: {
        code: outcome.code,
        revisionId: input.revisionId,
        ...outcome.detail,
      },
    });
    throw new AuthHttpError(outcome.status, outcome.code, outcome.message);
  }

  const stageComplete = outcome.missingStages.length === 0;
  await recordAuditFailClosed(db, {
    ...auditBase,
    outcome: "allowed",
    redactedDiff: {
      code: outcome.replayed ? "APPROVAL_REPLAYED" : "APPROVAL_RECORDED",
      revisionId: input.revisionId,
      stage: outcome.approval.stage,
      policyVersion: outcome.requirement.policyVersion,
      riskTier: outcome.requirement.riskTier,
      sealedDigest: outcome.approval.sealedDigest,
      stageComplete,
    },
  });

  return {
    approval: outcome.approval,
    replayed: outcome.replayed,
    requirement: outcome.requirement,
    missingStages: outcome.missingStages,
    stageComplete,
    approvalComplete: stageComplete,
  };
}

export async function listArticleApprovals(
  db: ApprovalQueryable,
  input: { articleId: string; revisionId?: string | null },
): Promise<ApprovalDto[]> {
  const conditions = input.revisionId
    ? and(
        eq(approvals.articleId, input.articleId),
        eq(approvals.revisionId, input.revisionId),
      )
    : eq(approvals.articleId, input.articleId);
  const rows = await db
    .select()
    .from(approvals)
    .where(conditions)
    .orderBy(asc(approvals.decidedAt), asc(approvals.id));
  return rows.map(toApprovalDto);
}

export const recordApprovalHttpSchema = z
  .object({
    revisionId: z.string().uuid(),
    stage: z.enum(APPROVAL_STAGES).optional(),
    factsVerified: z.boolean().optional(),
    hash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    /** Accepted but ignored: risk is always server-derived. */
    riskTier: z.enum(["standard", "high", "breaking", "sponsored"]).optional(),
  })
  .strict();
