import "server-only";

import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const studio = pgSchema("private_core");

export const editorialProfiles = studio.table("editorial_profiles", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id").unique(),
  publicName: text("public_name").notNull(),
  slug: text("slug").notNull().unique(),
  bio: text("bio").notNull().default(""),
  position: text("position").notNull().default(""),
  archived: boolean("archived").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const articles = studio.table(
  "articles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    slug: text("slug").notNull().unique(),
    ownerUserId: uuid("owner_user_id").notNull(),
    deskScopeKey: text("desk_scope_key").notNull(),
    workingRevisionId: uuid("working_revision_id"),
    publishedRevisionId: uuid("published_revision_id"),
    publicationState: text("publication_state").notNull().default("draft"),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("articles_owner_user_id_idx").on(table.ownerUserId)],
);

export const articleRevisions = studio.table(
  "article_revisions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    articleId: uuid("article_id").notNull(),
    revisionNo: bigint("revision_no", { mode: "number" }).notNull(),
    baseRevisionId: uuid("base_revision_id"),
    schemaVersion: text("schema_version").notNull().default("cms-blocks/1"),
    content: jsonb("content").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    seoTitle: text("seo_title").notNull().default(""),
    seoDescription: text("seo_description").notNull().default(""),
    articleType: text("article_type").notNull().default("news"),
    riskFlags: jsonb("risk_flags").notNull().default([]),
    embargoAt: timestamp("embargo_at", { withTimezone: true }),
    contentHash: text("content_hash").notNull(),
    integrityVersion: text("integrity_version").notNull().default("v1"),
    sealedAt: timestamp("sealed_at", { withTimezone: true }),
    sealedDigest: text("sealed_digest"),
    attributionManifest: jsonb("attribution_manifest"),
    /** v3 approval snapshot (NULL only for legacy v1/v2 rows). */
    mediaManifest: jsonb("media_manifest"),
    /** v3 approval snapshot (NULL only for legacy v1/v2 rows). */
    taxonomyManifest: jsonb("taxonomy_manifest"),
    creatorUserId: uuid("creator_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("article_revisions_article_time_idx").on(
      table.articleId,
      table.revisionNo,
    ),
  ],
);

export const revisionWorkflow = studio.table("revision_workflow", {
  revisionId: uuid("revision_id").primaryKey(),
  reviewState: text("review_state").notNull().default("draft"),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  policyVersion: text("policy_version").notNull().default("m03-draft/1"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const revisionContributors = studio.table(
  "revision_contributors",
  {
    revisionId: uuid("revision_id").notNull(),
    userId: uuid("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("revision_contributors_user_id_idx").on(table.userId)],
);

export const revisionAuthors = studio.table("revision_authors", {
  revisionId: uuid("revision_id").notNull(),
  profileId: uuid("profile_id").notNull(),
  authorOrder: integer("author_order").notNull(),
});
