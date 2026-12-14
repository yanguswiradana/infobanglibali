import "server-only";

import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  recordWorkflowAudit,
  revalidateWorkflowGrant,
} from "./workflow-assignments.js";

export const LEGAL_PAGE_SLUGS = [
  "tentang-kami",
  "redaksi",
  "pedoman-media-siber",
  "privasi",
  "syarat-ketentuan",
  "hak-cipta",
  "iklan",
  "kontak",
] as const;

export const COMPLAINT_CATEGORIES = [
  "correction",
  "hak_jawab",
  "privacy",
  "editorial",
  "other",
] as const;

export const PRIVACY_REQUEST_TYPES = [
  "access",
  "correction",
  "erasure",
  "restriction",
  "objection",
] as const;

const QUARANTINE_KEY_RE = /^quarantine\/[a-z0-9/_.-]{1,180}$/;

function assertAdminOrOwner(role: string, code: string, message: string): void {
  if (role !== "admin" && role !== "owner") {
    throw new AuthHttpError(403, code, message);
  }
}

export function createLegalPagesService(deps: { db: CmsDatabase }) {
  return {
    async createDraft(
      ctx: AuthenticatedContext,
      input: {
        slug: string;
        title: string;
        bodyBlocks: unknown;
        effectiveAt?: string;
      },
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertAdminOrOwner(
        grant.role,
        "LEGAL_FORBIDDEN",
        "Only Admin or Owner may author legal pages.",
      );
      if (!(LEGAL_PAGE_SLUGS as readonly string[]).includes(input.slug)) {
        throw new AuthHttpError(
          422,
          "INVALID_LEGAL_SLUG",
          "Unsupported legal slug.",
        );
      }
      const effectiveAt = input.effectiveAt ? new Date(input.effectiveAt) : now;
      if (Number.isNaN(effectiveAt.getTime())) {
        throw new AuthHttpError(
          422,
          "INVALID_EFFECTIVE_AT",
          "Invalid effectiveAt.",
        );
      }

      return deps.db.transaction(async (tx) => {
        const verRes = await tx.execute(sql`
          SELECT coalesce(max(version), 0)::integer + 1 AS next_version
            FROM private_core.legal_pages
           WHERE slug = ${input.slug}
        `);
        const nextVersion = Number(
          (verRes.rows[0] as { next_version?: number } | undefined)
            ?.next_version ?? 1,
        );
        const ins = await tx.execute(sql`
          INSERT INTO private_core.legal_pages
            (slug, version, title, body_blocks, status, effective_at, created_by)
          VALUES
            (${input.slug}, ${nextVersion}, ${input.title.trim()},
             ${JSON.stringify(input.bodyBlocks)}::jsonb, 'draft',
             ${effectiveAt}::timestamptz, ${ctx.actor.id}::uuid)
          RETURNING id, slug, version, title, status, effective_at
        `);
        const row = ins.rows[0] as Record<string, unknown>;
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "legal.page.draft",
          outcome: "allowed",
          targetType: "legal_page",
          targetId: String(row.id),
          traceId: ctx.requestId,
          redactedDiff: { slug: input.slug, version: nextVersion },
        });
        return row;
      });
    },

    async approveRevision(ctx: AuthenticatedContext, pageId: string) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertAdminOrOwner(
        grant.role,
        "LEGAL_FORBIDDEN",
        "Only Admin or Owner may approve legal pages.",
      );
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          SELECT id, slug, version, status, created_by
            FROM private_core.legal_pages
           WHERE id = ${pageId}::uuid
           FOR UPDATE
        `);
        const row = res.rows[0] as
          | {
              id: string;
              slug: string;
              version: number;
              status: string;
              created_by: string;
            }
          | undefined;
        if (!row)
          throw new AuthHttpError(404, "NOT_FOUND", "Legal page not found.");
        if (row.created_by === ctx.actor.id) {
          throw new AuthHttpError(
            403,
            "SELF_APPROVAL_FORBIDDEN",
            "Legal page approver must be distinct from author.",
          );
        }
        if (row.status !== "draft") {
          throw new AuthHttpError(
            409,
            "INVALID_STATE",
            "Only draft legal pages can be approved.",
          );
        }
        await tx.execute(sql`
          UPDATE private_core.legal_pages
             SET status = 'approved',
                 approved_by = ${ctx.actor.id}::uuid,
                 approved_at = ${now}::timestamptz,
                 updated_at = ${now}::timestamptz
           WHERE id = ${pageId}::uuid
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "legal.page.approve",
          outcome: "allowed",
          targetType: "legal_page",
          targetId: pageId,
          traceId: ctx.requestId,
          redactedDiff: { slug: row.slug, version: row.version },
        });
        return {
          id: pageId,
          slug: row.slug,
          version: row.version,
          status: "approved",
        };
      });
    },

    async publishRevision(ctx: AuthenticatedContext, pageId: string) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertAdminOrOwner(
        grant.role,
        "LEGAL_FORBIDDEN",
        "Only Admin or Owner may publish legal pages.",
      );
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          SELECT id, slug, version, title, body_blocks, status, effective_at, approved_by, created_by
            FROM private_core.legal_pages
           WHERE id = ${pageId}::uuid
           FOR UPDATE
        `);
        const row = res.rows[0] as
          | {
              id: string;
              slug: string;
              version: number;
              title: string;
              body_blocks: unknown;
              status: string;
              effective_at: Date;
              approved_by: string | null;
              created_by: string;
            }
          | undefined;
        if (!row)
          throw new AuthHttpError(404, "NOT_FOUND", "Legal page not found.");
        if (
          row.status !== "approved" ||
          !row.approved_by ||
          row.approved_by === row.created_by
        ) {
          throw new AuthHttpError(
            409,
            "LEGAL_NOT_APPROVED",
            "Legal page requires independent approval.",
          );
        }
        await tx.execute(sql`
          UPDATE private_core.legal_pages
             SET status = 'published',
                 published_at = ${now}::timestamptz,
                 updated_at = ${now}::timestamptz
           WHERE id = ${pageId}::uuid
        `);
        await tx.execute(sql`
          INSERT INTO public_read.published_legal_pages
            (slug, page_id, version, title, body_blocks, effective_at, published_at, withdrawn_at)
          VALUES
            (${row.slug}, ${row.id}::uuid, ${row.version}, ${row.title},
             ${JSON.stringify(row.body_blocks)}::jsonb, ${row.effective_at}::timestamptz,
             ${now}::timestamptz, NULL)
          ON CONFLICT (slug) DO UPDATE SET
            page_id = EXCLUDED.page_id,
            version = EXCLUDED.version,
            title = EXCLUDED.title,
            body_blocks = EXCLUDED.body_blocks,
            effective_at = EXCLUDED.effective_at,
            published_at = EXCLUDED.published_at,
            withdrawn_at = NULL
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "legal.page.publish",
          outcome: "allowed",
          targetType: "legal_page",
          targetId: pageId,
          traceId: ctx.requestId,
          redactedDiff: { slug: row.slug, version: row.version },
        });
        return {
          id: pageId,
          slug: row.slug,
          version: row.version,
          status: "published",
        };
      });
    },

    async withdrawPage(ctx: AuthenticatedContext, slug: string) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertAdminOrOwner(
        grant.role,
        "LEGAL_FORBIDDEN",
        "Only Admin or Owner may withdraw legal pages.",
      );
      return deps.db.transaction(async (tx) => {
        await tx.execute(sql`
          UPDATE public_read.published_legal_pages
             SET withdrawn_at = ${now}::timestamptz
           WHERE slug = ${slug}
        `);
        await tx.execute(sql`
          UPDATE private_core.legal_pages
             SET status = 'withdrawn',
                 withdrawn_at = ${now}::timestamptz,
                 updated_at = ${now}::timestamptz
           WHERE slug = ${slug} AND status = 'published'
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "legal.page.withdraw",
          outcome: "allowed",
          targetType: "legal_page",
          targetId: slug,
          traceId: ctx.requestId,
          redactedDiff: { slug },
        });
        return { slug, status: "withdrawn" };
      });
    },
  };
}

export async function getPublishedLegalPage(
  publicDb: Pick<CmsDatabase, "execute">,
  slug: string,
  now: Date = new Date(),
) {
  if (!(LEGAL_PAGE_SLUGS as readonly string[]).includes(slug)) {
    return null;
  }
  const res = await publicDb.execute(sql`
    SELECT slug, page_id, version, title, body_blocks, effective_at, published_at
      FROM public_read.published_legal_pages
     WHERE slug = ${slug}
       AND withdrawn_at IS NULL
       AND effective_at <= ${now}::timestamptz
     LIMIT 1
  `);
  return (res.rows[0] as Record<string, unknown> | undefined) ?? null;
}

const intakeBuckets = new Map<string, { count: number; resetAt: number }>();

/**
 * Create-only public complaint intake (`PORT-04`).
 * Never reads, lists, enumerates, updates, or deletes `private_core.public_complaints`.
 */
export function createPublicComplaintIntake(deps: {
  db: Pick<CmsDatabase, "execute">;
}) {
  return {
    async submitComplaint(
      input: {
        category: string;
        targetArticleId?: string | null;
        reporterName: string;
        reporterContact: string;
        summary: string;
        attachmentQuarantineKey?: string | null;
      },
      clientKey: string,
    ): Promise<{ referenceCode: string; receivedAt: string }> {
      const nowMs = Date.now();
      const bucket = intakeBuckets.get(clientKey);
      if (bucket && bucket.resetAt > nowMs) {
        if (bucket.count >= 10) {
          throw new AuthHttpError(
            429,
            "RATE_LIMITED",
            "Too many complaint submissions; try again later.",
          );
        }
        bucket.count += 1;
      } else {
        intakeBuckets.set(clientKey, { count: 1, resetAt: nowMs + 60_000 });
      }

      if (
        !(COMPLAINT_CATEGORIES as readonly string[]).includes(input.category)
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_CATEGORY",
          "Invalid complaint category.",
        );
      }
      if (
        input.attachmentQuarantineKey !== undefined &&
        input.attachmentQuarantineKey !== null &&
        !QUARANTINE_KEY_RE.test(input.attachmentQuarantineKey)
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_ATTACHMENT_KEY",
          "Attachment must reference a quarantined object key.",
        );
      }

      const res = await deps.db.execute(sql`
        SELECT reference_code, received_at
          FROM private_core.submit_public_complaint(
            ${input.category}::text,
            ${input.targetArticleId ?? null}::uuid,
            ${input.reporterName}::text,
            ${input.reporterContact}::text,
            ${input.summary}::text,
            ${input.attachmentQuarantineKey ?? null}::text
          )
      `);
      const row = res.rows[0] as {
        reference_code: string;
        received_at: Date | string;
      };
      return {
        referenceCode: row.reference_code,
        receivedAt: new Date(row.received_at).toISOString(),
      };
    },
  };
}

export function createCaseManagementService(deps: { db: CmsDatabase }) {
  return {
    async assignComplaint(
      ctx: AuthenticatedContext,
      complaintId: string,
      assigneeUserId: string,
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertAdminOrOwner(
        grant.role,
        "CASE_ASSIGN_FORBIDDEN",
        "Only Admin or Owner may assign complaint cases.",
      );
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          UPDATE private_core.public_complaints
             SET assigned_to_user_id = ${assigneeUserId}::uuid,
                 status = CASE WHEN status = 'received' THEN 'assigned' ELSE status END,
                 updated_at = ${now}::timestamptz
           WHERE id = ${complaintId}::uuid
           RETURNING id, reference_code, status, assigned_to_user_id
        `);
        const row = res.rows[0];
        if (!row)
          throw new AuthHttpError(404, "NOT_FOUND", "Complaint not found.");
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "complaint.assign",
          outcome: "allowed",
          targetType: "complaint",
          targetId: complaintId,
          traceId: ctx.requestId,
          redactedDiff: { assignedToUserId: assigneeUserId },
        });
        return row;
      });
    },

    async readComplaint(ctx: AuthenticatedContext, complaintId: string) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      const res = await deps.db.execute(sql`
        SELECT id, reference_code, category, target_article_id, status,
               assigned_to_user_id, legal_hold, retention_until, draft_response,
               created_at, updated_at
          FROM private_core.public_complaints
         WHERE id = ${complaintId}::uuid
         LIMIT 1
      `);
      const row = res.rows[0] as
        { assigned_to_user_id?: string | null } | undefined;
      if (!row)
        throw new AuthHttpError(404, "NOT_FOUND", "Complaint not found.");
      if (row.assigned_to_user_id !== ctx.actor.id) {
        throw new AuthHttpError(
          403,
          "CASE_NOT_ASSIGNED",
          "Explicit case assignment is required for all roles.",
        );
      }
      return { ...row, viewerRole: grant.role };
    },

    async updateComplaint(
      ctx: AuthenticatedContext,
      complaintId: string,
      input: {
        draftResponse?: string;
        status?: "draft_response" | "resolved" | "archived";
        legalHold?: boolean;
        retentionUntil?: string | null;
      },
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          SELECT id, assigned_to_user_id, status
            FROM private_core.public_complaints
           WHERE id = ${complaintId}::uuid
           FOR UPDATE
        `);
        const row = res.rows[0] as
          | { id: string; assigned_to_user_id: string | null; status: string }
          | undefined;
        if (!row)
          throw new AuthHttpError(404, "NOT_FOUND", "Complaint not found.");
        if (row.assigned_to_user_id !== ctx.actor.id) {
          throw new AuthHttpError(
            403,
            "CASE_NOT_ASSIGNED",
            "Explicit case assignment is required.",
          );
        }

        const isFinalAction =
          input.status === "resolved" ||
          input.status === "archived" ||
          input.legalHold !== undefined ||
          input.retentionUntil !== undefined;
        if (isFinalAction && grant.role === "staff") {
          throw new AuthHttpError(
            403,
            "STAFF_DRAFT_ONLY",
            "Assigned Staff may draft complaint responses only.",
          );
        }

        const nextStatus =
          input.status ??
          (input.draftResponse !== undefined ? "draft_response" : row.status);
        const updated = await tx.execute(sql`
          UPDATE private_core.public_complaints
             SET draft_response = COALESCE(${input.draftResponse ?? null}::text, draft_response),
                 status = ${nextStatus}::text,
                 legal_hold = COALESCE(${input.legalHold ?? null}::boolean, legal_hold),
                 retention_until = COALESCE(${input.retentionUntil ?? null}::timestamptz, retention_until),
                 updated_at = ${now}::timestamptz
           WHERE id = ${complaintId}::uuid
           RETURNING id, reference_code, status, legal_hold, retention_until, updated_at
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "complaint.update",
          outcome: "allowed",
          targetType: "complaint",
          targetId: complaintId,
          traceId: ctx.requestId,
          redactedDiff: { status: nextStatus },
        });
        return updated.rows[0];
      });
    },

    async createPrivacyRequest(
      ctx: AuthenticatedContext,
      input: {
        requestType: string;
        subjectName: string;
        subjectContact: string;
        details: string;
        assignedToUserId?: string;
      },
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertAdminOrOwner(
        grant.role,
        "PRIVACY_ROLE_FORBIDDEN",
        "Privacy requests are restricted to designated Owner or Admin.",
      );
      if (
        !(PRIVACY_REQUEST_TYPES as readonly string[]).includes(
          input.requestType,
        )
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_PRIVACY_TYPE",
          "Invalid privacy request type.",
        );
      }
      const refCode = `PRV-${crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
      return deps.db.transaction(async (tx) => {
        const ins = await tx.execute(sql`
          INSERT INTO private_core.privacy_requests
            (reference_code, request_type, subject_name, subject_contact, details,
             status, assigned_to_user_id, created_by_user_id, created_at, updated_at)
          VALUES
            (${refCode}, ${input.requestType}, ${input.subjectName.trim()},
             ${input.subjectContact.trim()}, ${input.details.trim()},
             ${input.assignedToUserId ? "assigned" : "received"},
             ${input.assignedToUserId ?? null}::uuid, ${ctx.actor.id}::uuid,
             ${now}::timestamptz, ${now}::timestamptz)
          RETURNING id, reference_code, request_type, status, assigned_to_user_id, created_at
        `);
        const row = ins.rows[0] as Record<string, unknown>;
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "privacy.request.create",
          outcome: "allowed",
          targetType: "privacy_request",
          targetId: String(row.id),
          traceId: ctx.requestId,
          redactedDiff: { requestType: input.requestType },
        });
        return row;
      });
    },

    async handlePrivacyRequest(
      ctx: AuthenticatedContext,
      requestId: string,
      input: {
        status?: "in_review" | "approved" | "rejected" | "completed";
        resolutionNote?: string;
        legalHold?: boolean;
        retentionUntil?: string | null;
      },
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertAdminOrOwner(
        grant.role,
        "PRIVACY_ROLE_FORBIDDEN",
        "Privacy requests are restricted to designated Owner or Admin.",
      );
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          SELECT id, assigned_to_user_id, status
            FROM private_core.privacy_requests
           WHERE id = ${requestId}::uuid
           FOR UPDATE
        `);
        const row = res.rows[0] as
          | { id: string; assigned_to_user_id: string | null; status: string }
          | undefined;
        if (!row)
          throw new AuthHttpError(
            404,
            "NOT_FOUND",
            "Privacy request not found.",
          );
        if (row.assigned_to_user_id !== ctx.actor.id) {
          throw new AuthHttpError(
            403,
            "PRIVACY_NOT_ASSIGNED",
            "Explicit assignment to designated Owner or Admin is required.",
          );
        }
        const nextStatus = input.status ?? row.status;
        const updated = await tx.execute(sql`
          UPDATE private_core.privacy_requests
             SET status = ${nextStatus}::text,
                 resolution_note = COALESCE(${input.resolutionNote ?? null}::text, resolution_note),
                 legal_hold = COALESCE(${input.legalHold ?? null}::boolean, legal_hold),
                 retention_until = COALESCE(${input.retentionUntil ?? null}::timestamptz, retention_until),
                 handled_by_user_id = ${ctx.actor.id}::uuid,
                 updated_at = ${now}::timestamptz
           WHERE id = ${requestId}::uuid
           RETURNING id, reference_code, status, legal_hold, retention_until, updated_at
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "privacy.request.update",
          outcome: "allowed",
          targetType: "privacy_request",
          targetId: requestId,
          traceId: ctx.requestId,
          redactedDiff: { status: nextStatus },
        });
        return updated.rows[0];
      });
    },
  };
}
