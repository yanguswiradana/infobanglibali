import "server-only";

import {
  bigint,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

const core = pgSchema("private_core");

export const mediaAssets = core.table(
  "media_assets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerUserId: uuid("owner_user_id").notNull(),
    deskScopeKey: text("desk_scope_key").notNull(),
    kind: text("kind").notNull().default("image"),
    state: text("state").notNull().default("pending"),
    checksum: text("checksum").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    mimeGuessed: text("mime_guessed").notNull(),
    width: integer("width"),
    height: integer("height"),
    quarantineKey: text("quarantine_key").notNull().unique(),
    license: text("license").notNull().default(""),
    credit: text("credit").notNull().default(""),
    altText: text("alt_text").notNull().default(""),
    caption: text("caption").notNull().default(""),
    sourceNote: text("source_note").notNull().default(""),
    retention: text("retention").notNull().default("standard"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("media_assets_owner_idx").on(table.ownerUserId, table.createdAt),
    index("media_assets_desk_idx").on(table.deskScopeKey, table.createdAt),
    index("media_assets_state_idx").on(table.state, table.createdAt),
  ],
);

export const mediaUploadIntents = core.table("media_upload_intents", {
  id: uuid("id").defaultRandom().primaryKey(),
  key: text("key").notNull().unique(),
  kind: text("kind").notNull().default("image"),
  expectedBytes: bigint("expected_bytes", { mode: "number" }).notNull(),
  expectedFormat: text("expected_format").notNull(),
  expectedChecksum: text("expected_checksum").notNull(),
  ownerUserId: uuid("owner_user_id").notNull(),
  deskScopeKey: text("desk_scope_key").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  state: text("state").notNull().default("open"),
  assetId: uuid("asset_id"),
  finalizeIdempotencyKey: text("finalize_idempotency_key"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const mediaProcessingJobs = core.table("media_processing_jobs", {
  id: uuid("id").defaultRandom().primaryKey(),
  assetId: uuid("asset_id").notNull(),
  state: text("state").notNull().default("queued"),
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  attemptCount: integer("attempt_count").notNull().default(0),
  lastError: text("last_error"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const mediaVariants = core.table(
  "media_variants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    assetId: uuid("asset_id").notNull(),
    assetVersion: integer("asset_version").notNull(),
    variant: text("variant").notNull().default("processed"),
    width: integer("width"),
    height: integer("height"),
    format: text("format").notNull(),
    mime: text("mime").notNull(),
    checksum: text("checksum"),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    storageKey: text("storage_key").notNull().unique(),
    state: text("state").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("media_variants_asset_version_unique").on(
      table.assetId,
      table.assetVersion,
      table.variant,
    ),
    index("media_variants_asset_idx").on(table.assetId, table.assetVersion),
  ],
);

export const revisionMedia = core.table(
  "revision_media",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    revisionId: uuid("revision_id").notNull(),
    assetId: uuid("asset_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    role: text("role").notNull().default("inline"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("revision_media_revision_asset_unique").on(
      table.revisionId,
      table.assetId,
    ),
    index("revision_media_asset_idx").on(table.assetId),
    index("revision_media_variant_idx").on(table.variantId),
  ],
);
