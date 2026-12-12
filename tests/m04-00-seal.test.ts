import { createHash, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  applyM03ArticleMigration,
  applyM03IntegrityMigration,
  applyM04SealMigration,
  createServerDatabasePool,
} from "../packages/db/src/server.js";
import { verifyArticleRevisionIntegrity } from "../packages/auth/src/server.js";
import { canonicalSnapshotJson } from "../packages/domain/src/articles.js";

/**
 * M04-00 Wave 0 DB-boundary suite.
 *
 * Proves migration 005: legacy rows are verified then backfilled as sealed v1
 * (never silently blessed), new revisions seal in the creation transaction,
 * late attribution into any sealed revision is rejected, reopening is rejected,
 * and every ancestry invariant holds. Negative attempts use the real
 * `cms_runtime` identity (CMS_RUNTIME_DATABASE_URL).
 *
 * Teardown restores the 003/004 boundary before other DB suites reuse the same
 * disposable database: 005 itself only ever moves forward, but a test-scoped
 * rollback keeps M01–M03 suites runnable on the shared disposable instance.
 */

const DOC_TEXT = (text: string) => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

const BASE_METADATA = {
  summary: "",
  seoTitle: "",
  seoDescription: "",
  articleType: "news" as const,
  riskFlags: [] as string[],
  embargoAt: null as string | null,
};

type RevisionMetadata = typeof BASE_METADATA & { title: string };

function signedRevision(
  text: string,
  metadata: Partial<RevisionMetadata> = {},
) {
  const content = DOC_TEXT(text);
  const snapshot: RevisionMetadata & { content: unknown } = {
    content,
    title: text,
    ...BASE_METADATA,
    ...metadata,
  };
  const contentHash = createHash("sha256")
    .update(
      canonicalSnapshotJson(
        snapshot as Parameters<typeof canonicalSnapshotJson>[0],
      ),
    )
    .digest("hex");
  return { ...snapshot, contentHash };
}

async function capturePgError(
  run: () => Promise<unknown>,
): Promise<{ code?: string } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return error as { code?: string };
  }
}

const TABLES_IN_TRUNCATE_ORDER = `
  private_core.revision_authors,
  private_core.revision_contributors,
  private_core.revision_workflow,
  private_core.article_revisions,
  private_core.articles,
  private_core.editorial_profiles,
  private_core.authorization_changes,
  private_core.user_invitations,
  private_core.sessions,
  private_core.auth_two_factors,
  private_core.auth_accounts,
  private_core.auth_verifications,
  private_core.auth_rate_limits,
  private_core.system_initialization_state,
  private_core.role_grants,
  private_core.users
`;

let migratorPool: Pool;
let cmsPool: Pool;

let ownerUserId: string;
let editorUserId: string;
let ownerProfileId: string;
let editorProfileId: string;
let articleAId: string;
let articleBId: string;
let revisionA1Id: string;
let revisionA2Id: string;
let revisionB1Id: string;

async function withCoreOwner<T>(
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    return await run(client);
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

/**
 * Removes the 005 trigger layer while keeping the additive columns/grants.
 * Used both before seeding (the shared disposable DB may already carry 005
 * from another suite run) and during test-scoped teardown.
 */
async function revertSealTriggers(): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query(`
      DO $$
      BEGIN
        IF to_regclass('private_core.article_revisions') IS NOT NULL THEN
          DROP TRIGGER IF EXISTS article_revisions_seal_insert_trg
            ON private_core.article_revisions;
          IF EXISTS (
            SELECT 1
              FROM information_schema.columns
             WHERE table_schema = 'private_core'
               AND table_name = 'article_revisions'
               AND column_name = 'integrity_version'
          ) THEN
            ALTER TABLE private_core.article_revisions
              DROP CONSTRAINT IF EXISTS article_revisions_integrity_shape_chk;
            ALTER TABLE private_core.article_revisions
              DROP CONSTRAINT IF EXISTS article_revisions_attribution_manifest_chk;
            ALTER TABLE private_core.article_revisions
              ALTER COLUMN integrity_version SET DEFAULT 'v1';
          END IF;
        END IF;
        IF to_regclass('private_core.revision_contributors') IS NOT NULL THEN
          DROP TRIGGER IF EXISTS revision_contributors_sealed_trg
            ON private_core.revision_contributors;
        END IF;
        IF to_regclass('private_core.revision_authors') IS NOT NULL THEN
          DROP TRIGGER IF EXISTS revision_authors_sealed_trg
            ON private_core.revision_authors;
        END IF;
        DROP FUNCTION IF EXISTS private_core.enforce_attribution_seal();
      END
      $$;
    `);
  });
}

async function resetTables(): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query(
      `TRUNCATE TABLE ${TABLES_IN_TRUNCATE_ORDER} RESTART IDENTITY CASCADE`,
    );
  });
}

async function insertUser(name: string, email: string, tier: string) {
  return withCoreOwner(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.users (name, email, account_tier, status)
       VALUES ($1, $2, $3, 'active')
       RETURNING id`,
      [name, email, tier],
    );
    return result.rows[0]!.id;
  });
}

async function insertProfile(userId: string, publicName: string, slug: string) {
  return withCoreOwner(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.editorial_profiles (user_id, public_name, slug)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [userId, publicName, slug],
    );
    return result.rows[0]!.id;
  });
}

async function insertArticle(input: {
  slug: string;
  ownerUserId: string;
  deskScopeKey?: string;
}) {
  return withCoreOwner(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [input.slug, input.ownerUserId, input.deskScopeKey ?? "desk:bangli"],
    );
    return result.rows[0]!.id;
  });
}

async function insertRevision(input: {
  id?: string;
  articleId: string;
  revisionNo: number;
  baseRevisionId?: string | null;
  text: string;
  creatorUserId: string;
  sealedAt?: boolean;
  integrityVersion?: string;
  sealedDigest?: string | null;
  attributionManifest?: unknown;
  /** Pre-005 insert: the seal columns do not exist yet. */
  legacy?: boolean;
}) {
  const signed = signedRevision(input.text);
  return withCoreOwner(async (client) => {
    if (input.legacy) {
      const legacy = await client.query<{ id: string }>(
        `INSERT INTO private_core.article_revisions
           (id, article_id, revision_no, base_revision_id, schema_version,
            content, title, summary, seo_title, seo_description, article_type,
            risk_flags, embargo_at, content_hash, creator_user_id)
         VALUES (
           COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, 'cms-blocks/1',
           $5::jsonb, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14
         )
         RETURNING id`,
        [
          input.id ?? null,
          input.articleId,
          input.revisionNo,
          input.baseRevisionId ?? null,
          JSON.stringify(signed.content),
          signed.title,
          signed.summary,
          signed.seoTitle,
          signed.seoDescription,
          signed.articleType,
          JSON.stringify(signed.riskFlags),
          signed.embargoAt,
          signed.contentHash,
          input.creatorUserId,
        ],
      );
      return legacy.rows[0]!.id;
    }
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.article_revisions
         (id, article_id, revision_no, base_revision_id, schema_version,
          content, title, summary, seo_title, seo_description, article_type,
          risk_flags, embargo_at, content_hash, creator_user_id,
          integrity_version, sealed_at, sealed_digest, attribution_manifest)
       VALUES (
         COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, 'cms-blocks/1',
         $5::jsonb, $6, $7, $8, $9, $10,
         $11::jsonb, $12, $13, $14,
         COALESCE($15, 'v2'), CASE WHEN $16 THEN now() ELSE NULL END, $17, $18::jsonb
       )
       RETURNING id`,
      [
        input.id ?? null,
        input.articleId,
        input.revisionNo,
        input.baseRevisionId ?? null,
        JSON.stringify(signed.content),
        signed.title,
        signed.summary,
        signed.seoTitle,
        signed.seoDescription,
        signed.articleType,
        JSON.stringify(signed.riskFlags),
        signed.embargoAt,
        signed.contentHash,
        input.creatorUserId,
        input.integrityVersion ?? null,
        input.sealedAt === true,
        input.sealedDigest ?? null,
        input.attributionManifest === undefined
          ? null
          : JSON.stringify(input.attributionManifest),
      ],
    );
    return result.rows[0]!.id;
  });
}

async function addContributor(revisionId: string, userId: string) {
  await withCoreOwner(async (client) => {
    await client.query(
      "INSERT INTO private_core.revision_contributors (revision_id, user_id) VALUES ($1, $2)",
      [revisionId, userId],
    );
  });
}

async function addAuthor(
  revisionId: string,
  profileId: string,
  authorOrder: number,
) {
  await withCoreOwner(async (client) => {
    await client.query(
      `INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order)
       VALUES ($1, $2, $3)`,
      [revisionId, profileId, authorOrder],
    );
  });
}

async function seedBaseline(): Promise<void> {
  ownerUserId = await insertUser(
    "M04 Owner",
    "m04.owner@infobanglibali.test",
    "owner",
  );
  editorUserId = await insertUser(
    "M04 Editor",
    "m04.editor@infobanglibali.test",
    "staff",
  );
  ownerProfileId = await insertProfile(ownerUserId, "M04 Owner", "m04-owner");
  editorProfileId = await insertProfile(
    editorUserId,
    "M04 Editor",
    "m04-editor",
  );

  articleAId = await insertArticle({
    slug: "m04-unsealed-a",
    ownerUserId,
  });
  revisionA1Id = await insertRevision({
    articleId: articleAId,
    revisionNo: 1,
    text: "Alpha satu.",
    creatorUserId: editorUserId,
    legacy: true,
  });
  await addContributor(revisionA1Id, editorUserId);
  await addAuthor(revisionA1Id, editorProfileId, 0);
  revisionA2Id = await insertRevision({
    articleId: articleAId,
    revisionNo: 2,
    baseRevisionId: revisionA1Id,
    text: "Alpha dua.",
    creatorUserId: editorUserId,
    legacy: true,
  });
  await addContributor(revisionA2Id, editorUserId);
  await addContributor(revisionA2Id, ownerUserId);
  await addAuthor(revisionA2Id, editorProfileId, 0);
  await addAuthor(revisionA2Id, ownerProfileId, 1);

  articleBId = await insertArticle({
    slug: "m04-unsealed-b",
    ownerUserId,
  });
  revisionB1Id = await insertRevision({
    articleId: articleBId,
    revisionNo: 1,
    text: "Beta satu.",
    creatorUserId: editorUserId,
    legacy: true,
  });
  await addContributor(revisionB1Id, editorUserId);
  await addAuthor(revisionB1Id, editorProfileId, 0);
}

describe("M04-00 seal and ancestry at the database boundary", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M04 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });
    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    // A previous suite run on this shared disposable DB may already have 005
    // applied; reset to the 004 boundary before seeding legacy rows.
    await revertSealTriggers();
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    await resetTables();
    const pair = createServerDatabasePool(cmsUrl);
    cmsPool = pair.pool;
    await seedBaseline();
  }, 120_000);

  afterAll(async () => {
    try {
      // Test-scoped rollback of the 005 trigger layer so M01–M03 suites can
      // reuse this disposable database. The migration file itself only moves
      // forward; the additive seal columns and column grant stay in place.
      await revertSealTriggers();
      await applyM03ArticleMigration(migratorPool).catch(() => undefined);
      await applyM03IntegrityMigration(migratorPool).catch(() => undefined);
      await resetTables();
    } catch {
      // Teardown must not mask the real test failure.
    } finally {
      await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
    }
  }, 120_000);

  it("aborts the gate before 005 when a legacy row fails pre-migration verification", async () => {
    const tamperedId = await insertRevision({
      articleId: articleBId,
      revisionNo: 9,
      text: "Tampered legacy row.",
      creatorUserId: editorUserId,
      legacy: true,
    });
    await withCoreOwner(async (client) => {
      await client.query(
        "ALTER TABLE private_core.article_revisions DISABLE TRIGGER USER",
      );
      await client.query(
        "UPDATE private_core.article_revisions SET content_hash = 'not-the-canonical-hash' WHERE id = $1",
        [tamperedId],
      );
      await client.query(
        "ALTER TABLE private_core.article_revisions ENABLE TRIGGER USER",
      );
    });

    try {
      await expect(
        applyM04SealMigration(migratorPool, {
          verifyRevision: verifyArticleRevisionIntegrity,
        }),
      ).rejects.toThrow(/failed integrity verification/);

      // The gate aborted before the backfill: no seeded row was sealed.
      // On a database where 005 never committed, the seal columns do not
      // exist at all (the migration runs in one transaction) — that also
      // means nothing was sealed.
      const hasSealColumns = await withCoreOwner(async (client) => {
        const result = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'private_core'
               AND table_name = 'article_revisions'
               AND column_name = 'sealed_at'
           ) AS exists`,
        );
        return result.rows[0]!.exists;
      });
      let unsealed = 3;
      if (hasSealColumns) {
        unsealed = await withCoreOwner(async (client) => {
          const result = await client.query<{ count: string }>(
            `SELECT count(*)::text AS count
               FROM private_core.article_revisions
              WHERE id = ANY($1::uuid[])
                AND sealed_at IS NULL
                AND integrity_version = 'v1'`,
            [[revisionA1Id, revisionA2Id, revisionB1Id]],
          );
          return Number(result.rows[0]!.count);
        });
      }
      expect(unsealed).toBe(3);
    } finally {
      await withCoreOwner(async (client) => {
        await client.query(
          "ALTER TABLE private_core.article_revisions DISABLE TRIGGER USER",
        );
        await client.query(
          "DELETE FROM private_core.article_revisions WHERE id = $1",
          [tamperedId],
        );
        await client.query(
          "ALTER TABLE private_core.article_revisions ENABLE TRIGGER USER",
        );
      });
    }
  }, 120_000);

  it("verifies, then seals legacy rows as v1 without blessing them", async () => {
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });

    const rows = await withCoreOwner(async (client) => {
      const result = await client.query<{
        id: string;
        integrity_version: string;
        sealed_at: Date | null;
        sealed_digest: string | null;
        attribution_manifest: unknown;
      }>(
        `SELECT id, integrity_version, sealed_at, sealed_digest, attribution_manifest
           FROM private_core.article_revisions
          ORDER BY article_id, revision_no`,
      );
      return result.rows;
    });

    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.integrity_version).toBe("v1");
      expect(row.sealed_at).not.toBeNull();
      expect(row.sealed_digest).toBeNull();
      expect(row.attribution_manifest).toBeNull();
    }

    // Legacy sealed rows still pass the content-only verifier.
    for (const row of rows) {
      const verdict = await withCoreOwner(async (client) => {
        const result = await client.query(
          `SELECT schema_version AS "schemaVersion", content, title, summary,
                  seo_title AS "seoTitle", seo_description AS "seoDescription",
                  article_type AS "articleType", risk_flags AS "riskFlags",
                  embargo_at AS "embargoAt", content_hash AS "contentHash"
             FROM private_core.article_revisions WHERE id = $1`,
          [row.id],
        );
        return verifyArticleRevisionIntegrity(result.rows[0]!);
      });
      expect(verdict.ok).toBe(true);
    }
  }, 120_000);

  it("re-applies 005 idempotently and installs one seal guard per table", async () => {
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });

    const triggers = await withCoreOwner(async (client) => {
      const result = await client.query<{ tgname: string }>(
        `SELECT t.tgname
           FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'private_core' AND NOT t.tgisinternal
            AND t.tgname IN (
              'article_revisions_lineage_trg',
              'revision_contributors_sealed_trg',
              'revision_authors_sealed_trg'
            )
          ORDER BY t.tgname`,
      );
      return result.rows.map((row) => row.tgname);
    });
    expect(triggers).toEqual([
      "article_revisions_lineage_trg",
      "revision_authors_sealed_trg",
      "revision_contributors_sealed_trg",
    ]);

    const functions = await withCoreOwner(async (client) => {
      const result = await client.query<{ proname: string }>(
        `SELECT p.proname
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'private_core'
            AND p.proname IN ('enforce_revision_ancestry', 'enforce_attribution_seal')
          ORDER BY p.proname`,
      );
      return result.rows.map((row) => row.proname);
    });
    expect(functions).toEqual([
      "enforce_attribution_seal",
      "enforce_revision_ancestry",
    ]);
  }, 120_000);

  it("rejects late attribution writes into sealed newest and superseded revisions as cms_runtime", async () => {
    const lateUserId = await insertUser(
      "M04 Late",
      "m04.late@infobanglibali.test",
      "staff",
    );
    const lateProfileId = await insertProfile(
      lateUserId,
      "M04 Late",
      "m04-late",
    );

    const newestContributor = await capturePgError(() =>
      cmsPool.query(
        "INSERT INTO private_core.revision_contributors (revision_id, user_id) VALUES ($1, $2)",
        [revisionA2Id, lateUserId],
      ),
    );
    expect(newestContributor?.code).toBe("23514");

    const supersededContributor = await capturePgError(() =>
      cmsPool.query(
        "INSERT INTO private_core.revision_contributors (revision_id, user_id) VALUES ($1, $2)",
        [revisionA1Id, lateUserId],
      ),
    );
    expect(supersededContributor?.code).toBe("23514");

    const newestAuthor = await capturePgError(() =>
      cmsPool.query(
        "INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order) VALUES ($1, $2, $3)",
        [revisionA2Id, lateProfileId, 9],
      ),
    );
    expect(newestAuthor?.code).toBe("23514");

    const supersededAuthor = await capturePgError(() =>
      cmsPool.query(
        "INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order) VALUES ($1, $2, $3)",
        [revisionA1Id, lateProfileId, 9],
      ),
    );
    expect(supersededAuthor?.code).toBe("23514");
  }, 120_000);

  it("permits the legitimate in-transaction creation and seal flow", async () => {
    const client = await cmsPool.connect();
    let articleId: string;
    let revision1Id: string;
    let revision2Id: string;
    try {
      await client.query("BEGIN");
      const article = await client.query<{ id: string }>(
        `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
         VALUES ('m04-txn-created', $1, 'desk:bangli')
         RETURNING id`,
        [ownerUserId],
      );
      articleId = article.rows[0]!.id;

      const revision1 = await client.query<{ id: string }>(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, content, title, content_hash, creator_user_id)
         VALUES ($1, 1, '{"version":1,"blocks":[]}'::jsonb, 'Txn revision 1', 'txn-hash-1', $2)
         RETURNING id`,
        [articleId, editorUserId],
      );
      revision1Id = revision1.rows[0]!.id;
      await client.query(
        "INSERT INTO private_core.revision_contributors (revision_id, user_id) VALUES ($1, $2)",
        [revision1Id, editorUserId],
      );
      await client.query(
        "INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order) VALUES ($1, $2, 0)",
        [revision1Id, editorProfileId],
      );
      await client.query(
        `UPDATE private_core.article_revisions
            SET sealed_at = now(),
                integrity_version = 'v2',
                sealed_digest = 'sealed-digest-1',
                attribution_manifest = $2::jsonb
          WHERE id = $1`,
        [
          revision1Id,
          JSON.stringify({
            authors: [editorUserId],
            contributors: [editorUserId],
          }),
        ],
      );
      await client.query(
        "UPDATE private_core.articles SET working_revision_id = $2 WHERE id = $1",
        [articleId, revision1Id],
      );
      await client.query("COMMIT");

      // A later revision of the same article may use the sealed earlier one.
      await client.query("BEGIN");
      const revision2 = await client.query<{ id: string }>(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, base_revision_id, content, title, content_hash, creator_user_id)
         VALUES ($1, 2, $2, '{"version":1,"blocks":[]}'::jsonb, 'Txn revision 2', 'txn-hash-2', $3)
         RETURNING id`,
        [articleId, revision1Id, editorUserId],
      );
      revision2Id = revision2.rows[0]!.id;
      await client.query(
        "INSERT INTO private_core.revision_contributors (revision_id, user_id) VALUES ($1, $2)",
        [revision2Id, editorUserId],
      );
      await client.query(
        "INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order) VALUES ($1, $2, 0)",
        [revision2Id, editorProfileId],
      );
      await client.query(
        `UPDATE private_core.article_revisions
            SET sealed_at = now(),
                integrity_version = 'v2',
                sealed_digest = 'sealed-digest-2',
                attribution_manifest = $2::jsonb
          WHERE id = $1`,
        [
          revision2Id,
          JSON.stringify({
            authors: [editorUserId],
            contributors: [editorUserId],
          }),
        ],
      );
      await client.query(
        "UPDATE private_core.articles SET working_revision_id = $2 WHERE id = $1",
        [articleId, revision2Id],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    const sealed = await cmsPool.query<{
      integrity_version: string;
      sealed_at: Date | null;
      sealed_digest: string | null;
    }>(
      `SELECT integrity_version, sealed_at, sealed_digest
         FROM private_core.article_revisions WHERE id = $1`,
      [revision2Id!],
    );
    expect(sealed.rows[0]!.integrity_version).toBe("v2");
    expect(sealed.rows[0]!.sealed_at).not.toBeNull();
    expect(sealed.rows[0]!.sealed_digest).toBe("sealed-digest-2");

    const manifest = await cmsPool.query<{ attribution_manifest: unknown }>(
      "SELECT attribution_manifest FROM private_core.article_revisions WHERE id = $1",
      [revision2Id!],
    );
    expect(manifest.rows[0]!.attribution_manifest).toEqual({
      authors: [editorUserId],
      contributors: [editorUserId],
    });
  }, 120_000);

  it("rejects a seal manifest that contradicts live attribution", async () => {
    const client = await cmsPool.connect();
    try {
      await client.query("BEGIN");
      const article = await client.query<{ id: string }>(
        `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
         VALUES ('m04-manifest-mismatch', $1, 'desk:bangli')
         RETURNING id`,
        [ownerUserId],
      );
      const revision = await client.query<{ id: string }>(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, content, title, content_hash, creator_user_id)
         VALUES ($1, 1, '{"version":1,"blocks":[]}'::jsonb, 'Manifest mismatch', 'mismatch-hash', $2)
         RETURNING id`,
        [article.rows[0]!.id, editorUserId],
      );
      await client.query(
        "INSERT INTO private_core.revision_contributors (revision_id, user_id) VALUES ($1, $2)",
        [revision.rows[0]!.id, editorUserId],
      );

      const mismatch = await capturePgError(() =>
        client.query(
          `UPDATE private_core.article_revisions
              SET sealed_at = now(),
                  integrity_version = 'v2',
                  sealed_digest = 'mismatch-digest',
                  attribution_manifest = '{"authors":[],"contributors":[]}'::jsonb
            WHERE id = $1`,
          [revision.rows[0]!.id],
        ),
      );
      expect(mismatch?.code).toBe("23514");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }, 120_000);

  it("rejects reopening a sealed revision", async () => {
    const unseal = await capturePgError(() =>
      cmsPool.query(
        "UPDATE private_core.article_revisions SET sealed_at = NULL WHERE id = $1",
        [revisionA1Id],
      ),
    );
    expect(unseal?.code).toBe("23514");

    const newDigest = await capturePgError(() =>
      cmsPool.query(
        "UPDATE private_core.article_revisions SET sealed_digest = 'replacement' WHERE id = $1",
        [revisionA1Id],
      ),
    );
    expect(newDigest?.code).toBe("23514");

    const contentRewrite = await capturePgError(() =>
      cmsPool.query(
        "UPDATE private_core.article_revisions SET title = 'rewritten' WHERE id = $1",
        [revisionA1Id],
      ),
    );
    expect(contentRewrite).not.toBeNull();
  }, 120_000);

  it("rejects every bad ancestry shape at the database", async () => {
    const insertRaw = (values: {
      id?: string;
      articleId: string;
      revisionNo: number;
      baseRevisionId?: string | null;
      title: string;
      hash?: string;
    }) => {
      const id = values.id ?? randomUUID();
      return cmsPool.query(
        `INSERT INTO private_core.article_revisions
           (id, article_id, revision_no, base_revision_id, content, title, content_hash, creator_user_id)
         VALUES ($1, $2, $3, $4, '{"version":1,"blocks":[]}'::jsonb, $5, $6, $7)`,
        [
          id,
          values.articleId,
          values.revisionNo,
          values.baseRevisionId ?? null,
          values.title,
          values.hash ?? "ancestry-hash",
          editorUserId,
        ],
      );
    };

    // Self-reference cannot resolve to an earlier sealed revision.
    const selfId = randomUUID();
    const selfRef = await capturePgError(() =>
      insertRaw({
        id: selfId,
        articleId: articleBId,
        revisionNo: 2,
        baseRevisionId: selfId,
        title: "Self reference",
      }),
    );
    expect(selfRef?.code).toBe("23514");

    // Revision 1 must not have a base.
    const articleCId = await insertArticle({
      slug: "m04-ancestry-c",
      ownerUserId,
    });
    const revOneWithBase = await capturePgError(() =>
      cmsPool.query(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, base_revision_id, content, title, content_hash, creator_user_id)
         VALUES ($1, 1, $2, '{"version":1,"blocks":[]}'::jsonb, 'Rev one with base', 'ancestry-hash', $3)`,
        [articleCId, revisionA1Id, editorUserId],
      ),
    );
    expect(revOneWithBase?.code).toBe("23514");

    // The base must already be sealed.
    const articleDId = await insertArticle({
      slug: "m04-ancestry-d",
      ownerUserId,
    });
    const revisionD1Id = await insertRevision({
      articleId: articleDId,
      revisionNo: 1,
      text: "Delta satu.",
      creatorUserId: editorUserId,
    });
    const baseUnsealed = await capturePgError(() =>
      insertRaw({
        articleId: articleDId,
        revisionNo: 2,
        baseRevisionId: revisionD1Id,
        title: "Base unsealed",
      }),
    );
    expect(baseUnsealed?.code).toBe("23514");

    // The base must be strictly earlier.
    const baseNewer = await capturePgError(() =>
      insertRaw({
        articleId: articleAId,
        revisionNo: 2,
        baseRevisionId: revisionA2Id,
        title: "Base not earlier",
      }),
    );
    expect(baseNewer?.code).toBe("23514");

    // Forks/skips are rejected: the base must be the immediately previous
    // revision (rev 3 may not descend from rev 1 while rev 2 exists).
    const skipBase = await capturePgError(() =>
      insertRaw({
        articleId: articleAId,
        revisionNo: 3,
        baseRevisionId: revisionA1Id,
        title: "Skip base",
      }),
    );
    expect(skipBase?.code).toBe("23514");

    // The base must belong to the same article.
    const crossArticle = await capturePgError(() =>
      insertRaw({
        articleId: articleBId,
        revisionNo: 3,
        baseRevisionId: revisionA1Id,
        title: "Cross article base",
      }),
    );
    expect(crossArticle?.code).toBe("23514");

    // The working pointer must not reference an unsealed revision of this article.
    const unsealedPointer = await capturePgError(() =>
      cmsPool.query(
        "UPDATE private_core.articles SET working_revision_id = $2 WHERE id = $1",
        [articleDId, revisionD1Id],
      ),
    );
    expect(unsealedPointer?.code).toBe("23514");

    // The working pointer must stay inside the article.
    const crossPointer = await capturePgError(() =>
      cmsPool.query(
        "UPDATE private_core.articles SET working_revision_id = $2 WHERE id = $1",
        [articleBId, revisionA2Id],
      ),
    );
    expect(crossPointer?.code).toBe("23514");
  }, 120_000);

  it("handles hash versions explicitly at insert and seal time", async () => {
    const articleEId = await insertArticle({
      slug: "m04-hash-version",
      ownerUserId,
    });

    // Post-migration v1 inserts are forbidden: v1 is reserved for verified
    // legacy backfill rows.
    const forgedV1 = await capturePgError(() =>
      cmsPool.query(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, content, title, content_hash,
            creator_user_id, integrity_version)
         VALUES ($1, 1, '{"version":1,"blocks":[]}'::jsonb, 'Forged v1',
                 'forged-v1-hash', $2, 'v1')`,
        [articleEId, editorUserId],
      ),
    );
    expect(forgedV1?.code).toBe("23514");

    // A fake legacy sealed row (sealed_at set, no digest) is rejected.
    const fakeLegacy = await capturePgError(() =>
      insertRevision({
        articleId: articleEId,
        revisionNo: 1,
        text: "Fake legacy.",
        creatorUserId: editorUserId,
        sealedAt: true,
      }),
    );
    expect(fakeLegacy?.code).toBe("23514");

    // v2 without a seal is rejected by the shape constraint.
    const unsealedV2 = await capturePgError(() =>
      insertRevision({
        articleId: articleEId,
        revisionNo: 1,
        text: "Unsealed v2.",
        creatorUserId: editorUserId,
        integrityVersion: "v2",
        sealedDigest: "digest",
        attributionManifest: { authors: [], contributors: [] },
      }),
    );
    expect(unsealedV2?.code).toBe("23514");

    // Sealing must set v2, digest and manifest in one update.
    const revisionE1Id = await insertRevision({
      articleId: articleEId,
      revisionNo: 1,
      text: "Epsilon satu.",
      creatorUserId: editorUserId,
    });
    const v1Seal = await capturePgError(() =>
      cmsPool.query(
        "UPDATE private_core.article_revisions SET sealed_at = now() WHERE id = $1",
        [revisionE1Id],
      ),
    );
    expect(v1Seal?.code).toBe("23514");

    const missingDigest = await capturePgError(() =>
      cmsPool.query(
        `UPDATE private_core.article_revisions
            SET sealed_at = now(), integrity_version = 'v2'
          WHERE id = $1`,
        [revisionE1Id],
      ),
    );
    expect(missingDigest?.code).toBe("23514");
  }, 120_000);
});
