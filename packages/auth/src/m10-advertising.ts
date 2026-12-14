import "server-only";

import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  recordWorkflowAudit,
  revalidateWorkflowGrant,
} from "./workflow-assignments.js";

export const AD_SLOTS = [
  "header-banner",
  "sidebar-top",
  "in-article",
  "footer-banner",
] as const;

const MEDIA_REF_RE = /^variants\/[a-z0-9/_.-]{1,180}$/;

function assertSafeHttpsDestination(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AuthHttpError(
      422,
      "UNSAFE_AD_DESTINATION",
      "Invalid destination URL.",
    );
  }
  if (parsed.protocol !== "https:") {
    throw new AuthHttpError(
      422,
      "UNSAFE_AD_DESTINATION",
      "Ad destination must use HTTPS.",
    );
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes("<script") || lower.includes("javascript:")) {
    throw new AuthHttpError(
      422,
      "UNSAFE_AD_DESTINATION",
      "Prohibited script in URL.",
    );
  }
  return parsed.toString();
}

function assertCommercialAccess(grant: {
  role: string;
  scopeType: string;
}): void {
  if (
    grant.role !== "owner" &&
    grant.role !== "admin" &&
    !(grant.role === "staff" && grant.scopeType === "commercial")
  ) {
    throw new AuthHttpError(
      403,
      "COMMERCIAL_ACCESS_FORBIDDEN",
      "Explicit commercial assignment or Admin/Owner grant required.",
    );
  }
}

export function createAdvertisingService(deps: { db: CmsDatabase }) {
  return {
    async createAdvertiser(
      ctx: AuthenticatedContext,
      input: { name: string; contactInfo: string },
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertCommercialAccess(grant);

      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          INSERT INTO private_core.ad_advertisers (name, contact_info, created_by)
          VALUES (${input.name.trim()}, ${input.contactInfo.trim()}, ${ctx.actor.id}::uuid)
          RETURNING id, name, status, created_at
        `);
        const row = res.rows[0] as Record<string, unknown>;
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "ad.advertiser.create",
          outcome: "allowed",
          targetType: "ad_advertiser",
          targetId: String(row.id),
          traceId: ctx.requestId,
          redactedDiff: { name: input.name.trim() },
        });
        return row;
      });
    },

    async createCampaign(
      ctx: AuthenticatedContext,
      input: {
        advertiserId: string;
        slotKey: string;
        title: string;
        destinationUrl: string;
        mediaRef: string;
        disclosureLabel?: string;
        startsAt: string;
        endsAt: string;
      },
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertCommercialAccess(grant);

      if (!(AD_SLOTS as readonly string[]).includes(input.slotKey)) {
        throw new AuthHttpError(422, "INVALID_AD_SLOT", "Invalid ad slot key.");
      }
      const safeUrl = assertSafeHttpsDestination(input.destinationUrl);
      if (!MEDIA_REF_RE.test(input.mediaRef)) {
        throw new AuthHttpError(
          422,
          "INVALID_AD_MEDIA",
          "Ad media must reference a processed variant.",
        );
      }
      const startsAt = new Date(input.startsAt);
      const endsAt = new Date(input.endsAt);
      if (
        Number.isNaN(startsAt.getTime()) ||
        Number.isNaN(endsAt.getTime()) ||
        endsAt.getTime() <= startsAt.getTime()
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_CAMPAIGN_WINDOW",
          "Invalid campaign dates.",
        );
      }

      const disclosure = (input.disclosureLabel ?? "Bersponsor").trim();
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          INSERT INTO private_core.ad_campaigns
            (advertiser_id, slot_key, title, destination_url, media_ref,
             disclosure_label, status, starts_at, ends_at, created_by)
          VALUES
            (${input.advertiserId}::uuid, ${input.slotKey}, ${input.title.trim()},
             ${safeUrl}, ${input.mediaRef}, ${disclosure}, 'pending_approval',
             ${startsAt}::timestamptz, ${endsAt}::timestamptz, ${ctx.actor.id}::uuid)
          RETURNING id, slot_key, title, status, disclosure_label, starts_at, ends_at
        `);
        const row = res.rows[0] as Record<string, unknown>;
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "ad.campaign.create",
          outcome: "allowed",
          targetType: "ad_campaign",
          targetId: String(row.id),
          traceId: ctx.requestId,
          redactedDiff: { slotKey: input.slotKey },
        });
        return row;
      });
    },

    async approveCommercial(ctx: AuthenticatedContext, campaignId: string) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      if (grant.role !== "owner") {
        throw new AuthHttpError(
          403,
          "COMMERCIAL_APPROVER_REQUIRED",
          "Commercial approval requires Owner authority.",
        );
      }
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          SELECT id, created_by, editorial_approved_by
            FROM private_core.ad_campaigns
           WHERE id = ${campaignId}::uuid
           FOR UPDATE
        `);
        const row = res.rows[0] as
          | {
              id: string;
              created_by: string;
              editorial_approved_by: string | null;
            }
          | undefined;
        if (!row)
          throw new AuthHttpError(404, "NOT_FOUND", "Campaign not found.");
        if (
          row.created_by === ctx.actor.id ||
          row.editorial_approved_by === ctx.actor.id
        ) {
          throw new AuthHttpError(
            403,
            "SELF_APPROVAL_FORBIDDEN",
            "Commercial approver must be distinct from creator and editorial approver.",
          );
        }
        await tx.execute(sql`
          UPDATE private_core.ad_campaigns
             SET commercial_approved_by = ${ctx.actor.id}::uuid,
                 commercial_approved_at = ${now}::timestamptz,
                 updated_at = ${now}::timestamptz
           WHERE id = ${campaignId}::uuid
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "ad.campaign.approve_commercial",
          outcome: "allowed",
          targetType: "ad_campaign",
          targetId: campaignId,
          traceId: ctx.requestId,
          redactedDiff: {},
        });
        return { id: campaignId, commercialApprovedBy: ctx.actor.id };
      });
    },

    async approveEditorialSafety(
      ctx: AuthenticatedContext,
      campaignId: string,
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      if (grant.role !== "admin") {
        throw new AuthHttpError(
          403,
          "EDITORIAL_SAFETY_APPROVER_REQUIRED",
          "Editorial safety approval requires independent Admin authority.",
        );
      }
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          SELECT id, created_by, commercial_approved_by
            FROM private_core.ad_campaigns
           WHERE id = ${campaignId}::uuid
           FOR UPDATE
        `);
        const row = res.rows[0] as
          | {
              id: string;
              created_by: string;
              commercial_approved_by: string | null;
            }
          | undefined;
        if (!row)
          throw new AuthHttpError(404, "NOT_FOUND", "Campaign not found.");
        if (
          row.created_by === ctx.actor.id ||
          row.commercial_approved_by === ctx.actor.id
        ) {
          throw new AuthHttpError(
            403,
            "SELF_APPROVAL_FORBIDDEN",
            "Editorial safety approver must be distinct from creator and commercial approver.",
          );
        }
        await tx.execute(sql`
          UPDATE private_core.ad_campaigns
             SET editorial_approved_by = ${ctx.actor.id}::uuid,
                 editorial_approved_at = ${now}::timestamptz,
                 updated_at = ${now}::timestamptz
           WHERE id = ${campaignId}::uuid
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "ad.campaign.approve_editorial",
          outcome: "allowed",
          targetType: "ad_campaign",
          targetId: campaignId,
          traceId: ctx.requestId,
          redactedDiff: {},
        });
        return { id: campaignId, editorialApprovedBy: ctx.actor.id };
      });
    },

    async activateCampaign(ctx: AuthenticatedContext, campaignId: string) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      if (grant.role !== "owner" && grant.role !== "admin") {
        throw new AuthHttpError(
          403,
          "AD_ACTIVATE_FORBIDDEN",
          "Only Owner or Admin may activate approved campaigns.",
        );
      }
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          SELECT id, slot_key, title, destination_url, media_ref, disclosure_label,
                 starts_at, ends_at, commercial_approved_by, editorial_approved_by
            FROM private_core.ad_campaigns
           WHERE id = ${campaignId}::uuid
           FOR UPDATE
        `);
        const row = res.rows[0] as
          | {
              id: string;
              slot_key: string;
              title: string;
              destination_url: string;
              media_ref: string;
              disclosure_label: string;
              starts_at: Date;
              ends_at: Date;
              commercial_approved_by: string | null;
              editorial_approved_by: string | null;
            }
          | undefined;
        if (!row)
          throw new AuthHttpError(404, "NOT_FOUND", "Campaign not found.");
        if (!row.commercial_approved_by || !row.editorial_approved_by) {
          throw new AuthHttpError(
            409,
            "DUAL_APPROVAL_REQUIRED",
            "Campaign requires both independent commercial and editorial safety approvals.",
          );
        }
        await tx.execute(sql`
          UPDATE private_core.ad_campaigns
             SET status = 'active', updated_at = ${now}::timestamptz
           WHERE id = ${campaignId}::uuid
        `);
        await tx.execute(sql`
          INSERT INTO public_read.published_ad_slots
            (slot_key, campaign_id, title, destination_url, media_ref,
             disclosure_label, starts_at, ends_at, is_paused, updated_at)
          VALUES
            (${row.slot_key}, ${row.id}::uuid, ${row.title}, ${row.destination_url},
             ${row.media_ref}, ${row.disclosure_label}, ${row.starts_at}::timestamptz,
             ${row.ends_at}::timestamptz, false, ${now}::timestamptz)
          ON CONFLICT (slot_key) DO UPDATE SET
            campaign_id = EXCLUDED.campaign_id,
            title = EXCLUDED.title,
            destination_url = EXCLUDED.destination_url,
            media_ref = EXCLUDED.media_ref,
            disclosure_label = EXCLUDED.disclosure_label,
            starts_at = EXCLUDED.starts_at,
            ends_at = EXCLUDED.ends_at,
            is_paused = false,
            updated_at = EXCLUDED.updated_at
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "ad.campaign.activate",
          outcome: "allowed",
          targetType: "ad_campaign",
          targetId: campaignId,
          traceId: ctx.requestId,
          redactedDiff: { slotKey: row.slot_key },
        });
        return { id: campaignId, slotKey: row.slot_key, status: "active" };
      });
    },

    async pauseCampaign(ctx: AuthenticatedContext, campaignId: string) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      assertCommercialAccess(grant);
      return deps.db.transaction(async (tx) => {
        const updated = await tx.execute(sql`
          UPDATE private_core.ad_campaigns
             SET status = 'paused', updated_at = ${now}::timestamptz
           WHERE id = ${campaignId}::uuid
           RETURNING id
        `);
        if (updated.rows.length === 0) {
          throw new AuthHttpError(
            404,
            "AD_CAMPAIGN_NOT_FOUND",
            "Ad campaign not found.",
          );
        }
        await tx.execute(sql`
          UPDATE public_read.published_ad_slots
             SET is_paused = true, updated_at = ${now}::timestamptz
           WHERE campaign_id = ${campaignId}::uuid
        `);
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "ad.campaign.pause",
          outcome: "allowed",
          targetType: "ad_campaign",
          targetId: campaignId,
          traceId: ctx.requestId,
          redactedDiff: { status: "paused" },
        });
        return { id: campaignId, status: "paused" };
      });
    },
  };
}

export async function getActiveAdSlot(
  publicDb: Pick<CmsDatabase, "execute">,
  slotKey: string,
  now: Date = new Date(),
) {
  if (!(AD_SLOTS as readonly string[]).includes(slotKey)) return null;
  const res = await publicDb.execute(sql`
    SELECT slot_key, campaign_id, title, destination_url, media_ref,
           disclosure_label, starts_at, ends_at
      FROM public_read.published_ad_slots
     WHERE slot_key = ${slotKey}
       AND is_paused = false
       AND starts_at <= ${now}::timestamptz
       AND ends_at > ${now}::timestamptz
     LIMIT 1
  `);
  return (res.rows[0] as Record<string, unknown> | undefined) ?? null;
}

export async function recordAdAggregateEvent(
  analyticsDb: Pick<CmsDatabase, "execute">,
  campaignId: string,
  eventKind: "impression" | "click",
): Promise<void> {
  await analyticsDb.execute(sql`
    SELECT analytics.record_ad_event(${campaignId}::uuid, ${eventKind}::text)
  `);
}
