import "server-only";

import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as authSchema from "./schema/auth.js";
import * as articleSchema from "./schema/articles.js";
import * as approvalSchema from "./schema/approvals.js";
import * as m04PublicationSchema from "./schema/m04-publication.js";
import * as workflowSchema from "./schema/workflow.js";
import * as assignmentsReviewsSchema from "./schema/m04-assignments-reviews.js";
import * as taxonomySchema from "./schema/taxonomy.js";
import * as mediaSchema from "./schema/media.js";
import * as m07PublicationSchema from "./schema/m07-publication.js";

export * from "./schema/auth.js";
export * from "./schema/articles.js";
export * from "./schema/approvals.js";
export * from "./schema/m04-publication.js";
export * from "./schema/workflow.js";
export * from "./schema/m04-assignments-reviews.js";
export * from "./schema/taxonomy.js";
export * from "./schema/media.js";
export * from "./schema/m07-publication.js";
export * from "./m01-migrations.js";
export * from "./m03-migrations.js";
export * from "./m04-migrations.js";
export * from "./m04-approval-migrations.js";
export * from "./m04-approval-uniqueness-migration.js";
export * from "./m04-schedules-migration.js";
export * from "./m04-publication-migrations.js";
export * from "./m05-media-migration.js";
export * from "./m06-migrations.js";
export * from "./m06-seal-migration.js";
export * from "./m07-migrations.js";
export * from "./b4-00-migrations.js";
export * from "./b4-m08m09-migrations.js";
export * from "./b5-m10m12-migrations.js";
export * from "./migration-chain.js";

export const cmsSchema = {
  ...authSchema,
  ...articleSchema,
  ...approvalSchema,
  ...m04PublicationSchema,
  ...workflowSchema,
  ...assignmentsReviewsSchema,
  ...taxonomySchema,
  ...mediaSchema,
  ...m07PublicationSchema,
};

export type CmsDatabase = NodePgDatabase<typeof cmsSchema>;

export function createServerDatabasePool(connectionString: string) {
  const pool = new Pool({
    connectionString,
    max: 4,
    application_name: "ibb-foundation",
  });

  return { db: drizzle(pool, { schema: cmsSchema }), pool };
}

export interface AuditEventInput {
  actorUserId: string | null;
  actorActiveGrantId: string | null;
  actorActiveRole: string | null;
  action: string;
  targetType: string;
  targetId: string;
  outcome: "allowed" | "denied" | "error";
  traceId: string;
  redactedDiff: Record<string, unknown>;
}

export async function recordAuthAuditEvent(
  executor: Pick<CmsDatabase, "execute">,
  event: AuditEventInput,
): Promise<void> {
  const diffJson = JSON.stringify(event.redactedDiff);
  await executor.execute(
    sql`SELECT audit.record_auth_event(
      ${event.actorUserId}::uuid,
      ${event.actorActiveGrantId}::uuid,
      ${event.actorActiveRole}::text,
      ${event.action}::text,
      ${event.targetType}::text,
      ${event.targetId}::text,
      ${event.outcome}::text,
      ${event.traceId}::text,
      ${diffJson}::jsonb
    )`,
  );
}
