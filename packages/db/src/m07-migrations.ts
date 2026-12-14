import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool, PoolClient } from "pg";

export function readM07ProjectionMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  return readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/015-m07-public-projection.sql",
    ),
    "utf8",
  );
}

export function readM07CurationMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  return readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/016-m07-curation.sql",
    ),
    "utf8",
  );
}

export function readM07PayloadIntegrityMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  return readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/017-m07-payload-integrity.sql",
    ),
    "utf8",
  );
}

export function readM07PreviewBreakingMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  return readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/018-m07-preview-breaking.sql",
    ),
    "utf8",
  );
}

export function readM07ServeIntegrityMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  return readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/019-m07-serve-integrity.sql",
    ),
    "utf8",
  );
}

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
    // information_schema hides objects the current role has no privilege
    // on, so verify as the owning role (core_owner cannot even see
    // public_read relations).
    await client.query(`SET ROLE ${verifyRole}`);
    await verify(client);
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query(`SELECT pg_advisory_unlock(${lockId})`)
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function assertTables(
  client: PoolClient,
  tables: readonly string[],
  migration: string,
): Promise<void> {
  // information_schema is visible to every role (to_regclass needs schema
  // USAGE, which the verifying role may not have on foreign schemas).
  const verified = await client.query<{ name: string | null }>(
    `SELECT (table_schema || '.' || table_name)::text AS name
       FROM information_schema.tables
      WHERE (table_schema || '.' || table_name) = ANY($1::text[])`,
    [tables],
  );
  const found = new Set(verified.rows.map((row) => row.name));
  if (
    verified.rows.length !== tables.length ||
    tables.some((name) => !found.has(name))
  ) {
    throw new Error(
      `${migration} migration aborted: required relations are missing after DDL`,
    );
  }
}

/**
 * Applies 015 (public projection) forward-only, under advisory lock 72819415.
 * `portal_reader` reads only; writes flow through the publish command
 * identities. Idempotent; asserts the three relations exist before commit.
 */
export async function applyM07ProjectionMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819415,
    readM07ProjectionMigrationSql(workspaceRoot),
    (client) =>
      assertTables(
        client,
        [
          "public_read.published_articles",
          "public_read.published_media",
          "public_read.homepage_sections",
        ],
        "015-m07-public-projection",
      ),
    "projection_owner",
  );
}

/**
 * Applies 016 (curation + navigation) forward-only, under lock 72819416.
 */
export async function applyM07CurationMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819416,
    readM07CurationMigrationSql(workspaceRoot),
    (client) =>
      assertTables(
        client,
        ["private_core.curation_queues", "private_core.navigation_entries"],
        "016-m07-curation",
      ),
  );
}

/**
 * Applies 017 (payload integrity columns) forward-only, under lock 72819417.
 * Verifies all three columns exist afterwards. The check runs as
 * projection_owner: information_schema hides relations the current role
 * cannot see, and core_owner has no USAGE on public_read by design.
 */
export async function applyM07PayloadIntegrityMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819417,
    readM07PayloadIntegrityMigrationSql(workspaceRoot),
    async (client) => {
      const columns = await client.query<{ name: string | null }>(
        `SELECT column_name::text AS name FROM information_schema.columns
          WHERE table_schema = 'public_read'
            AND table_name = 'published_articles'
            AND column_name IN ('payload_digest', 'payload_policy_version', 'payload_canonical')`,
      );
      const found = new Set(
        columns.rows.map((row) => row.name).filter((name) => name !== null),
      );
      for (const required of [
        "payload_digest",
        "payload_policy_version",
        "payload_canonical",
      ]) {
        if (!found.has(required)) {
          throw new Error(
            `017-m07-payload-integrity migration aborted: column ${required} is missing after DDL`,
          );
        }
      }
    },
    "projection_owner",
  );
}

/**
 * Applies 019 (serve-time integrity incidents) forward-only, under lock 72819419.
 * Verifies the incident table and narrow reporter function as projection_owner.
 */
export async function applyM07ServeIntegrityMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819419,
    readM07ServeIntegrityMigrationSql(workspaceRoot),
    async (client) => {
      await assertTables(
        client,
        ["public_read.serve_incidents"],
        "019-m07-serve-integrity",
      );
      const fn = await client.query<{ name: string | null }>(
        `SELECT proname::text AS name FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public_read'
           AND p.proname = 'report_serve_incident'`,
      );
      if (fn.rows.length === 0 || fn.rows[0]!.name === null) {
        throw new Error(
          "019-m07-serve-integrity migration aborted: report_serve_incident is missing after DDL",
        );
      }
    },
    "projection_owner",
  );
}

/**
 * Applies 018 (preview grants + breaking journal) forward-only, under lock 72819418.
 */
export async function applyM07PreviewBreakingMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  await applySqlWithAdvisoryLock(
    migratorPool,
    72819418,
    readM07PreviewBreakingMigrationSql(workspaceRoot),
    (client) =>
      assertTables(
        client,
        ["private_core.preview_grants", "private_core.publication_breaking"],
        "018-m07-preview-breaking",
      ),
  );
}
