import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export function readM04PublicationMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/009-m04-publication.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

/**
 * Applies 009 (publication events, corrections, withdrawals, synthetic
 * projection, outbox, and the removal of the M03 draft-only constraints)
 * forward-only under advisory lock 72819409.
 *
 * 009 depends on 001–008 having been applied (order is enforced by the test
 * harness and the deployment runner).
 */
export async function applyM04PublicationMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM04PublicationMigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_lock(72819409)");
    await client.query(sqlText);
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819409)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
