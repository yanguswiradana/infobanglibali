import "server-only";

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const studio = pgSchema("private_core");

export const categories = studio.table(
  "categories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    parentId: uuid("parent_id"),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    state: text("state").notNull().default("active"),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("categories_parent_id_idx").on(table.parentId),
    index("categories_state_idx").on(table.state),
    uniqueIndex("categories_slug_lower_uq").on(sql`lower(${table.slug})`),
    check(
      "categories_state_chk",
      sql`state IN ('active', 'archived')`,
    ),
    check(
      "categories_no_self_parent_chk",
      sql`parent_id IS NULL OR parent_id <> id`,
    ),
  ],
);

export const regions = studio.table(
  "regions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    parentId: uuid("parent_id"),
    adminCode: text("admin_code").notNull().unique(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    state: text("state").notNull().default("active"),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("regions_parent_id_idx").on(table.parentId),
    index("regions_state_idx").on(table.state),
    uniqueIndex("regions_slug_lower_uq").on(sql`lower(${table.slug})`),
    check("regions_state_chk", sql`state IN ('active', 'archived')`),
    check(
      "regions_no_self_parent_chk",
      sql`parent_id IS NULL OR parent_id <> id`,
    ),
  ],
);

export const tags = studio.table(
  "tags",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    state: text("state").notNull().default("active"),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("tags_name_normalized_uq").on(sql`lower(btrim(${table.name}))`),
    index("tags_state_idx").on(table.state),
    uniqueIndex("tags_slug_lower_uq").on(sql`lower(${table.slug})`),
    check(
      "tags_state_chk",
      sql`state IN ('suggested', 'active', 'archived')`,
    ),
  ],
);

export const tagAliases = studio.table(
  "tag_aliases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    namespace: text("namespace").notNull(),
    alias: text("alias").notNull(),
    tagId: uuid("tag_id").notNull(),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("tag_aliases_namespace_alias_unique").on(
      table.namespace,
      table.alias,
    ),
    uniqueIndex("tag_aliases_namespace_alias_lower_uq").on(
      sql`lower(${table.namespace})`,
      sql`lower(${table.alias})`,
    ),
    index("tag_aliases_tag_id_idx").on(table.tagId),
  ],
);

export const redirects = studio.table(
  "redirects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    namespace: text("namespace").notNull(),
    oldPath: text("old_path").notNull().unique(),
    targetKind: text("target_kind").notNull(),
    targetId: uuid("target_id").notNull(),
    status: text("status").notNull().default("active"),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("redirects_target_idx").on(table.targetKind, table.targetId),
    check(
      "redirects_target_kind_chk",
      sql`target_kind IN ('category', 'region', 'tag', 'article')`,
    ),
    check("redirects_status_chk", sql`status IN ('active', 'inactive')`),
  ],
);

export const taxonomyMergeProposals = studio.table(
  "taxonomy_merge_proposals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    proposalHash: text("proposal_hash").notNull().unique(),
    kind: text("kind").notNull(),
    sourceId: uuid("source_id").notNull(),
    sourceVersion: bigint("source_version", { mode: "number" }).notNull(),
    targetId: uuid("target_id").notNull(),
    targetVersion: bigint("target_version", { mode: "number" }).notNull(),
    impact: jsonb("impact").notNull().default({}),
    proposedByUserId: uuid("proposed_by_user_id").notNull(),
    proposedByGrantId: uuid("proposed_by_grant_id").notNull(),
    state: text("state").notNull().default("pending"),
    decidedByUserId: uuid("decided_by_user_id"),
    decidedByGrantId: uuid("decided_by_grant_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (table) => [
    index("taxonomy_merge_proposals_state_idx").on(
      table.state,
      table.createdAt,
    ),
    check(
      "taxonomy_merge_proposals_kind_chk",
      sql`kind IN ('category', 'region', 'tag')`,
    ),
    check(
      "taxonomy_merge_proposals_state_chk",
      sql`state IN ('pending', 'applied', 'cancelled')`,
    ),
    check(
      "taxonomy_merge_proposals_distinct_terms_chk",
      sql`source_id <> target_id`,
    ),
    check(
      "taxonomy_merge_proposals_distinct_actors_chk",
      sql`decided_by_user_id IS NULL OR decided_by_user_id <> proposed_by_user_id`,
    ),
  ],
);

export const revisionCategories = studio.table(
  "revision_categories",
  {
    revisionId: uuid("revision_id").notNull(),
    categoryId: uuid("category_id").notNull(),
    isPrimary: boolean("is_primary").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("revision_categories_one_primary_uq")
      .on(table.revisionId)
      .where(sql`is_primary`),
    index("revision_categories_category_idx").on(table.categoryId),
  ],
);

export const revisionRegions = studio.table(
  "revision_regions",
  {
    revisionId: uuid("revision_id").notNull(),
    regionId: uuid("region_id").notNull(),
    isPrimary: boolean("is_primary").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("revision_regions_one_primary_uq")
      .on(table.revisionId)
      .where(sql`is_primary`),
    index("revision_regions_region_idx").on(table.regionId),
  ],
);

export const revisionTags = studio.table(
  "revision_tags",
  {
    revisionId: uuid("revision_id").notNull(),
    tagId: uuid("tag_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("revision_tags_tag_idx").on(table.tagId)],
);
