import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export interface M06SealMigrationOptions {
  workspaceRoot?: string;
}

export function readM06SealMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/014-m06-seal-extension.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

const REQUIRED_COLUMNS = ["media_manifest", "taxonomy_manifest"] as const;

const REQUIRED_CONSTRAINTS = [
  "article_revisions_media_manifest_shape_chk",
  "article_revisions_taxonomy_manifest_shape_chk",
  "article_revisions_manifest_pair_chk",
] as const;

const REQUIRED_TRIGGERS: ReadonlyArray<{
  table: string;
  trigger: string;
}> = [
  { table: "revision_media", trigger: "revision_media_seal_guard_trg" },
  {
    table: "revision_categories",
    trigger: "revision_categories_seal_guard_trg",
  },
  { table: "revision_regions", trigger: "revision_regions_seal_guard_trg" },
  { table: "revision_tags", trigger: "revision_tags_seal_guard_trg" },
];

/**
 * Applies 014 (v3 manifest columns + sealed-membership guards) forward-only
 * under advisory lock 72819414.
 *
 * DECLARED DEPENDENCY: 011 (`revision_media`) and 012/013
 * (`revision_categories`/`revision_regions`/`revision_tags`) must already be
 * applied. The DDL is idempotent; the same transaction asserts every column,
 * shape constraint and guard trigger exists before commit, so a partial apply
 * fails the gate instead of leaving the runtime without the v3 seal boundary.
 */
export async function applyM06SealMigration(
  migratorPool: Pool,
  options: M06SealMigrationOptions = {},
): Promise<void> {
  const sqlText = readM06SealMigrationSql(options.workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await client.query("SELECT pg_advisory_lock(72819414)");

    await client.query("SET ROLE core_owner");
    await client.query(sqlText);

    await client.query("SET ROLE core_owner");

    const columns = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM information_schema.columns
        WHERE table_schema = 'private_core'
          AND table_name = 'article_revisions'
          AND data_type = 'jsonb'
          AND column_name = ANY($1::text[])`,
      [REQUIRED_COLUMNS],
    );
    if (columns.rows[0]?.count !== REQUIRED_COLUMNS.length) {
      throw new Error(
        "M06 seal migration aborted: manifest columns are missing after DDL",
      );
    }

    const constraints = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'private_core.article_revisions'::regclass
          AND c.contype = 'c'
          AND c.conname = ANY($1::text[])`,
      [REQUIRED_CONSTRAINTS],
    );
    if (constraints.rows[0]?.count !== REQUIRED_CONSTRAINTS.length) {
      throw new Error(
        "M06 seal migration aborted: manifest shape constraints are missing after DDL",
      );
    }

    const integrityShape = await client.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS definition
         FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'private_core.article_revisions'::regclass
          AND c.conname = 'article_revisions_integrity_shape_chk'`,
    );
    if (!integrityShape.rows[0]?.definition.includes("'v3'")) {
      throw new Error(
        "M06 seal migration aborted: integrity shape does not accept v3 after DDL",
      );
    }

    const triggers = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = ANY($1::regclass[])
          AND t.tgname = ANY($2::text[])
          AND NOT t.tgisinternal`,
      [
        REQUIRED_TRIGGERS.map((entry) => `private_core.${entry.table}`),
        REQUIRED_TRIGGERS.map((entry) => entry.trigger),
      ],
    );
    if (triggers.rows[0]?.count !== REQUIRED_TRIGGERS.length) {
      throw new Error(
        "M06 seal migration aborted: sealed-membership guard triggers are missing after DDL",
      );
    }

    const sealFunction = await client.query<{ prosrc: string | null }>(
      `SELECT p.prosrc
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'private_core'
          AND p.proname = 'enforce_article_revision_invariants'
        LIMIT 1`,
    );
    if (!sealFunction.rows[0]?.prosrc?.includes("v3 media manifest")) {
      throw new Error(
        "M06 seal migration aborted: v3 seal override is missing after DDL",
      );
    }

    const approvalFunction = await client.query<{ prosrc: string | null }>(
      `SELECT p.prosrc
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'private_core'
          AND p.proname = 'enforce_approval_record_invariants'
        LIMIT 1`,
    );
    if (
      !approvalFunction.rows[0]?.prosrc?.includes("v3 approval media manifest")
    ) {
      throw new Error(
        "M06 seal migration aborted: v3 approval override is missing after DDL",
      );
    }

    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819414)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
