import "server-only";

import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  recordWorkflowAudit,
  revalidateWorkflowGrant,
} from "./workflow-assignments.js";

export const ALLOWED_SETTING_KEYS = [
  "site.title",
  "site.tagline",
  "branding.preset",
  "feature.search_suggest",
  "feature.ads_enabled",
  "feature.complaints_enabled",
  "maintenance.cms_readonly",
] as const;

export const ALLOWED_BRANDING_PRESETS = [
  "default",
  "high-contrast",
  "warm-editorial",
] as const;

export function createOpsSettingsService(deps: { db: CmsDatabase }) {
  return {
    async setSetting(ctx: AuthenticatedContext, key: string, value: unknown) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      if (grant.role !== "owner" && grant.role !== "admin") {
        throw new AuthHttpError(
          403,
          "OPS_FORBIDDEN",
          "Only Owner or Admin may update system settings.",
        );
      }
      if (!(ALLOWED_SETTING_KEYS as readonly string[]).includes(key)) {
        throw new AuthHttpError(
          422,
          "UNKNOWN_SETTING_KEY",
          "Unknown setting key.",
        );
      }
      if (
        key === "branding.preset" &&
        (typeof value !== "string" ||
          !(ALLOWED_BRANDING_PRESETS as readonly string[]).includes(value))
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_BRANDING_PRESET",
          "Invalid branding preset.",
        );
      }
      if (
        (key === "site.title" || key === "site.tagline") &&
        (typeof value !== "string" ||
          value.trim().length === 0 ||
          value.length > 160)
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_SETTING_VALUE",
          "Non-empty string (<= 160 chars) required.",
        );
      }
      if (
        (key.startsWith("feature.") || key === "maintenance.cms_readonly") &&
        typeof value !== "boolean"
      ) {
        throw new AuthHttpError(
          422,
          "INVALID_SETTING_VALUE",
          "Boolean value required.",
        );
      }

      return deps.db.transaction(async (tx) => {
        await tx.execute(sql`
          INSERT INTO private_core.system_settings (setting_key, value_json, updated_by, updated_at)
          VALUES (${key}, ${JSON.stringify(value)}::jsonb, ${ctx.actor.id}::uuid, ${now}::timestamptz)
          ON CONFLICT (setting_key) DO UPDATE SET
            value_json = EXCLUDED.value_json,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at
        `);

        // Maintenance lock stays CMS-only and never disables public portal config.
        if (key !== "maintenance.cms_readonly") {
          await tx.execute(sql`
            INSERT INTO public_read.public_site_config (config_key, value_json, updated_at)
            VALUES (${key}, ${JSON.stringify(value)}::jsonb, ${now}::timestamptz)
            ON CONFLICT (config_key) DO UPDATE SET
              value_json = EXCLUDED.value_json,
              updated_at = EXCLUDED.updated_at
          `);
        }

        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "ops.setting.update",
          outcome: "allowed",
          targetType: "system_setting",
          targetId: key,
          traceId: ctx.requestId,
          redactedDiff: { key },
        });
        return { key, value };
      });
    },

    async isCmsMaintenanceReadonly(): Promise<boolean> {
      const res = await deps.db.execute(sql`
        SELECT value_json
          FROM private_core.system_settings
         WHERE setting_key = 'maintenance.cms_readonly'
         LIMIT 1
      `);
      const row = res.rows[0] as { value_json?: unknown } | undefined;
      return row?.value_json === true;
    },

    async enqueueNotification(
      ctx: AuthenticatedContext,
      input: {
        recipientUserId: string;
        channel: "in_app" | "email";
        eventType: string;
        payload: Record<string, unknown>;
      },
    ) {
      const now = ctx.now ?? new Date();
      const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
      if (grant.role !== "owner" && grant.role !== "admin") {
        throw new AuthHttpError(
          403,
          "OPS_NOTIFICATION_FORBIDDEN",
          "Active Owner or Admin grant required to enqueue notifications.",
        );
      }
      return deps.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          INSERT INTO private_core.staff_notifications
            (recipient_user_id, channel, event_type, payload, status)
          VALUES
            (${input.recipientUserId}::uuid, ${input.channel}, ${input.eventType},
             ${JSON.stringify(input.payload)}::jsonb, 'queued')
          RETURNING id, channel, event_type, status, created_at
        `);
        const row = res.rows[0] as { id: string };
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "ops.notification.enqueue",
          outcome: "allowed",
          targetType: "staff_notification",
          targetId: row.id,
          traceId: ctx.requestId,
          redactedDiff: { channel: input.channel, eventType: input.eventType },
        });
        return res.rows[0];
      });
    },
  };
}

export async function getPublicSiteConfig(
  publicDb: Pick<CmsDatabase, "execute">,
): Promise<Record<string, unknown>> {
  const res = await publicDb.execute(sql`
    SELECT config_key, value_json
      FROM public_read.public_site_config
  `);
  const out: Record<string, unknown> = {};
  for (const row of res.rows as Array<{
    config_key: string;
    value_json: unknown;
  }>) {
    out[row.config_key] = row.value_json;
  }
  return out;
}

export async function recordConsentPageView(
  analyticsDb: Pick<CmsDatabase, "execute">,
  path: string,
  hasConsent: boolean,
): Promise<boolean> {
  const res = await analyticsDb.execute(sql`
    SELECT analytics.record_consent_page_view(${path}::text, ${hasConsent}::boolean) AS recorded
  `);
  return Boolean((res.rows[0] as { recorded?: boolean } | undefined)?.recorded);
}

export async function getRedactedIntegrationHealth(deps: {
  cmsDb: Pick<CmsDatabase, "execute">;
  publicDb: Pick<CmsDatabase, "execute">;
}) {
  let cmsOk: boolean;
  let publicOk: boolean;
  try {
    await deps.cmsDb.execute(sql`SELECT 1`);
    cmsOk = true;
  } catch {
    cmsOk = false;
  }
  try {
    await deps.publicDb.execute(sql`SELECT 1`);
    publicOk = true;
  } catch {
    publicOk = false;
  }
  return {
    ok: cmsOk && publicOk,
    cmsDb: cmsOk ? "up" : "down",
    publicDb: publicOk ? "up" : "down",
  };
}
