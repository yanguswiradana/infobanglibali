import "server-only";

import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const studio = pgSchema("private_core");

export const publicationSchedules = studio.table(
  "publication_schedules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    articleId: uuid("article_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    sealedDigest: text("sealed_digest").notNull(),
    requesterUserId: uuid("requester_user_id").notNull(),
    grantId: uuid("grant_id").notNull(),
    policyVersion: text("policy_version").notNull(),
    runAt: timestamp("run_at", { withTimezone: true }).notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    state: text("state").notNull().default("active"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("publication_schedules_one_active_per_article_idx")
      .on(table.articleId)
      .where(sql`state = 'active'`),
    index("publication_schedules_due_idx")
      .on(table.runAt, table.id)
      .where(sql`state = 'active'`),
    index("publication_schedules_article_idx").on(
      table.articleId,
      table.createdAt,
    ),
    check(
      "publication_schedules_state_chk",
      sql`state IN ('active', 'cancelled', 'executed', 'blocked', 'failed')`,
    ),
  ],
);

export const emergencyControls = studio.table(
  "emergency_controls",
  {
    scopeKey: text("scope_key").primaryKey(),
    frozen: boolean("frozen").notNull().default(true),
    freezeEpoch: bigint("freeze_epoch", { mode: "number" })
      .notNull()
      .default(0),
    frozenByUserId: uuid("frozen_by_user_id"),
    frozenAt: timestamp("frozen_at", { withTimezone: true }),
    reason: text("reason").notNull().default(""),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    check(
      "emergency_controls_scope_key_chk",
      sql`scope_key = 'org' OR scope_key ~ '^desk:[a-z0-9-]+$'`,
    ),
    check(
      "emergency_controls_frozen_metadata_chk",
      sql`frozen = false OR (frozen_by_user_id IS NOT NULL AND frozen_at IS NOT NULL)`,
    ),
  ],
);

export const emergencyUnfreezeApprovals = studio.table(
  "emergency_unfreeze_approvals",
  {
    scopeKey: text("scope_key").notNull(),
    freezeEpoch: bigint("freeze_epoch", { mode: "number" }).notNull(),
    approverUserId: uuid("approver_user_id").notNull(),
    approverRole: text("approver_role").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("emergency_unfreeze_approvals_pk").on(
      table.scopeKey,
      table.freezeEpoch,
      table.approverUserId,
    ),
    index("emergency_unfreeze_approvals_epoch_idx").on(
      table.scopeKey,
      table.freezeEpoch,
    ),
    check(
      "emergency_unfreeze_approvals_role_chk",
      sql`approver_role IN ('owner', 'admin')`,
    ),
  ],
);
