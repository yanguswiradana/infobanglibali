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

export async function applyM08LegalAndIntakeMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/023-m08-legal-and-intake.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819423,
    sqlText,
    async (client) => {
      await assertTableExists(
        client,
        "private_core",
        "legal_pages",
        "023-m08-legal-and-intake",
      );
      await assertTableExists(
        client,
        "private_core",
        "public_complaints",
        "023-m08-legal-and-intake",
      );
      await assertTableExists(
        client,
        "private_core",
        "privacy_requests",
        "023-m08-legal-and-intake",
      );
    },
    "core_owner",
  );
}

export async function applyM08AuthorAndCorrectionsMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/024-m08-author-profiles-and-corrections.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819424,
    sqlText,
    async (client) => {
      await assertTableExists(
        client,
        "public_read",
        "public_author_profiles",
        "024-m08-author-profiles-and-corrections",
      );
      await assertTableExists(
        client,
        "public_read",
        "public_correction_notes",
        "024-m08-author-profiles-and-corrections",
      );
    },
    "projection_owner",
  );
}

export async function applyM09SearchMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/025-m09-search-fts-trgm.sql",
    ),
    "utf8",
  );
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819425,
    sqlText,
    async (client) => {
      await assertTableExists(
        client,
        "public_read",
        "search_articles_index",
        "025-m09-search-fts-trgm",
      );
      await assertTableExists(
        client,
        "public_read",
        "public_redirects",
        "025-m09-search-fts-trgm",
      );
    },
    "projection_owner",
  );
}
