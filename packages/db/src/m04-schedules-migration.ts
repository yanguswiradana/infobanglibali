import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export interface M04SchedulesFreezeMigrationOptions {
  workspaceRoot?: string;
}

export function readM04SchedulesFreezeMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/008-m04-schedules-freeze.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

const REQUIRED_TABLES = [
  "private_core.publication_schedules",
  "private_core.emergency_controls",
  "private_core.emergency_unfreeze_approvals",
] as const;

/**
 * Applies 008 (publication schedules + freeze/epoch controls) forward-only
 * under advisory lock 72819408.
 *
 * The DDL is idempotent. The same transaction asserts the three required
 * tables exist before it commits, so a partially applied migration fails the
 * gate instead of leaving the runtime with a missing freeze control.
 */
export async function applyM04SchedulesFreezeMigration(
  migratorPool: Pool,
  options: M04SchedulesFreezeMigrationOptions = {},
): Promise<void> {
  const sqlText = readM04SchedulesFreezeMigrationSql(options.workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await client.query("SELECT pg_advisory_lock(72819408)");

    await client.query(sqlText);

    await client.query("SET ROLE core_owner");
    const verified = await client.query<{ table_name: string }>(
      `SELECT to_regclass(name)::text AS table_name
         FROM unnest($1::text[]) AS name`,
      [REQUIRED_TABLES],
    );
    if (
      verified.rows.length !== REQUIRED_TABLES.length ||
      verified.rows.some((row) => row.table_name === null)
    ) {
      throw new Error(
        "M04 schedules/freeze migration aborted: required tables are missing after DDL",
      );
    }

    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819408)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
