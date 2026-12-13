import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

/**
 * A pre-005 revision row in the shape `verifyArticleRevisionIntegrity`
 * consumes. The SELECT aliases snake_case columns to these names so the
 * verifier can be injected without `@ibb/db` importing `@ibb/auth`
 * (`@ibb/auth` already depends on `@ibb/db`).
 */
export interface M04SealRevisionRow {
  id: string;
  schemaVersion: string;
  content: unknown;
  title: string;
  summary: string;
  seoTitle: string;
  seoDescription: string;
  articleType: string;
  riskFlags: unknown;
  embargoAt: Date | string | null;
  contentHash: string;
}

export type M04SealRevisionVerifier = (
  row: M04SealRevisionRow,
) => { ok: true } | { ok: false; reason: string };

export interface M04SealMigrationOptions {
  workspaceRoot?: string;
  /**
   * Required whenever the table already has rows: every row must pass
   * `verifyArticleRevisionIntegrity` before the backfill seals it. A mismatch
   * aborts the gate instead of silently blessing corrupt legacy data.
   */
  verifyRevision?: M04SealRevisionVerifier;
}

export function readM04SealMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/005-m04-seal-and-ancestry.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

const REVISION_VERIFICATION_SQL = `
  SELECT
    id,
    schema_version AS "schemaVersion",
    content,
    title,
    summary,
    seo_title AS "seoTitle",
    seo_description AS "seoDescription",
    article_type AS "articleType",
    risk_flags AS "riskFlags",
    embargo_at AS "embargoAt",
    content_hash AS "contentHash"
  FROM private_core.article_revisions
  ORDER BY id
`;

export function readM04AssignmentsReviewsMigrationSql(
  workspaceRoot: string = process.cwd(),
): string {
  const migrationPath = path.resolve(
    workspaceRoot,
    "infra/postgres/migrations/006-m04-assignments-reviews.sql",
  );
  return readFileSync(migrationPath, "utf8");
}

/**
 * Applies 006 (assignments + reviews + review-state whitelist) forward-only,
 * under advisory lock 72819406. Re-applying is a no-op: every table/index is
 * `IF NOT EXISTS` and the renamed review-state constraint is re-created from a
 * single explicit drop.
 */
export async function applyM04AssignmentsReviewsMigration(
  migratorPool: Pool,
  workspaceRoot: string = process.cwd(),
): Promise<void> {
  const sqlText = readM04AssignmentsReviewsMigrationSql(workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_lock(72819406)");
    await client.query("SET ROLE core_owner");
    await client.query(sqlText);
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819406)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

/**
 * Applies 005 (seal + ancestry) forward-only, under advisory lock 72819405.
 *
 * The pre-migration verification runs in the same REPEATABLE READ transaction
 * as the DDL: no legacy row is sealed unless the Node verifier accepted it.
 *
 * Version-aware rerun: 005's integrity shape only knows v1/v2. Re-applying
 * the v2-only shape over populated v3 rows would fail the ADD CONSTRAINT, so
 * when rows newer than v2 exist the DDL is skipped. The skip path still
 * re-asserts 005-owned column grants verbatim (005 §7): 003's rerun revokes
 * table-level UPDATE on article_revisions, which also drops these column
 * grants, and the seal writer needs them back. No SQL is rewritten, no data
 * is touched, and nothing of 014's supersession is disturbed.
 */
export async function applyM04SealMigration(
  migratorPool: Pool,
  options: M04SealMigrationOptions = {},
): Promise<void> {
  const sqlText = readM04SealMigrationSql(options.workspaceRoot);
  const client = await migratorPool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await client.query("SELECT pg_advisory_lock(72819405)");
    await client.query("SET ROLE core_owner");

    // Data-based version gate: 005's v2-only shape cannot hold rows newer
    // than v2, so when such rows exist the DDL is skipped. Detection runs
    // inside the same lock so a concurrent applier cannot interleave between
    // the check and the skip. The column probe comes first: callers such as
    // m04-00-seal apply 003 without 005, so the seal column may not exist yet
    // (a direct WHERE on it would raise undefined-column). Absent column
    // means 005 never ran here, so the full DDL path below applies.
    const hasSealColumn = await client.query<{ present: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'private_core'
           AND table_name = 'article_revisions'
           AND column_name = 'integrity_version'
       ) AS present`,
    );
    let skipDdl = false;
    if (hasSealColumn.rows[0]?.present === true) {
      const newer = await client.query<{ present: boolean }>(
        `SELECT EXISTS(
           SELECT 1 FROM private_core.article_revisions
           WHERE integrity_version NOT IN ('v1', 'v2')
         ) AS present`,
      );
      skipDdl = newer.rows[0]?.present === true;
    }
    if (skipDdl) {
      // Re-assert 005-owned field privileges verbatim
      // (005-m04-seal-and-ancestry.sql §7, lines 319-336): 003's rerun revokes
      // table-level UPDATE on article_revisions, which also drops these
      // column-scoped seal grants. The statements are idempotent and touch
      // only the four seal columns, never 014's manifest columns.
      await client.query(
        `REVOKE UPDATE (
           integrity_version,
           sealed_at,
           sealed_digest,
           attribution_manifest
         ) ON private_core.article_revisions FROM cms_runtime`,
      );
      await client.query(
        `GRANT UPDATE (
           integrity_version,
           sealed_at,
           sealed_digest,
           attribution_manifest
         ) ON private_core.article_revisions TO cms_runtime`,
      );
      await client.query("COMMIT");
      committed = true;
      return;
    }

    const rows = await client.query<M04SealRevisionRow>(
      REVISION_VERIFICATION_SQL,
    );
    if (rows.rowCount && rows.rowCount > 0) {
      if (!options.verifyRevision) {
        throw new Error(
          "M04 seal migration requires a revision integrity verifier before sealing existing rows",
        );
      }
      for (const row of rows.rows) {
        const verdict = options.verifyRevision(row);
        if (!verdict.ok) {
          throw new Error(
            `M04 seal migration aborted: revision ${row.id} failed integrity verification (${verdict.reason})`,
          );
        }
      }
    }

    await client.query(sqlText);
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client
      .query("SELECT pg_advisory_unlock(72819405)")
      .catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}
