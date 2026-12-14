import "server-only";

import { createHash } from "node:crypto";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  homepageSections,
  layoutApprovals,
  navigationEntries,
  roleGrants,
  type CmsDatabase,
} from "@ibb/db";
import { canonicalNavigationSnapshotJson } from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  assertWorkflowPermission,
  recordWorkflowAudit,
  revalidateWorkflowGrant,
} from "./workflow-assignments.js";

const SECTION_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface LayoutRevisionInput {
  sectionKey: string;
  sectionVersion: number;
  title: string;
  querySpec: Record<string, unknown>;
  manualPicks: string[];
}

export interface LayoutApprovalDto {
  id: string;
  sectionKey: string;
  sectionVersion: number;
  title: string;
  querySpec: Record<string, unknown>;
  manualPicks: string[];
  navigationDigest: string;
  layoutDigest: string;
  status: string;
  requestedBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  activatedBy: string | null;
  activatedAt: string | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function computeLayoutDigest(input: {
  sectionKey: string;
  sectionVersion: number;
  title: string;
  querySpec: Record<string, unknown>;
  manualPicks: string[];
  navigationDigest: string;
}): string {
  return sha256Hex(
    JSON.stringify({
      sectionKey: input.sectionKey,
      sectionVersion: input.sectionVersion,
      title: input.title,
      querySpec: input.querySpec,
      manualPicks: input.manualPicks,
      navigationDigest: input.navigationDigest,
    }),
  );
}

async function computeLiveNavigationDigest(db: CmsDatabase): Promise<string> {
  const navRows = await db
    .select({
      id: navigationEntries.id,
      parentId: navigationEntries.parentId,
      kind: navigationEntries.kind,
      label: navigationEntries.label,
      targetPath: navigationEntries.targetPath,
      position: navigationEntries.position,
      version: navigationEntries.version,
    })
    .from(navigationEntries)
    .orderBy(navigationEntries.position, navigationEntries.id);
  return sha256Hex(canonicalNavigationSnapshotJson(navRows));
}

function toDto(row: typeof layoutApprovals.$inferSelect): LayoutApprovalDto {
  return {
    id: row.id,
    sectionKey: row.sectionKey,
    sectionVersion: row.sectionVersion,
    title: row.title,
    querySpec: (row.querySpec ?? {}) as Record<string, unknown>,
    manualPicks: Array.isArray(row.manualPicks)
      ? (row.manualPicks as string[])
      : [],
    navigationDigest: row.navigationDigest,
    layoutDigest: row.layoutDigest,
    status: row.status,
    requestedBy: row.requestedBy,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    activatedBy: row.activatedBy,
    activatedAt: row.activatedAt ? row.activatedAt.toISOString() : null,
  };
}

export function createLayoutApprovalService(deps: { db: CmsDatabase }) {
  return {
    async listRevisions(
      ctx: AuthenticatedContext,
      sectionKey?: string,
    ): Promise<LayoutApprovalDto[]> {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertWorkflowPermission(ctx, grant, "layout.edit", undefined, now);
      const rows = sectionKey
        ? await deps.db
            .select()
            .from(layoutApprovals)
            .where(eq(layoutApprovals.sectionKey, sectionKey))
            .orderBy(desc(layoutApprovals.createdAt))
        : await deps.db
            .select()
            .from(layoutApprovals)
            .orderBy(desc(layoutApprovals.createdAt));
      return rows.map(toDto);
    },

    async proposeRevision(
      ctx: AuthenticatedContext,
      input: LayoutRevisionInput,
    ): Promise<LayoutApprovalDto> {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertWorkflowPermission(ctx, grant, "layout.edit", undefined, now);

      if (
        !SECTION_KEY_RE.test(input.sectionKey) ||
        input.sectionKey.length > 64
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_SECTION_KEY",
          "Invalid section key",
        );
      }
      if (!Number.isInteger(input.sectionVersion) || input.sectionVersion < 1) {
        throw new AuthHttpError(
          422,
          "INVALID_SECTION_VERSION",
          "Invalid section version",
        );
      }

      const navigationDigest = await computeLiveNavigationDigest(deps.db);
      const layoutDigest = computeLayoutDigest({
        ...input,
        navigationDigest,
      });

      const [created] = await deps.db
        .insert(layoutApprovals)
        .values({
          sectionKey: input.sectionKey,
          sectionVersion: input.sectionVersion,
          title: input.title.trim(),
          querySpec: input.querySpec,
          manualPicks: input.manualPicks,
          navigationDigest,
          layoutDigest,
          status: "draft",
          requestedBy: ctx.actor.id,
        })
        .returning();

      await recordWorkflowAudit(deps.db, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "layout.revision.propose",
        outcome: "allowed",
        targetType: "layout_approval",
        targetId: created!.id,
        traceId: ctx.requestId,
        redactedDiff: {
          sectionKey: created!.sectionKey,
          sectionVersion: created!.sectionVersion,
          layoutDigest: created!.layoutDigest,
        },
      });

      return toDto(created!);
    },

    async approveRevision(
      ctx: AuthenticatedContext,
      approvalId: string,
    ): Promise<LayoutApprovalDto> {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertWorkflowPermission(ctx, grant, "layout.edit", undefined, now);

      return deps.db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(layoutApprovals)
          .where(eq(layoutApprovals.id, approvalId))
          .for("update");

        if (!row) {
          throw new AuthHttpError(
            404,
            "LAYOUT_NOT_FOUND",
            "Layout revision not found",
          );
        }
        if (row.requestedBy === ctx.actor.id) {
          throw new AuthHttpError(
            403,
            "SELF_APPROVAL_FORBIDDEN",
            "Layout approver must be distinct from requester across role switches",
          );
        }
        if (row.status !== "draft") {
          throw new AuthHttpError(
            409,
            "LAYOUT_NOT_DRAFT",
            "Only draft layout revisions can be approved",
          );
        }

        const liveNavDigest = await computeLiveNavigationDigest(
          tx as unknown as CmsDatabase,
        );
        if (liveNavDigest !== row.navigationDigest) {
          throw new AuthHttpError(
            409,
            "LAYOUT_DIGEST_STALE",
            "Navigation snapshot changed since layout proposal",
          );
        }

        const [updated] = await tx
          .update(layoutApprovals)
          .set({
            status: "approved",
            approvedBy: ctx.actor.id,
            approvedAt: now,
            updatedAt: now,
          })
          .where(eq(layoutApprovals.id, row.id))
          .returning();

        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "layout.revision.approve",
          outcome: "allowed",
          targetType: "layout_approval",
          targetId: row.id,
          traceId: ctx.requestId,
          redactedDiff: {
            sectionKey: row.sectionKey,
            sectionVersion: row.sectionVersion,
            layoutDigest: row.layoutDigest,
          },
        });

        return toDto(updated!);
      });
    },

    async activateRevision(
      ctx: AuthenticatedContext,
      approvalId: string,
      expectedLayoutDigest?: string,
    ): Promise<LayoutApprovalDto> {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertWorkflowPermission(ctx, grant, "layout.edit", undefined, now);

      return deps.db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(layoutApprovals)
          .where(eq(layoutApprovals.id, approvalId))
          .for("update");

        if (!row) {
          throw new AuthHttpError(
            404,
            "LAYOUT_NOT_FOUND",
            "Layout revision not found",
          );
        }
        if (row.status !== "approved" || !row.approvedBy) {
          throw new AuthHttpError(
            409,
            "LAYOUT_NOT_APPROVED",
            "Layout revision is not in approved state",
          );
        }
        if (row.approvedBy === row.requestedBy) {
          throw new AuthHttpError(
            403,
            "SELF_APPROVAL_FORBIDDEN",
            "Independent approver required",
          );
        }
        if (
          expectedLayoutDigest !== undefined &&
          expectedLayoutDigest !== row.layoutDigest
        ) {
          throw new AuthHttpError(
            409,
            "LAYOUT_DIGEST_MISMATCH",
            "Approved layout digest does not match expected digest",
          );
        }

        // Revalidate independent approver still holds an active, unrevoked admin/owner grant.
        const [approverGrant] = await tx
          .select({ id: roleGrants.id, role: roleGrants.role })
          .from(roleGrants)
          .where(
            and(
              eq(roleGrants.userId, row.approvedBy),
              inArray(roleGrants.role, ["admin", "owner"]),
              sql`${roleGrants.revokedAt} IS NULL`,
            ),
          )
          .limit(1);

        if (!approverGrant) {
          throw new AuthHttpError(
            403,
            "APPROVER_AUTHORITY_REVOKED",
            "Independent layout approver no longer holds active authority",
          );
        }

        // Recompute live navigation & layout digests right before activation.
        const liveNavDigest = await computeLiveNavigationDigest(
          tx as unknown as CmsDatabase,
        );
        const recomputedDigest = computeLayoutDigest({
          sectionKey: row.sectionKey,
          sectionVersion: row.sectionVersion,
          title: row.title,
          querySpec: (row.querySpec ?? {}) as Record<string, unknown>,
          manualPicks: Array.isArray(row.manualPicks)
            ? (row.manualPicks as string[])
            : [],
          navigationDigest: liveNavDigest,
        });

        if (
          liveNavDigest !== row.navigationDigest ||
          recomputedDigest !== row.layoutDigest
        ) {
          throw new AuthHttpError(
            409,
            "LAYOUT_DIGEST_MISMATCH",
            "Live navigation or layout digest changed after approval",
          );
        }

        await tx
          .update(layoutApprovals)
          .set({ status: "superseded", updatedAt: now })
          .where(
            and(
              eq(layoutApprovals.sectionKey, row.sectionKey),
              eq(layoutApprovals.status, "activated"),
              ne(layoutApprovals.id, row.id),
            ),
          );

        const [activated] = await tx
          .update(layoutApprovals)
          .set({
            status: "activated",
            activatedBy: ctx.actor.id,
            activatedAt: now,
            updatedAt: now,
          })
          .where(eq(layoutApprovals.id, row.id))
          .returning();

        await tx
          .insert(homepageSections)
          .values({
            sectionKey: row.sectionKey,
            title: row.title,
            querySpec: row.querySpec,
            manualPicks: row.manualPicks,
            version: row.sectionVersion,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: homepageSections.sectionKey,
            set: {
              title: row.title,
              querySpec: row.querySpec,
              manualPicks: row.manualPicks,
              version: row.sectionVersion,
              updatedAt: now,
            },
          });

        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "layout.revision.activate",
          outcome: "allowed",
          targetType: "layout_approval",
          targetId: row.id,
          traceId: ctx.requestId,
          redactedDiff: {
            sectionKey: row.sectionKey,
            sectionVersion: row.sectionVersion,
            layoutDigest: row.layoutDigest,
          },
        });

        return toDto(activated!);
      });
    },

    async revokeRevision(
      ctx: AuthenticatedContext,
      approvalId: string,
    ): Promise<LayoutApprovalDto> {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertWorkflowPermission(ctx, grant, "layout.edit", undefined, now);

      return deps.db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(layoutApprovals)
          .where(eq(layoutApprovals.id, approvalId))
          .for("update");
        if (!existing) {
          throw new AuthHttpError(
            404,
            "LAYOUT_NOT_FOUND",
            "Layout revision not found",
          );
        }
        if (
          existing.status === "activated" ||
          existing.status === "superseded"
        ) {
          throw new AuthHttpError(
            409,
            "LAYOUT_ALREADY_ACTIVATED",
            "Activated or superseded layout revisions cannot be revoked",
          );
        }
        const [revoked] = await tx
          .update(layoutApprovals)
          .set({ status: "revoked", updatedAt: now })
          .where(eq(layoutApprovals.id, approvalId))
          .returning();

        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "layout.revision.revoke",
          outcome: "allowed",
          targetType: "layout_approval",
          targetId: approvalId,
          traceId: ctx.requestId,
          redactedDiff: {
            sectionKey: existing.sectionKey,
            sectionVersion: existing.sectionVersion,
          },
        });
        return toDto(revoked!);
      });
    },
  };
}
