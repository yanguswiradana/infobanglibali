import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  applyM03ArticleMigration,
  applyM03IntegrityMigration,
  applyM04ApprovalMigration,
  applyM04AssignmentsReviewsMigration,
  applyM04PublicationMigration,
  applyM04SchedulesFreezeMigration,
  applyM04SealMigration,
  applyM06ClassificationMigration,
  applyM06TaxonomyMigration,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  assertClassificationComplete,
  checkClassificationCompleteness,
  createTaxonomyService,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type TaxonomyService,
} from "../packages/auth/src/server.js";

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let service: TaxonomyService;

let adminA: AuthenticatedContext;
let adminB: AuthenticatedContext;
let adminStale: AuthenticatedContext;
let staff: AuthenticatedContext;
let owner: AuthenticatedContext;
let adminAUserId: string;
let adminBUserId: string;

function future(ms = 60 * 60 * 1000) {
  return new Date(Date.now() + ms);
}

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

async function resetTables(): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query(`
      DO $$
      DECLARE target text;
      BEGIN
        FOREACH target IN ARRAY ARRAY[
          'private_core.taxonomy_merge_proposals',
          'private_core.redirects',
          'private_core.tag_aliases',
          'private_core.tags',
          'private_core.regions',
          'private_core.categories',
          'private_core.revision_categories',
          'private_core.revision_regions',
          'private_core.revision_tags',
          'private_core.assignments',
          'private_core.reviews',
          'private_core.approvals',
          'private_core.publication_schedules',
          'private_core.publication_events',
          'private_core.corrections',
          'private_core.withdrawals',
          'private_core.synthetic_projection',
          'private_core.outbox',
          'private_core.emergency_controls',
          'private_core.emergency_unfreeze_approvals',
          'private_core.revision_authors',
          'private_core.revision_contributors',
          'private_core.revision_workflow',
          'private_core.article_revisions',
          'private_core.articles',
          'private_core.editorial_profiles',
          'private_core.authorization_changes',
          'private_core.user_invitations',
          'private_core.sessions',
          'private_core.auth_two_factors',
          'private_core.auth_accounts',
          'private_core.auth_verifications',
          'private_core.auth_rate_limits',
          'private_core.system_initialization_state',
          'private_core.role_grants',
          'private_core.users'
        ]
        LOOP
          IF to_regclass(target) IS NOT NULL THEN
            EXECUTE format('TRUNCATE TABLE %s RESTART IDENTITY CASCADE', target);
          END IF;
        END LOOP;
      END
      $$;
    `);
  });
  await withCoreOwner(async (client) => {
    await client.query("SET ROLE audit_owner");
    await client.query("TRUNCATE TABLE audit.audit_events RESTART IDENTITY");
    await client.query("RESET ROLE");
  });
}

async function seedUser(input: {
  email: string;
  name: string;
  accountTier: "owner" | "admin" | "staff";
  role: "owner" | "admin" | "staff";
  scopeType: "org" | "desk" | "own" | "assigned";
  scopeKey?: string;
  mfaAgeMs?: number;
}): Promise<{ ctx: AuthenticatedContext; userId: string; grantId: string }> {
  return withCoreOwner(async (client) => {
    const user = await client.query<{ id: string }>(
      `INSERT INTO private_core.users (name, email, status, account_tier, switch_eligible, two_factor_enabled)
       VALUES ($1, $2, 'active', $3, $4, true) RETURNING id`,
      [
        input.name,
        input.email,
        input.accountTier,
        input.accountTier === "owner",
      ],
    );
    const userId = user.rows[0]!.id;
    const scopeKey =
      input.scopeKey ?? (input.scopeType === "own" ? userId : "org");
    const grant = await client.query<{ id: string }>(
      `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [userId, input.role, input.scopeType, scopeKey],
    );
    const grantId = grant.rows[0]!.id;
    await client.query(
      "UPDATE private_core.users SET home_grant_id = $2 WHERE id = $1",
      [userId, grantId],
    );
    const mfaVerifiedAt = new Date(Date.now() - (input.mfaAgeMs ?? 0));
    const session = await client.query<{ id: string }>(
      `INSERT INTO private_core.sessions (
         user_id, token, expires_at, absolute_expires_at, active_grant_id,
         authz_epoch, mfa_verified_at, last_activity_at
       ) VALUES ($1, $2, now() + interval '1 hour', now() + interval '2 hours', $3, 1, $4, now())
       RETURNING id`,
      [userId, randomUUID(), grantId, mfaVerifiedAt],
    );
    const now = new Date();
    return {
      userId,
      grantId,
      ctx: {
        requestId: `req-${randomUUID()}`,
        actor: {
          id: userId,
          email: input.email,
          name: input.name,
          status: "active",
          accountTier: input.accountTier,
          switchEligible: input.accountTier === "owner",
          homeGrantId: grantId,
          authzEpoch: 1,
          twoFactorEnabled: true,
          version: 1,
        },
        session: {
          id: session.rows[0]!.id,
          userId,
          activeGrantId: grantId,
          authzEpoch: 1,
          expiresAt: future(),
          absoluteExpiresAt: future(2 * 60 * 60 * 1000),
          lastActivityAt: now,
          mfaVerifiedAt,
          revokedAt: null,
        },
        activeGrant: {
          id: grantId,
          userId,
          role: input.role,
          scopeType: input.scopeType,
          scopeKey,
          revokedAt: null,
        },
        now,
      },
    };
  });
}

async function createArticleRevision(input: {
  slug: string;
  ownerUserId: string;
  sealed?: boolean;
  reviewState?: "draft" | "in_review" | "approved";
}): Promise<{ articleId: string; revisionId: string }> {
  return withCoreOwner(async (client) => {
    const article = await client.query<{ id: string }>(
      `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
       VALUES ($1, $2, 'desk:bangli') RETURNING id`,
      [input.slug, input.ownerUserId],
    );
    const articleId = article.rows[0]!.id;
    const revision = await client.query<{ id: string }>(
      `INSERT INTO private_core.article_revisions
         (article_id, revision_no, schema_version, content, title, content_hash, creator_user_id)
       VALUES ($1, 1, 'cms-blocks/1', '{"version":1,"blocks":[]}'::jsonb, $2, $3, $4)
       RETURNING id`,
      [articleId, `Artikel ${input.slug}`, "a".repeat(64), input.ownerUserId],
    );
    const revisionId = revision.rows[0]!.id;
    await client.query(
      `INSERT INTO private_core.revision_workflow (revision_id, review_state)
       VALUES ($1, $2)`,
      [revisionId, input.reviewState ?? "draft"],
    );
    if (input.sealed) {
      await client.query(
        `UPDATE private_core.article_revisions
            SET sealed_at = now(), integrity_version = 'v2',
                sealed_digest = $2,
                attribution_manifest = '{"authors":[],"contributors":[]}'::jsonb
          WHERE id = $1`,
        [revisionId, "b".repeat(64)],
      );
    }
    return { articleId, revisionId };
  });
}

async function expectAuthError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ status, code });
}

async function createCategory(
  ctx: AuthenticatedContext,
  slug: string,
  name = `Kategori ${slug}`,
  parentId?: string | null,
) {
  return service.createCategory(ctx, { slug, name, parentId });
}

async function createTag(
  ctx: AuthenticatedContext,
  slug: string,
  name: string,
) {
  return service.createTag(ctx, { slug, name });
}

async function hasHierarchyCycle(
  table: "categories" | "regions",
): Promise<boolean> {
  const result = await cmsPool.query<{ cycle: boolean }>(
    `WITH RECURSIVE walk AS (
       SELECT c.id, c.parent_id, ARRAY[c.id] AS path
         FROM private_core.${table} c
       UNION ALL
       SELECT c.id, c.parent_id, walk.path || c.id
         FROM private_core.${table} c
         JOIN walk ON c.id = walk.parent_id
        WHERE NOT c.id = ANY(walk.path)
     )
     SELECT EXISTS (
       SELECT 1 FROM walk WHERE parent_id = ANY(path)
     ) AS cycle`,
  );
  return result.rows[0]!.cycle;
}

describe("M06 taxonomy and classification", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M06 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 6 });
    // Pre-migration truncate: earlier Batch 2 suites in the shared disposable
    // DB leave sealed v3 rows behind, and re-applying 005 (v2-only shape
    // check) over them fails. Guarded by to_regclass so a fresh database is
    // a no-op. Mirrors tests/m05m06-v3-lineage.test.ts.
    await withCoreOwner(async (client) => {
      await client.query(`
        DO $$
        DECLARE target text;
        BEGIN
          FOREACH target IN ARRAY ARRAY[
            'private_core.taxonomy_merge_proposals',
            'private_core.redirects',
            'private_core.tag_aliases',
            'private_core.revision_tags',
            'private_core.revision_regions',
            'private_core.revision_categories',
            'private_core.tags',
            'private_core.regions',
            'private_core.categories',
            'private_core.media_processing_jobs',
            'private_core.revision_media',
            'private_core.media_variants',
            'private_core.media_upload_intents',
            'private_core.media_assets',
            'private_core.assignments',
            'private_core.reviews',
            'private_core.approvals',
            'private_core.publication_schedules',
            'private_core.publication_events',
            'private_core.corrections',
            'private_core.withdrawals',
            'private_core.synthetic_projection',
            'private_core.outbox',
            'private_core.emergency_controls',
            'private_core.emergency_unfreeze_approvals',
            'private_core.revision_authors',
            'private_core.revision_contributors',
            'private_core.revision_workflow',
            'private_core.article_revisions',
            'private_core.articles',
            'private_core.editorial_profiles',
            'private_core.authorization_changes',
            'private_core.user_invitations',
            'private_core.sessions',
            'private_core.auth_two_factors',
            'private_core.auth_accounts',
            'private_core.auth_verifications',
            'private_core.auth_rate_limits',
            'private_core.system_initialization_state',
            'private_core.role_grants',
            'private_core.users'
          ]
          LOOP
            IF to_regclass(target) IS NOT NULL THEN
              EXECUTE format('TRUNCATE TABLE %s RESTART IDENTITY CASCADE', target);
            END IF;
          END LOOP;
        END
        $$;
      `);
    });
    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await applyM04AssignmentsReviewsMigration(migratorPool);
    await applyM04ApprovalMigration(migratorPool);
    await applyM04SchedulesFreezeMigration(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await resetTables();

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    service = createTaxonomyService({ db });

    const a = await seedUser({
      email: "m06-admin-a@infobanglibali.test",
      name: "Admin A",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
    });
    const b = await seedUser({
      email: "m06-admin-b@infobanglibali.test",
      name: "Admin B",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
    });
    const stale = await seedUser({
      email: "m06-admin-stale@infobanglibali.test",
      name: "Admin Stale",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      mfaAgeMs: 10 * 60 * 1000,
    });
    const s = await seedUser({
      email: "m06-staff@infobanglibali.test",
      name: "Staff M06",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
    });
    const o = await seedUser({
      email: "m06-owner@infobanglibali.test",
      name: "Owner M06",
      accountTier: "owner",
      role: "owner",
      scopeType: "org",
      scopeKey: "org",
    });
    adminA = a.ctx;
    adminB = b.ctx;
    adminStale = stale.ctx;
    staff = s.ctx;
    owner = o.ctx;
    adminAUserId = a.userId;
    adminBUserId = b.userId;
  }, 180_000);

  afterAll(async () => {
    try {
      await resetTables();
    } catch {
      // Teardown must not mask a real failure.
    } finally {
      await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
    }
  }, 180_000);

  describe("TAX-01 categories and regions", () => {
    it("persists stable identities, validated slugs/codes and plain text", async () => {
      const root = await createCategory(adminA, "bangli", "Bangli");
      const child = await createCategory(
        adminA,
        "kintamani",
        "Kintamani",
        root.id,
      );
      expect(root.id).toBeTruthy();
      expect(child.parentId).toBe(root.id);
      expect((await service.getTerm(adminA, "category", root.id)).id).toBe(
        root.id,
      );

      await expectAuthError(
        service.createCategory(adminA, {
          slug: "Bangli IB",
          name: "Bangli IB",
        }),
        422,
        "INVALID_SLUG",
      );
      await expectAuthError(
        createCategory(adminA, "bangli", "Bangli Duplikat"),
        409,
        "SLUG_CONFLICT",
      );

      const region = await service.createRegion(adminA, {
        slug: "kabupaten-bangli",
        name: "Kabupaten Bangli",
        adminCode: "ID-51.04",
      });
      expect(region.adminCode).toBe("ID-51.04");
      await expectAuthError(
        service.createRegion(adminA, {
          slug: "kabupaten-bangli-lain",
          name: "Kabupaten Bangli Lain",
          adminCode: "ID-51.04",
        }),
        409,
        "ADMIN_CODE_CONFLICT",
      );
      await expectAuthError(
        service.createRegion(adminA, {
          slug: "kabupaten-x",
          name: "Kabupaten X",
          adminCode: "ID 51 04",
        }),
        422,
        "INVALID_ADMIN_CODE",
      );
      await expectAuthError(
        service.createCategory(adminA, {
          slug: "berita-html",
          name: "<script>alert(1)</script>",
        }),
        422,
        "INVALID_TERM_TEXT",
      );
      await expectAuthError(
        service.createCategory(adminA, {
          slug: "berita-url",
          name: "Kunjungi https://example.test",
        }),
        422,
        "INVALID_TERM_TEXT",
      );
    });

    it("rejects missing parents, self-parents, depth overflow and cycles", async () => {
      await expectAuthError(
        createCategory(adminA, "yatim", "Yatim", randomUUID()),
        422,
        "INVALID_PARENT",
      );

      const root = await createCategory(adminA, "root-dalam", "Root Dalam");
      const level1 = await createCategory(
        adminA,
        "level-satu",
        "Level Satu",
        root.id,
      );
      const level2 = await createCategory(
        adminA,
        "level-dua",
        "Level Dua",
        level1.id,
      );
      await expectAuthError(
        createCategory(adminA, "level-tiga", "Level Tiga", level2.id),
        422,
        "HIERARCHY_TOO_DEEP",
      );

      await expectAuthError(
        service.updateTerm(adminA, "category", level2.id, {
          expectedVersion: level2.version,
          parentId: level2.id,
        }),
        422,
        "SELF_PARENT",
      );
      await expectAuthError(
        service.updateTerm(adminA, "category", level1.id, {
          expectedVersion: level1.version,
          parentId: level2.id,
        }),
        409,
        "HIERARCHY_CYCLE",
      );

      const province = await service.createRegion(adminA, {
        slug: "provinsi-bali",
        name: "Provinsi Bali",
        adminCode: "ID-51",
      });
      const regency = await service.createRegion(adminA, {
        slug: "kabupaten-bangli-r",
        name: "Kabupaten Bangli",
        adminCode: "ID-51.04.02",
        parentId: province.id,
      });
      const district = await service.createRegion(adminA, {
        slug: "kecamatan-kintamani",
        name: "Kecamatan Kintamani",
        adminCode: "ID-51.04.02.01",
        parentId: regency.id,
      });
      const village = await service.createRegion(adminA, {
        slug: "desa-catur",
        name: "Desa Catur",
        adminCode: "ID-51.04.02.01.2001",
        parentId: district.id,
      });
      await expectAuthError(
        service.createRegion(adminA, {
          slug: "dusun-catur",
          name: "Dusun Catur",
          adminCode: "ID-51.04.02.01.2001.01",
          parentId: village.id,
        }),
        422,
        "HIERARCHY_TOO_DEEP",
      );
      expect(await hasHierarchyCycle("regions")).toBe(false);
    });

    it("serializes concurrent moves so a cycle cannot commit", async () => {
      const a = await createCategory(adminA, "konkuren-a", "Konkuren A");
      const b = await createCategory(adminA, "konkuren-b", "Konkuren B");

      const results = await Promise.allSettled([
        service.updateTerm(adminA, "category", a.id, {
          expectedVersion: a.version,
          parentId: b.id,
        }),
        service.updateTerm(adminA, "category", b.id, {
          expectedVersion: b.version,
          parentId: a.id,
        }),
      ]);
      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(await hasHierarchyCycle("categories")).toBe(false);
    });

    it("bounds list reads and paginates deterministically", async () => {
      for (let i = 0; i < 3; i += 1) {
        await createCategory(
          adminA,
          `baca-${i}`,
          `Baca ${i}`,
          (await createCategory(adminA, `induk-baca-${i}`, `Induk Baca ${i}`))
            .id,
        );
      }
      const first = await service.listTerms(adminA, "category", {
        limit: 2,
        state: "active",
      });
      expect(first.items.length).toBe(2);
      expect(first.nextCursor).toBeTruthy();
      const second = await service.listTerms(adminA, "category", {
        limit: 2,
        state: "active",
        cursor: first.nextCursor,
      });
      expect(second.items.length).toBeGreaterThan(0);
      expect(second.items[0]!.id > first.items[1]!.id).toBe(true);

      const clamped = await service.listTerms(adminA, "category", {
        limit: 1000,
      });
      expect(clamped.items.length).toBeLessThanOrEqual(100);
    });

    it("denies Owner and Staff term writes", async () => {
      await expectAuthError(
        createCategory(owner, "owner-denied", "Owner Denied"),
        403,
        "PERMISSION_DENIED",
      );
      await expectAuthError(
        createCategory(staff, "staff-denied", "Staff Denied"),
        403,
        "PERMISSION_DENIED",
      );
    });
  });

  describe("TAX-02 controlled tags, suggestions and aliases", () => {
    it("preserves Indonesian/Balinese Unicode while normalizing uniqueness", async () => {
      const tag = await createTag(adminA, "budaya-bali", "Budaya Bali ᬩᬮᬶ");
      expect(tag.name).toBe("Budaya Bali ᬩᬮᬶ");
      await expectAuthError(
        createTag(adminA, "budaya-bali-lain", "  budaya   bali ᬩᬮᬶ "),
        409,
        "DUPLICATE_TAG",
      );
    });

    it("moderates staff suggestions and deduplicates", async () => {
      const suggested = await service.suggestTag(staff, {
        name: "Desa Adat",
      });
      expect(suggested.duplicate).toBe(false);
      expect(suggested.tag.state).toBe("suggested");

      const duplicate = await service.suggestTag(adminA, {
        name: "desa adat",
      });
      expect(duplicate.duplicate).toBe(true);
      expect(duplicate.tag.id).toBe(suggested.tag.id);

      const accepted = await service.moderateTagSuggestion(
        adminA,
        suggested.tag.id,
        { expectedVersion: suggested.tag.version, decision: "accept" },
      );
      expect(accepted.state).toBe("active");

      await expectAuthError(
        service.suggestTag(owner, { name: "Owner Suggest" }),
        403,
        "PERMISSION_DENIED",
      );
    });

    it("archives tags and rejects archived refs in classification", async () => {
      const tag = await createTag(adminA, "arsip-tag", "Arsip Tag");
      const archived = await service.archiveTerm(adminA, "tag", tag.id, {
        expectedVersion: tag.version,
        reason: "Duplikat",
      });
      expect(archived.state).toBe("archived");
      const { revisionId } = await createArticleRevision({
        slug: "arsip-ref",
        ownerUserId: adminAUserId,
      });
      await expectAuthError(
        service.setRevisionClassification(adminA, revisionId, {
          tagIds: [tag.id],
        }),
        422,
        "INACTIVE_TAG_REFERENCE",
      );
    });

    it("normalizes aliases, rejects exact and prefix namespace collisions", async () => {
      const target = await createTag(adminA, "pariwisata", "Pariwisata");
      const other = await createTag(adminA, "bali", "Bali");
      const alias = await service.createTagAlias(adminA, {
        namespace: "id",
        alias: "Wisata",
        tagId: target.id,
      });
      expect(alias.alias).toBe("wisata");
      const resolved = await service.resolveTagAlias(staff, "id", "WISATA");
      expect(resolved.tag.id).toBe(target.id);
      expect(resolved.matchedBy).toBe("alias");

      await expectAuthError(
        service.createTagAlias(adminA, {
          namespace: "id",
          alias: "wisata",
          tagId: target.id,
        }),
        409,
        "ALIAS_NAMESPACE_CYCLE",
      );
      await expectAuthError(
        service.createTagAlias(adminA, {
          namespace: "id",
          alias: "wisata-bali",
          tagId: target.id,
        }),
        409,
        "ALIAS_PREFIX_CONFLICT",
      );
      await expectAuthError(
        service.createTagAlias(adminA, {
          namespace: "id",
          alias: "bali",
          tagId: target.id,
        }),
        409,
        "ALIAS_NAMESPACE_CYCLE",
      );
      const unicodeAlias = await service.createTagAlias(adminA, {
        namespace: "ban",
        alias: "ᬩᬮᬶ ᬳᬸᬢᬭ",
        tagId: other.id,
      });
      expect(unicodeAlias.alias).toBe("ᬩᬮᬶ ᬳᬸᬢᬭ");
      expect(
        (await service.resolveTagAlias(staff, "ban", "ᬩᬮᬶ ᬳᬸᬢᬭ")).tag.id,
      ).toBe(other.id);
    });
  });

  describe("TAX-03 merge, redirects and archive", () => {
    it("requires proposer/approver independence and fresh step-up", async () => {
      const source = await createCategory(
        adminA,
        "merge-sumber",
        "Merge Sumber",
      );
      const target = await createCategory(
        adminA,
        "merge-target",
        "Merge Target",
      );
      const proposal = await service.proposeMerge(adminA, {
        kind: "category",
        sourceId: source.id,
        targetId: target.id,
      });
      expect(proposal.proposedByUserId).toBe(adminAUserId);
      expect(proposal.impact.revisions).toBe(0);

      await expectAuthError(
        service.mergeTerms(adminA, { proposalHash: proposal.proposalHash }),
        403,
        "SELF_APPROVAL_DENIED",
      );
      await expectAuthError(
        service.mergeTerms(owner, { proposalHash: proposal.proposalHash }),
        403,
        "CONDITIONAL_ADMIN_REQUIRED",
      );
      await expectAuthError(
        service.mergeTerms(adminStale, { proposalHash: proposal.proposalHash }),
        403,
        "STEP_UP_REQUIRED",
      );
    });

    it("merges under exact version binding, preserves memberships and redirects one hop", async () => {
      const source = await createCategory(adminA, "merge-asal", "Merge Asal");
      const child = await createCategory(
        adminA,
        "merge-anak",
        "Merge Anak",
        source.id,
      );
      const archivedChild = await service.archiveTerm(
        adminA,
        "category",
        child.id,
        { expectedVersion: child.version, reason: "uji dampak" },
      );
      expect(archivedChild.state).toBe("archived");
      const target = await createCategory(
        adminA,
        "merge-tujuan",
        "Merge Tujuan",
      );
      const { revisionId } = await createArticleRevision({
        slug: "merge-anggota",
        ownerUserId: adminAUserId,
      });
      await service.setRevisionClassification(adminA, revisionId, {
        primaryCategoryId: source.id,
      });

      const proposal = await service.proposeMerge(adminA, {
        kind: "category",
        sourceId: source.id,
        targetId: target.id,
      });
      expect(proposal.impact.revisions).toBe(1);
      expect(proposal.impact.descendants).toBe(1);

      const merged = await service.mergeTerms(adminB, {
        proposalHash: proposal.proposalHash,
      });
      expect(merged.source.id).toBe(source.id);
      expect(merged.source.state).toBe("archived");
      expect(merged.target.id).toBe(target.id);
      expect(merged.redirect.oldPath).toBe("/kategori/merge-asal");
      expect(merged.redirect.targetId).toBe(target.id);

      const membership = await cmsPool.query(
        "SELECT category_id FROM private_core.revision_categories WHERE revision_id = $1",
        [revisionId],
      );
      expect(membership.rows[0]!.category_id).toBe(source.id);

      const resolved = await service.resolveRedirect(
        adminA,
        "/kategori/merge-asal",
      );
      expect(resolved.targetId).toBe(target.id);
      expect(resolved.targetState).toBe("active");

      await expectAuthError(
        service.mergeTerms(adminB, { proposalHash: proposal.proposalHash }),
        409,
        "MERGE_PROPOSAL_NOT_PENDING",
      );
    });

    it("rejects stale proposals, redirect chains and external paths", async () => {
      const source = await createCategory(adminA, "stale-asal", "Stale Asal");
      const target = await createCategory(
        adminA,
        "stale-target",
        "Stale Target",
      );
      const proposal = await service.proposeMerge(adminA, {
        kind: "category",
        sourceId: source.id,
        targetId: target.id,
      });
      await service.updateTerm(adminA, "category", target.id, {
        expectedVersion: target.version,
        name: "Stale Target Baru",
      });
      await expectAuthError(
        service.mergeTerms(adminB, { proposalHash: proposal.proposalHash }),
        409,
        "MERGE_PROPOSAL_STALE",
      );

      const t1 = await createCategory(adminA, "rantai-satu", "Rantai Satu");
      const t2 = await createCategory(adminA, "rantai-dua", "Rantai Dua");
      const t3 = await createCategory(adminA, "rantai-tiga", "Rantai Tiga");
      await service.createRedirect(adminA, {
        namespace: "taxonomy-category",
        oldPath: "/kategori/rantai-dua",
        targetKind: "category",
        targetId: t3.id,
      });
      await expectAuthError(
        service.createRedirect(adminA, {
          namespace: "taxonomy-category",
          oldPath: "/kategori/lama",
          targetKind: "category",
          targetId: t2.id,
        }),
        409,
        "REDIRECT_CHAIN_REJECTED",
      );
      await expectAuthError(
        service.createRedirect(adminA, {
          namespace: "taxonomy-category",
          oldPath: "https://evil.example/path",
          targetKind: "category",
          targetId: t1.id,
        }),
        422,
        "INVALID_REDIRECT_PATH",
      );
    });

    it("archives a category only after active children are cleared", async () => {
      const root = await createCategory(adminA, "arsip-induk", "Arsip Induk");
      const child = await createCategory(
        adminA,
        "arsip-anak",
        "Arsip Anak",
        root.id,
      );
      await expectAuthError(
        service.archiveTerm(adminA, "category", root.id, {
          expectedVersion: root.version,
          reason: "uji",
        }),
        409,
        "HAS_ACTIVE_CHILDREN",
      );
      const archivedChild = await service.archiveTerm(
        adminA,
        "category",
        child.id,
        { expectedVersion: child.version, reason: "uji" },
      );
      expect(archivedChild.state).toBe("archived");
    });
  });

  describe("TAX-04 revision classification", () => {
    it("enforces primary/secondary/tag limits and supports replace pre-seal", async () => {
      const primary = await createCategory(
        adminA,
        "kelas-utama",
        "Kelas Utama",
      );
      const secondary = await createCategory(adminA, "kelas-dua", "Kelas Dua");
      const third = await createCategory(adminA, "kelas-tiga", "Kelas Tiga");
      const fourth = await createCategory(adminA, "kelas-empat", "Kelas Empat");
      const fifth = await createCategory(adminA, "kelas-lima", "Kelas Lima");
      const region = await service.createRegion(adminA, {
        slug: "wilayah-utama",
        name: "Wilayah Utama",
        adminCode: "ID-51.04.99",
      });
      const tags = [];
      for (let i = 0; i < 10; i += 1) {
        tags.push(await createTag(adminA, `tag-uji-${i}`, `Tag Uji ${i}`));
      }
      const { revisionId } = await createArticleRevision({
        slug: "klasifikasi-utama",
        ownerUserId: adminAUserId,
      });

      const saved = await service.setRevisionClassification(
        adminA,
        revisionId,
        {
          primaryCategoryId: primary.id,
          secondaryCategoryIds: [secondary.id, third.id],
          primaryRegionId: region.id,
          tagIds: tags.map((tag) => tag.id),
        },
      );
      expect(saved.primaryCategoryId).toBe(primary.id);
      expect(saved.secondaryCategoryIds).toHaveLength(2);
      expect(saved.tagIds).toHaveLength(10);

      const replaced = await service.setRevisionClassification(
        adminA,
        revisionId,
        {
          primaryCategoryId: fourth.id,
          secondaryCategoryIds: [],
          primaryRegionId: null,
          tagIds: [tags[0]!.id],
        },
      );
      expect(replaced.primaryCategoryId).toBe(fourth.id);
      expect(replaced.secondaryCategoryIds).toHaveLength(0);
      expect(replaced.tagIds).toEqual([tags[0]!.id]);

      await expectAuthError(
        service.setRevisionClassification(adminA, revisionId, {
          primaryCategoryId: primary.id,
          secondaryCategoryIds: [secondary.id, third.id, fourth.id, fifth.id],
        }),
        422,
        "TOO_MANY_SECONDARY_CATEGORIES",
      );
      await expectAuthError(
        service.setRevisionClassification(adminA, revisionId, {
          tagIds: [tags[0]!.id, tags[0]!.id],
        }),
        422,
        "DUPLICATE_TAG",
      );
      await expectAuthError(
        service.setRevisionClassification(adminA, revisionId, {
          primaryCategoryId: randomUUID(),
        }),
        422,
        "INVALID_CATEGORY_REFERENCE",
      );
    });

    it("permits incomplete drafts and enforces submission completeness", async () => {
      const { revisionId } = await createArticleRevision({
        slug: "klasifikasi-draf",
        ownerUserId: adminAUserId,
      });
      const empty = await checkClassificationCompleteness(db, revisionId, {
        requirePrimaryRegion: false,
      });
      expect(empty.complete).toBe(false);
      expect(empty.issues).toContain("EXACTLY_ONE_PRIMARY_CATEGORY_REQUIRED");
      await expectAuthError(
        assertClassificationComplete(db, revisionId, {
          requirePrimaryRegion: false,
        }),
        422,
        "CLASSIFICATION_INCOMPLETE",
      );

      const category = await createCategory(
        adminA,
        "draf-kategori",
        "Draf Kategori",
      );
      await service.setRevisionClassification(adminA, revisionId, {
        primaryCategoryId: category.id,
      });
      const complete = await checkClassificationCompleteness(db, revisionId, {
        requirePrimaryRegion: false,
      });
      expect(complete.complete).toBe(true);

      const requiredRegion = await checkClassificationCompleteness(
        db,
        revisionId,
        { requirePrimaryRegion: true },
      );
      expect(requiredRegion.complete).toBe(false);
      expect(requiredRegion.issues).toContain("PRIMARY_REGION_REQUIRED");
    });

    it("freezes classification at seal and rejects direct post-seal writes", async () => {
      const category = await createCategory(
        adminA,
        "segel-kategori",
        "Segel Kategori",
      );
      const { revisionId } = await createArticleRevision({
        slug: "klasifikasi-segel",
        ownerUserId: adminAUserId,
      });
      await service.setRevisionClassification(adminA, revisionId, {
        primaryCategoryId: category.id,
      });
      await withCoreOwner(async (client) => {
        await client.query(
          `UPDATE private_core.article_revisions
              SET sealed_at = now(), integrity_version = 'v2',
                  sealed_digest = $2,
                  attribution_manifest = '{"authors":[],"contributors":[]}'::jsonb
            WHERE id = $1`,
          [revisionId, "c".repeat(64)],
        );
      });

      await expectAuthError(
        service.setRevisionClassification(adminA, revisionId, {
          primaryCategoryId: null,
        }),
        409,
        "REVISION_SEALED",
      );
      await expect(
        cmsPool.query(
          "DELETE FROM private_core.revision_categories WHERE revision_id = $1",
          [revisionId],
        ),
      ).rejects.toThrow(/frozen after sealing/i);

      const current = await service.getRevisionClassification(
        adminA,
        revisionId,
      );
      expect(current.primaryCategoryId).toBe(category.id);
    });

    it("uses partial unique indexes and triggers for concurrent count limits", async () => {
      const a = await createCategory(adminA, "konkuren-kelas-a", "Konkuren A");
      const b = await createCategory(adminA, "konkuren-kelas-b", "Konkuren B");
      const { revisionId } = await createArticleRevision({
        slug: "konkuren-kelas",
        ownerUserId: adminAUserId,
      });

      const primaryInserts = await Promise.allSettled([
        cmsPool.query(
          `INSERT INTO private_core.revision_categories (revision_id, category_id, is_primary)
           VALUES ($1, $2, true)`,
          [revisionId, a.id],
        ),
        cmsPool.query(
          `INSERT INTO private_core.revision_categories (revision_id, category_id, is_primary)
           VALUES ($1, $2, true)`,
          [revisionId, b.id],
        ),
      ]);
      expect(
        primaryInserts.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);

      const { revisionId: tagRevisionId } = await createArticleRevision({
        slug: "konkuren-tag",
        ownerUserId: adminAUserId,
      });
      const tags = [];
      for (let i = 0; i < 12; i += 1) {
        tags.push(
          await createTag(adminA, `konkuren-tag-${i}`, `Konkuren ${i}`),
        );
      }
      await cmsPool.query(
        `INSERT INTO private_core.revision_tags (revision_id, tag_id)
         SELECT $1, unnest($2::uuid[])`,
        [tagRevisionId, tags.slice(0, 10).map((tag) => tag.id)],
      );
      const overLimit = await Promise.allSettled([
        cmsPool.query(
          "INSERT INTO private_core.revision_tags (revision_id, tag_id) VALUES ($1, $2)",
          [tagRevisionId, tags[10]!.id],
        ),
        cmsPool.query(
          "INSERT INTO private_core.revision_tags (revision_id, tag_id) VALUES ($1, $2)",
          [tagRevisionId, tags[11]!.id],
        ),
      ]);
      expect(
        overLimit.filter((result) => result.status === "rejected"),
      ).toHaveLength(2);
      const count = await cmsPool.query(
        "SELECT count(*)::int AS count FROM private_core.revision_tags WHERE revision_id = $1",
        [tagRevisionId],
      );
      expect(count.rows[0]!.count).toBe(10);
    });
  });

  describe("SEC-10 runtime catalog and both-sign grants", () => {
    it("catalogs 012/013 objects and verifies scoped grants", async () => {
      const tables = [
        "categories",
        "regions",
        "tags",
        "tag_aliases",
        "redirects",
        "taxonomy_merge_proposals",
        "revision_categories",
        "revision_regions",
        "revision_tags",
      ];
      const catalog = await cmsPool.query<{ table_name: string }>(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = 'private_core'
            AND table_name = ANY($1::text[])`,
        [tables],
      );
      expect(catalog.rows.map((row) => row.table_name).sort()).toEqual(
        [...tables].sort(),
      );

      const privileges = await cmsPool.query<{
        cms_select: boolean;
        cms_insert: boolean;
        cms_update: boolean;
        cms_delete: boolean;
        publisher_select: boolean;
        publisher_insert: boolean;
        portal_select: boolean;
      }>(
        `SELECT
           has_table_privilege('cms_runtime', 'private_core.categories', 'SELECT') AS cms_select,
           has_table_privilege('cms_runtime', 'private_core.categories', 'INSERT') AS cms_insert,
           has_table_privilege('cms_runtime', 'private_core.categories', 'UPDATE') AS cms_update,
           has_table_privilege('cms_runtime', 'private_core.categories', 'DELETE') AS cms_delete,
           has_table_privilege('worker_publisher', 'private_core.categories', 'SELECT') AS publisher_select,
           has_table_privilege('worker_publisher', 'private_core.categories', 'INSERT') AS publisher_insert,
           has_table_privilege('portal_reader', 'private_core.categories', 'SELECT') AS portal_select`,
      );
      expect(privileges.rows[0]).toMatchObject({
        cms_select: true,
        cms_insert: true,
        cms_update: true,
        cms_delete: false,
        publisher_select: true,
        publisher_insert: false,
        portal_select: false,
      });

      const classificationPrivileges = await cmsPool.query<{
        cms_delete: boolean;
        cms_update: boolean;
        publisher_select: boolean;
        portal_select: boolean;
      }>(
        `SELECT
           has_table_privilege('cms_runtime', 'private_core.revision_categories', 'DELETE') AS cms_delete,
           has_table_privilege('cms_runtime', 'private_core.revision_categories', 'UPDATE') AS cms_update,
           has_table_privilege('worker_publisher', 'private_core.revision_categories', 'SELECT') AS publisher_select,
           has_table_privilege('portal_reader', 'private_core.revision_categories', 'SELECT') AS portal_select`,
      );
      expect(classificationPrivileges.rows[0]).toMatchObject({
        cms_delete: true,
        cms_update: false,
        publisher_select: true,
        portal_select: false,
      });

      const catalogGuards = await cmsPool.query<{ name: string }>(
        `SELECT indexname AS name FROM pg_indexes
          WHERE schemaname = 'private_core'
            AND indexname = ANY($1::text[])
         UNION ALL
         SELECT conname AS name FROM pg_constraint
          WHERE conname = ANY($1::text[])`,
        [
          [
            [
              "revision_categories_one_primary_uq",
              "revision_regions_one_primary_uq",
              "tags_name_normalized_uq",
              "tag_aliases_namespace_alias_lower_uq",
              "categories_slug_lower_uq",
            ],
            ["taxonomy_merge_proposals_distinct_actors_chk"],
          ].flat(),
        ],
      );
      expect(catalogGuards.rows.map((row) => row.name)).toEqual(
        expect.arrayContaining([
          "revision_categories_one_primary_uq",
          "revision_regions_one_primary_uq",
          "tags_name_normalized_uq",
          "tag_aliases_namespace_alias_lower_uq",
          "categories_slug_lower_uq",
          "taxonomy_merge_proposals_distinct_actors_chk",
        ]),
      );

      const triggerRows = await cmsPool.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger
          WHERE NOT tgisinternal
            AND tgname = ANY($1::text[])`,
        [
          [
            "categories_hierarchy_trg",
            "regions_hierarchy_trg",
            "revision_categories_limits_trg",
            "revision_tags_limits_trg",
            "revision_categories_unsealed_trg",
            "revision_regions_unsealed_trg",
            "revision_tags_unsealed_trg",
          ],
        ],
      );
      expect(triggerRows.rows.map((row) => row.tgname)).toEqual(
        expect.arrayContaining([
          "categories_hierarchy_trg",
          "regions_hierarchy_trg",
          "revision_categories_limits_trg",
          "revision_tags_limits_trg",
          "revision_categories_unsealed_trg",
          "revision_regions_unsealed_trg",
          "revision_tags_unsealed_trg",
        ]),
      );
    });

    it("rejects same-actor merge decisions at the database boundary", async () => {
      await expect(
        withCoreOwner(async (client) => {
          await client.query(
            `INSERT INTO private_core.taxonomy_merge_proposals
               (proposal_hash, kind, source_id, source_version, target_id,
                target_version, impact, proposed_by_user_id,
                proposed_by_grant_id, state, decided_by_user_id,
                decided_by_grant_id, decided_at)
             VALUES ($1, 'category', $2, 1, $3, 1, '{}'::jsonb, $4, $5,
                     'applied', $4, $5, now())`,
            [
              "d".repeat(64),
              randomUUID(),
              randomUUID(),
              adminAUserId,
              adminBUserId, // grant id need not exist for this CHECK: use admin A grant
            ],
          );
        }),
      ).rejects.toThrow();
    });
  });
});
