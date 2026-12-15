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

const projection = pgSchema("public_read");
const core = pgSchema("private_core");

export const publishedArticles = projection.table("published_articles", {
  articleId: uuid("article_id").primaryKey(),
  revisionId: uuid("revision_id").notNull(),
  revisionNo: integer("revision_no").notNull(),
  sealedDigest: text("sealed_digest").notNull(),
  payloadDigest: text("payload_digest"),
  payloadPolicyVersion: text("payload_policy_version"),
  payloadCanonical: text("payload_canonical"),
  payload: jsonb("payload").notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
});

export const publishedMedia = projection.table(
  "published_media",
  {
    articleId: uuid("article_id").notNull(),
    assetId: uuid("asset_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    assetVersion: integer("asset_version").notNull(),
    variantChecksum: text("variant_checksum").notNull(),
    license: text("license").notNull(),
    credit: text("credit").notNull(),
    altText: text("alt_text").notNull(),
  },
  (table) => [index("published_media_article_idx").on(table.articleId)],
);

export const homepageSections = projection.table("homepage_sections", {
  sectionKey: text("section_key").primaryKey(),
  title: text("title").notNull(),
  querySpec: jsonb("query_spec").notNull(),
  manualPicks: jsonb("manual_picks").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const curationQueues = core.table("curation_queues", {
  id: uuid("id").defaultRandom().primaryKey(),
  deskScopeKey: text("desk_scope_key").notNull(),
  mode: text("mode").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const navigationEntries = core.table(
  "navigation_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    parentId: uuid("parent_id"),
    kind: text("kind").notNull(),
    label: text("label").notNull(),
    targetPath: text("target_path").notNull(),
    position: integer("position").notNull().default(0),
    version: integer("version").notNull().default(1),
  },
  (table) => [index("navigation_entries_parent_idx").on(table.parentId)],
);

export const previewGrants = core.table("preview_grants", {
  id: uuid("id").defaultRandom().primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  revisionId: uuid("revision_id").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdByUserId: uuid("created_by_user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const publicationBreaking = core.table("publication_breaking", {
  id: uuid("id").defaultRandom().primaryKey(),
  articleId: uuid("article_id").notNull(),
  supersedesRevisionId: uuid("supersedes_revision_id").notNull(),
  reason: text("reason").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  purgedAt: timestamp("purged_at", { withTimezone: true }),
  receipt: jsonb("receipt"),
  rolledBackAt: timestamp("rolled_back_at", { withTimezone: true }),
  rolledBackBy: uuid("rolled_back_by"),
  rollbackToRevisionId: uuid("rollback_to_revision_id"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const layoutApprovals = core.table(
  "layout_approvals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sectionKey: text("section_key").notNull(),
    sectionVersion: integer("section_version").notNull(),
    title: text("title").notNull(),
    querySpec: jsonb("query_spec").notNull(),
    manualPicks: jsonb("manual_picks").notNull(),
    navigationDigest: text("navigation_digest").notNull(),
    layoutDigest: text("layout_digest").notNull(),
    status: text("status").notNull(),
    requestedBy: uuid("requested_by").notNull(),
    approvedBy: uuid("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    activatedBy: uuid("activated_by"),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("layout_approvals_section_ver_idx").on(
      table.sectionKey,
      table.sectionVersion,
    ),
  ],
);
