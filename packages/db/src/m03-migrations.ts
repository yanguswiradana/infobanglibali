import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export function readM03MigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/003-m03-article-studio.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

export function readM03IntegrityMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/004-m03-integrity-hardening.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

export async function applyM03ArticleMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM03MigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(72819403)");
    await client.query(sqlText);
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(72819403)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

export async function applyM03IntegrityMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM03IntegrityMigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(72819404)");
    await client.query(sqlText);
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(72819404)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
