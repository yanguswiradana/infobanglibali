import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export interface M05MediaMigrationOptions {
  workspaceRoot?: string;
}

export function readM05MediaMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/011-m05-media.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

const REQUIRED_TABLES = [
  "private_core.media_assets",
  "private_core.media_upload_intents",
  "private_core.media_processing_jobs",
  "private_core.media_variants",
  "private_core.revision_media",
] as const;

/**
 * Applies 011 (media intents/assets/jobs/variants/references) forward-only
 * under advisory lock 72819411. The DDL is idempotent; the same transaction
 * asserts every required table exists before commit so a partial apply fails
 * the gate instead of leaving the runtime with a half-built media model.
 */
export async function applyM05MediaMigration(
  migratorPool: Pool,
  options: M05MediaMigrationOptions = {},
): Promise<void> {
  const sqlText = readM05MediaMigrationSql(options.workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await client.query("SELECT pg_advisory_lock(72819411)");

    await client.query(sqlText);

    await client.query("SET ROLE core_owner");
    const verified = await client.query<{ table_name: string | null }>(
      `SELECT to_regclass(name)::text AS table_name
         FROM unnest($1::text[]) AS name`,
      [REQUIRED_TABLES],
    );
    if (
      verified.rows.length !== REQUIRED_TABLES.length ||
      verified.rows.some((row) => row.table_name === null)
    ) {
      throw new Error(
        "M05 media migration aborted: required tables are missing after DDL",
      );
    }

    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819411)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
