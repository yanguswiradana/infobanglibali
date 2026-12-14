import "server-only";

import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import {
  compareRenderedPublicSnapshot,
  type IntegritySqlExecutor,
  type RenderedSnapshotInput,
} from "./render-comparator.js";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  recordWorkflowAudit,
  revalidateWorkflowGrant,
} from "./workflow-assignments.js";

export interface MonitorTargetCheck {
  targetUrl: string;
  snapshot: RenderedSnapshotInput;
}

export function createExternalMonitorService(deps: {
  integrityDb: IntegritySqlExecutor;
}) {
  return {
    async runMonitorCycle(targets: MonitorTargetCheck[]) {
      const startedAt = Date.now();
      const alerts: Array<{
        targetUrl: string;
        code: string;
        incidentId: string;
        mismatches: string[];
      }> = [];

      for (const target of targets) {
        const res = await compareRenderedPublicSnapshot({
          integrityDb: deps.integrityDb,
          targetUrl: target.targetUrl,
          snapshot: target.snapshot,
        });
        if (!res.ok) {
          alerts.push({
            targetUrl: target.targetUrl,
            code: res.code,
            incidentId: res.incidentId,
            mismatches: res.mismatches,
          });
        }
      }

      const latencyMs = Date.now() - startedAt;
      const status = alerts.length > 0 ? "alert" : "ok";
      const runRes = await deps.integrityDb.execute(sql`
        SELECT ops.record_monitor_run(
          ${targets.length}::integer,
          ${alerts.length}::integer,
          ${latencyMs}::integer,
          0::integer,
          ${status}::text,
          ${JSON.stringify({ checked: targets.length, alerts: alerts.length })}::jsonb
        ) AS run_id
      `);
      const runId = String((runRes.rows[0] as { run_id: string }).run_id);

      const emittedAlertIds: string[] = [];
      for (const alert of alerts) {
        const aRes = await deps.integrityDb.execute(sql`
          SELECT ops.emit_integrity_alert(
            ${runId}::uuid,
            ${alert.targetUrl}::text,
            'critical'::text,
            ${alert.code}::text,
            ${`comparator_incident:${alert.incidentId}`}::text
          ) AS alert_id
        `);
        emittedAlertIds.push(
          String((aRes.rows[0] as { alert_id: string }).alert_id),
        );
      }

      return {
        runId,
        status,
        targetsChecked: targets.length,
        mismatchesFound: alerts.length,
        detectionLatencyMs: latencyMs,
        alertIds: emittedAlertIds,
      };
    },
  };
}

export async function acknowledgeAndRestoreMonitorAlert(
  cmsDb: CmsDatabase,
  ctx: AuthenticatedContext,
  input: { alertId: string; restoredRevisionId: string },
) {
  const now = ctx.now ?? new Date();
  const grant = await revalidateWorkflowGrant(cmsDb, ctx, now);
  if (grant.role !== "owner" && grant.role !== "admin") {
    throw new AuthHttpError(
      403,
      "MONITOR_RESTORE_FORBIDDEN",
      "Only Owner or Admin may acknowledge alerts and restore revisions.",
    );
  }
  return cmsDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT ops.resolve_integrity_alert(
        ${input.alertId}::uuid,
        ${ctx.actor.id}::uuid,
        ${input.restoredRevisionId}::uuid
      )
    `);
    await recordWorkflowAudit(tx, {
      actorUserId: ctx.actor.id,
      actorActiveGrantId: grant.id,
      actorActiveRole: grant.role,
      action: "integrity.alert.resolve",
      outcome: "allowed",
      targetType: "integrity_alert",
      targetId: input.alertId,
      traceId: ctx.requestId,
      redactedDiff: { restoredRevisionId: input.restoredRevisionId },
    });
    return {
      alertId: input.alertId,
      restoredRevisionId: input.restoredRevisionId,
    };
  });
}
