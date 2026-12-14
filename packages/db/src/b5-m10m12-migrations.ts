import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool, PoolClient } from "pg";

async function applySqlWithAdvisoryLock(
  migratorPool: Pool,
  lockId: number,
  sqlText: string,
  verify: (client: PoolClient) => Promise<void>,
  verifyRole = "core_owner",
): Promise<void> {
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await client.query(`SELECT pg_advisory_lock(${lockId})`);
    await client.query(sqlText);
    await client.query(`SET LOCAL ROLE ${verifyRole}`);
    await verify(client);
    await client.query("RESET ROLE");
    await client.query("COMMIT");
    committed = true;
  } catch (err) {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw err;
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${lockId})`).catch(() => {});
    client.release();
  }
}

async function assertTableExists(
  client: PoolClient,
  schema: string,
  table: string,
  label: string,
): Promise<void> {
  const res = await client.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = $2
     ) AS ok`,
    [schema, table],
  );
  if (!res.rows[0]?.ok) {
    throw new Error(`${label} migration aborted: ${schema}.${table} missing`);
  }
}

export async function applyM10AdvertisingMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/026-m10-advertising.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819426,
    sqlText,
    async (client) => {
      await assertTableExists(
        client,
        "private_core",
        "ad_advertisers",
        "026-m10-advertising",
      );
      await assertTableExists(
        client,
        "private_core",
        "ad_campaigns",
        "026-m10-advertising",
      );
    },
    "core_owner",
  );
}

export async function applyM11OpsAnalyticsMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/027-m11-ops-analytics.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819427,
    sqlText,
    async (client) => {
      await assertTableExists(
        client,
        "private_core",
        "system_settings",
        "027-m11-ops-analytics",
      );
      await assertTableExists(
        client,
        "private_core",
        "staff_notifications",
        "027-m11-ops-analytics",
      );
    },
    "core_owner",
  );
}

export async function applyM12IntegrityMonitoringMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/028-m12-integrity-monitoring.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819428,
    sqlText,
    async (client) => {
      await assertTableExists(
        client,
        "ops",
        "monitor_runs",
        "028-m12-integrity-monitoring",
      );
      await assertTableExists(
        client,
        "ops",
        "integrity_alerts",
        "028-m12-integrity-monitoring",
      );
    },
    "ops_owner",
  );
}
