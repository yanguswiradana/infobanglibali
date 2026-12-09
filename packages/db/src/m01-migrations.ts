import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export function readM01MigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/002-m01-auth-rbac.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

export async function applyM01AuthMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM01MigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(72819402)");
    await client.query(sqlText);
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(72819402)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
