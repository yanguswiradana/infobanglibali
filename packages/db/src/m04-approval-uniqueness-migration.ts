import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export function readM04ApprovalUniquenessMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/010-m04-approval-uniqueness.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

/**
 * Applies 010 (revision-scoped approval uniqueness) forward-only under
 * advisory lock 72819410. Depends on 007 having been applied first.
 *
 * The DDL is idempotent. The same transaction asserts the legacy
 * article/stage/approver index is gone and the revision-scoped index exists
 * before it commits, so a partially applied migration fails the gate.
 */
export async function applyM04ApprovalUniquenessMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM04ApprovalUniquenessMigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_lock(72819410)");
    await client.query(sqlText);

    await client.query("SET ROLE core_owner");
    const verified = await client.query<{
      legacy: string | null;
      revision_scoped: string | null;
    }>(
      `SELECT
         to_regclass('private_core.approvals_article_stage_approver_uq')::text
           AS legacy,
         to_regclass('private_core.approvals_revision_stage_approver_uq')::text
           AS revision_scoped`,
    );
    const row = verified.rows[0];
    if (!row || row.legacy !== null || row.revision_scoped === null) {
      throw new Error(
        "M04 approval uniqueness migration aborted: approval index state is not revision-scoped after DDL",
      );
    }

    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819410)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
