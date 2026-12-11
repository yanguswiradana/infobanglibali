import "server-only";

import {
  bigint,
  index,
  pgSchema,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const studio = pgSchema("private_core");

/**
 * M04 Lane A assignment persistence. Assignment validity is defined by the
 * service as `state = 'open'` plus a live assignee grant; the DB only
 * whitelists the stored state values.
 */
export const assignments = studio.table(
  "assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    articleId: uuid("article_id").notNull(),
    assigneeUserId: uuid("assignee_user_id").notNull(),
    assignerUserId: uuid("assigner_user_id").notNull(),
    deadline: timestamp("deadline", { withTimezone: true }),
    priority: text("priority").notNull().default("normal"),
    state: text("state").notNull().default("open"),
    brief: text("brief").notNull().default(""),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("assignments_article_id_idx").on(table.articleId),
    index("assignments_assignee_state_idx").on(
      table.assigneeUserId,
      table.state,
    ),
  ],
);

/**
 * Append-only review decisions. `decision` matches the 006 CHECK; the service
 * binds every review to the exact revision it reviewed.
 */
export const reviews = studio.table(
  "reviews",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    articleId: uuid("article_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    reviewerUserId: uuid("reviewer_user_id").notNull(),
    decision: text("decision").notNull(),
    body: text("body").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("reviews_article_time_idx").on(table.articleId, table.createdAt),
    index("reviews_revision_idx").on(table.revisionId),
  ],
);
