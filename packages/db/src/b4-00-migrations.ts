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

export async function applyB400LayoutApprovalMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/020-b4-00-layout-approval.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819420,
    sqlText,
    (client) =>
      assertTableExists(
        client,
        "private_core",
        "layout_approvals",
        "020-b4-00-layout-approval",
      ),
    "core_owner",
  );
}

export async function applyB400IncidentComparatorMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/021-b4-00-incident-and-comparator.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819421,
    sqlText,
    async (client) => {
      await assertTableExists(
        client,
        "ops",
        "approved_render_manifests",
        "021-b4-00-incident-and-comparator",
      );
      await assertTableExists(
        client,
        "ops",
        "comparator_incidents",
        "021-b4-00-incident-and-comparator",
      );
    },
    "ops_owner",
  );
}

export async function applyB400BreakingExpiryMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/022-b4-00-breaking-expiry.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819422,
    sqlText,
    async (client) => {
      const cols = await client.query<{ name: string | null }>(
        `SELECT column_name::text AS name FROM information_schema.columns
         WHERE table_schema = 'private_core'
           AND table_name = 'publication_breaking'
           AND column_name IN ('expires_at', 'rolled_back_at', 'rolled_back_by', 'rollback_to_revision_id')`,
      );
      if (cols.rows.length < 4) {
        throw new Error(
          "022-b4-00-breaking-expiry migration aborted: missing expected columns",
        );
      }
    },
    "core_owner",
  );
}
