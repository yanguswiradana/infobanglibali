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
 *
 * Version-aware rerun: re-creating the legacy article/stage/approver UNIQUE
 * over repeat approvals (the same Admin approving several revisions of one
 * article, valid since 010) would fail the ADD with a duplicate key. When
 * such rows exist the 007 DDL is skipped and only the idempotent 010 delta
 * (with its both-sign verification) runs, plus 007-owned privilege
 * re-assertion. No SQL is rewritten and no data is touched.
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
    await client.query("SET ROLE core_owner");
    // Data-based version gate: the legacy UNIQUE cannot coexist with repeat
    // approvals. Detection runs inside the same lock so a concurrent applier
    // cannot interleave between the check and the skip. Two steps because the
    // parser resolves every table in the statement: on a database where 007
    // never ran there is no approvals table yet, and that state must take the
    // full path instead of erroring.
    let skipDdl = false;
    const table = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('private_core.approvals') IS NOT NULL AS exists`,
    );
    if (table.rows[0]?.exists === true) {
      const violators = await client.query<{ present: boolean }>(
        `SELECT EXISTS(
           SELECT 1 FROM private_core.approvals
           GROUP BY article_id, stage, approver_user_id
           HAVING COUNT(*) > 1
         ) AS present`,
      );
      skipDdl = violators.rows[0]?.present === true;
    }
    if (!skipDdl) {
      await client.query(sqlText);
    } else {
      // Re-assert 007-owned privileges verbatim
      // (007-m04-approvals.sql:169-171) so the skipped DDL leaves exactly the
      // state a full application would. Idempotent and scoped to approvals.
      await client.query(
        `REVOKE ALL ON TABLE private_core.approvals FROM PUBLIC`,
      );
      await client.query(
        `GRANT SELECT, INSERT ON TABLE private_core.approvals TO cms_runtime`,
      );
      await client.query(
        `REVOKE UPDATE, DELETE ON TABLE private_core.approvals FROM cms_runtime`,
      );
    }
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
