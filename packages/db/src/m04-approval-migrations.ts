import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { readM04ApprovalUniquenessMigrationSql } from "./m04-approval-uniqueness-migration.js";

export function readM04ApprovalMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/007-m04-approvals.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

/**
 * Applies 007 (append-only exact-revision approval records) forward-only under
 * advisory lock 72819407. Depends on 001–006 having been applied first.
 *
 * The 010 uniqueness delta is applied immediately after 007 in the same
 * transaction. 007 still DDL-creates its legacy article-wide UNIQUE index, so
 * without this composition a later re-apply of 007 would re-arm the constraint
 * that blocks the same Admin from approving a later revision.
 */
export async function applyM04ApprovalMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM04ApprovalMigrationSql(workspaceRoot);
  const uniquenessSqlText =
    readM04ApprovalUniquenessMigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_lock(72819407)");
    await client.query(sqlText);
    await client.query(uniquenessSqlText);
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819407)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
