import "server-only";

import {
  boolean,
  index,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const studio = pgSchema("private_core");

/**
 * WF-03 exact-revision approval records. Append-only: supersession is computed
 * (`revision_id != articles.working_revision_id`), never stored or marked.
 */
export const approvals = studio.table(
  "approvals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    articleId: uuid("article_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    sealedDigest: text("sealed_digest").notNull(),
    policyVersion: text("policy_version").notNull(),
    stage: text("stage").notNull(),
    approverUserId: uuid("approver_user_id").notNull(),
    grantId: uuid("grant_id").notNull(),
    decision: text("decision").notNull().default("approved"),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    factsVerified: boolean("facts_verified").notNull().default(false),
  },
  (table) => [
    uniqueIndex("approvals_revision_stage_approver_uq").on(
      table.articleId,
      table.revisionId,
      table.stage,
      table.approverUserId,
    ),
    index("approvals_revision_idx").on(table.revisionId),
    index("approvals_article_decided_idx").on(table.articleId, table.decidedAt),
  ],
);
