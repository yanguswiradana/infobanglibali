import "server-only";

import {
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const core = pgSchema("private_core");

export const publicationEvents = core.table(
  "publication_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    articleId: uuid("article_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    sealedDigest: text("sealed_digest").notNull(),
    fromState: text("from_state").notNull(),
    toState: text("to_state").notNull(),
    actorUserId: uuid("actor_user_id").notNull(),
    grantId: uuid("grant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("publication_events_article_created_idx").on(
      table.articleId,
      table.createdAt,
    ),
  ],
);

export const corrections = core.table(
  "corrections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    articleId: uuid("article_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    supersedesRevisionId: uuid("supersedes_revision_id").notNull(),
    reason: text("reason").notNull(),
    noticeText: text("notice_text").notNull(),
    actorUserId: uuid("actor_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("corrections_article_created_idx").on(
      table.articleId,
      table.createdAt,
    ),
  ],
);

export const withdrawals = core.table(
  "withdrawals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    articleId: uuid("article_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    reason: text("reason").notNull(),
    noticeText: text("notice_text").notNull(),
    actorUserId: uuid("actor_user_id").notNull(),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("withdrawals_article_created_idx").on(
      table.articleId,
      table.withdrawnAt,
    ),
  ],
);

export const syntheticProjection = core.table("synthetic_projection", {
  articleId: uuid("article_id").primaryKey(),
  revisionId: uuid("revision_id").notNull(),
  sealedDigest: text("sealed_digest").notNull(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const outbox = core.table(
  "outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    aggregateType: text("aggregate_type").notNull(),
    aggregateId: text("aggregate_id").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    claimedBy: text("claimed_by"),
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("outbox_claim_idx").on(table.claimedUntil, table.createdAt),
  ],
);
