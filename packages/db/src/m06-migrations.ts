import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export function readM06TaxonomyMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  return readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/012-m06-taxonomy.sql",
    ),
    "utf8",
  );
}

export function readM06ClassificationMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  return readFileSync(
    path.resolve(
      workspaceRoot,
      "infra/postgres/migrations/013-m06-classification.sql",
    ),
    "utf8",
  );
}

const TAXONOMY_TABLES = `
  private_core.categories,
  private_core.regions,
  private_core.tags,
  private_core.tag_aliases,
  private_core.redirects,
  private_core.taxonomy_merge_proposals
`;

const CLASSIFICATION_TABLES = `
  private_core.revision_categories,
  private_core.revision_regions,
  private_core.revision_tags
`;

async function assertTablesExist(
  client: import("pg").PoolClient,
  tablesSql: string,
  label: string,
): Promise<void> {
  const missing = await client.query<{ name: string }>(
    `SELECT t.name
       FROM unnest(string_to_array($1, ',')) AS t(name)
      WHERE to_regclass(btrim(t.name)) IS NULL`,
    [tablesSql],
  );
  if (missing.rowCount && missing.rowCount > 0) {
    throw new Error(
      `${label} migration verification failed: missing ${missing.rows
        .map((row) => row.name.trim())
        .join(", ")}`,
    );
  }
}

/**
 * Applies 012 (categories/regions/tags/aliases/redirects) forward-only under
 * advisory lock 72819412, inside one transaction that verifies the resulting
 * tables before commit. Re-applying is a no-op.
 */
export async function applyM06TaxonomyMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM06TaxonomyMigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_lock(72819412)");
    await client.query("SET ROLE core_owner");
    await client.query(sqlText);
    await client.query("SET ROLE core_owner");
    await assertTablesExist(client, TAXONOMY_TABLES, "M06 taxonomy");
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819412)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

/**
 * Applies 013 (revision category/region/tag memberships) forward-only under
 * advisory lock 72819413. Re-applying is a no-op.
 */
export async function applyM06ClassificationMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM06ClassificationMigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_lock(72819413)");
    await client.query("SET ROLE core_owner");
    await client.query(sqlText);
    await client.query("SET ROLE core_owner");
    await assertTablesExist(
      client,
      CLASSIFICATION_TABLES,
      "M06 classification",
    );
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819413)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
