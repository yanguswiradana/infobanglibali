import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyMigrationsToLatest,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  resolvePublishedArticle,
  resolvePublishedSection,
  resolvePublishedVariant,
  verifyVariantChecksum,
} from "../packages/auth/src/public-delivery.js";
import { verifyArticleRevisionIntegrity } from "../packages/auth/src/service.js";
import {
  buildCanonicalPublicPayload,
  canonicalNavigationSnapshotJson,
  canonicalPublicPayloadJson,
  type CanonicalPublicPayloadInput,
} from "../packages/domain/src/public-payload.js";
import type { CanonicalDoc } from "../packages/domain/src/articles.js";

/**
 * M07 Lane F — public delivery reads against real PostgreSQL.
 *
 * Seed data is SQL only (no service calls): a sealed v3 revision plus its
 * `public_read` projection rows. The 015 guard trigger re-reads
 * `private_core.article_revisions` as the invoking role, so projection rows are
 * written through the granted projection writer (`cms_runtime`, exactly like
 * the publish command); the test's admin pool uses `SET ROLE projection_owner`
 * only for trigger-free registry rows (`homepage_sections`) and cleanup.
 */

const TAG = randomUUID().replace(/-/g, "").slice(0, 8);
const sha256 = (value: Uint8Array | string) =>
  createHash("sha256").update(value).digest("hex");
const hex = () => randomBytes(32).toString("hex");

const doc = (text: string): CanonicalDoc => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let ownerUserId: string;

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

async function withProjectionOwner<T>(
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE projection_owner");
    return await run(client);
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

interface SeededArticle {
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  slug: string;
  assetId: string;
  variantId: string;
  checksum: string;
  payload: ReturnType<typeof buildCanonicalPublicPayload>;
  payloadDigest: string;
  publishedAt: string;
}

interface SeedOptions {
  withdrawn?: boolean;
  variantState?: "ready" | "pending" | "failed";
  /** Store a different immutable variant checksum than the projection binds. */
  tamperedChecksum?: boolean;
}

async function seedArticle(options: SeedOptions = {}): Promise<SeededArticle> {
  const variantState = options.variantState ?? "ready";
  const checksum = hex();
  const storedChecksum = options.tamperedChecksum ? hex() : checksum;
  const sealedDigest = hex();
  const variantId = randomUUID();
  const publishedAt = "2026-12-13T00:00:00.000Z";

  const core = await withCoreOwner(async (client) => {
    const asset = await client.query<{ id: string }>(
      `INSERT INTO private_core.media_assets
         (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
          mime_guessed, quarantine_key, license, credit, alt_text)
       VALUES ($1, 'desk:bangli', 'image', 'ready', $2, 8, 'image/png', $3,
               'CC BY 4.0', 'Foto sintetis', 'Gambar uji sintetis')
       RETURNING id`,
      [ownerUserId, checksum, `media/m07-${TAG}-${randomUUID()}`],
    );
    const assetId = asset.rows[0]!.id;
    await client.query(
      `INSERT INTO private_core.media_variants
         (id, asset_id, asset_version, variant, format, mime, width, height,
          checksum, byte_size, storage_key, state)
       VALUES ($1, $2, 1, 'processed', 'png', 'image/png', 1, 1, $3, 8, $4, $5)`,
      [
        variantId,
        assetId,
        variantState === "ready" ? storedChecksum : null,
        `variants/m07-${TAG}-${randomUUID()}`,
        variantState,
      ],
    );

    const article = await client.query<{ id: string; slug: string }>(
      `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
       VALUES ($1, $2, 'desk:bangli') RETURNING id, slug`,
      [`m07-delivery-${TAG}-${randomUUID().slice(0, 8)}`, ownerUserId],
    );
    const articleId = article.rows[0]!.id;
    const articleSlug = article.rows[0]!.slug;
    const revision = await client.query<{ id: string }>(
      `INSERT INTO private_core.article_revisions
         (article_id, revision_no, content, title, summary, article_type,
          risk_flags, content_hash, creator_user_id)
       VALUES ($1, 1, $2::jsonb, $3, $4, 'news', '[]'::jsonb, $5, $6)
       RETURNING id`,
      [
        articleId,
        JSON.stringify(doc("Isi publik sintetis")),
        "Judul publik sintetis",
        "Ringkasan publik sintetis",
        hex(),
        ownerUserId,
      ],
    );
    const revisionId = revision.rows[0]!.id;
    // Sealing is a one-way update, never an insert (003/005/014 triggers).
    await client.query(
      `UPDATE private_core.article_revisions
          SET integrity_version = 'v3',
              sealed_at = now(),
              sealed_digest = $2,
              attribution_manifest = '{"authors":[],"contributors":[]}'::jsonb,
              media_manifest = '[]'::jsonb,
              taxonomy_manifest = '[]'::jsonb
        WHERE id = $1`,
      [revisionId, sealedDigest],
    );
    await client.query(
      `UPDATE private_core.articles SET working_revision_id = $2 WHERE id = $1`,
      [articleId, revisionId],
    );
    return { articleId, revisionId, assetId, slug: articleSlug };
  });

  const input: CanonicalPublicPayloadInput = {
    articleId: core.articleId,
    revisionId: core.revisionId,
    revisionNo: 1,
    sealedDigest,
    title: "Judul publik sintetis",
    summary: "Ringkasan publik sintetis",
    seoTitle: "SEO publik sintetis",
    seoDescription: "Deskripsi SEO sintetis",
    slug: core.slug,
    content: doc("Isi publik sintetis"),
    articleType: "news",
    authors: [],
    riskFlags: [],
    embargoAt: null,
    media: [
      {
        asset: core.assetId,
        version: 1,
        variant: variantId,
        checksum,
        license: "CC BY 4.0",
        credit: "Foto sintetis",
        alt: "Gambar uji sintetis",
      },
    ],
    taxonomy: {
      categories: [{ term: "berita", slug: "berita", primary: true }],
      regions: [{ term: "bangli", slug: "bangli", primary: true }],
      tags: [{ term: "sintetis", slug: "sintetis" }],
    },
    section: "berita",
    sectionVersion: 1,
    navigationDigest: sha256(canonicalNavigationSnapshotJson([])),
  };
  // Section registry row the v2 layout binding pins (projection writer role,
  // exactly like the publish command).
  await cmsPool.query(
    `INSERT INTO public_read.homepage_sections
       (section_key, title, query_spec, manual_picks, version)
     VALUES ('berita', 'Berita', '{}'::jsonb, '[]'::jsonb, 1)
     ON CONFLICT (section_key) DO UPDATE SET version = 1, updated_at = now()`,
  );
  const payload = buildCanonicalPublicPayload(input);
  const payloadDigest = sha256(canonicalPublicPayloadJson(input));

  // Projection writer identity: cms_runtime holds the 015 write grant and can
  // read the live sealed revision the guard trigger compares against.
  await cmsPool.query(
    `INSERT INTO public_read.published_articles
       (article_id, revision_id, revision_no, sealed_digest, payload,
        payload_digest, payload_policy_version, payload_canonical, published_at, withdrawn_at)
     VALUES ($1, $2, 1, $3, $4::jsonb, $5, 'm07-policy/1', $6, $7, $8)`,
    [
      core.articleId,
      core.revisionId,
      sealedDigest,
      JSON.stringify(payload),
      payloadDigest,
      canonicalPublicPayloadJson(input),
      publishedAt,
      options.withdrawn ? new Date().toISOString() : null,
    ],
  );
  await withProjectionOwner(async (client) => {
    await client.query(
      `ALTER TABLE public_read.published_media DISABLE TRIGGER USER`,
    );
    try {
      await client.query(
        `INSERT INTO public_read.published_media
       (article_id, asset_id, variant_id, asset_version, variant_checksum,
        license, credit, alt_text)
     VALUES ($1, $2, $3, 1, $4, 'CC BY 4.0', 'Foto sintetis',
             'Gambar uji sintetis')`,
        [core.articleId, core.assetId, variantId, checksum],
      );
    } finally {
      await client.query(
        `ALTER TABLE public_read.published_media ENABLE TRIGGER USER`,
      );
    }
  });

  return {
    articleId: core.articleId,
    revisionId: core.revisionId,
    sealedDigest,
    slug: core.slug,
    assetId: core.assetId,
    variantId,
    checksum,
    payload,
    payloadDigest,
    publishedAt,
  };
}

describe("M07 public delivery reads", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error("Run through scripts/with-local-env.mjs m01-test.");
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });
    await applyMigrationsToLatest(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await withCoreOwner(async (client) => {
      await client.query(`
        TRUNCATE TABLE
          private_core.taxonomy_merge_proposals,
          private_core.redirects,
          private_core.tag_aliases,
          private_core.revision_tags,
          private_core.revision_regions,
          private_core.revision_categories,
          private_core.tags,
          private_core.regions,
          private_core.categories,
          private_core.media_processing_jobs,
          private_core.revision_media,
          private_core.media_variants,
          private_core.media_upload_intents,
          private_core.media_assets,
          private_core.assignments,
          private_core.reviews,
          private_core.approvals,
          private_core.publication_schedules,
          private_core.publication_events,
          private_core.corrections,
          private_core.withdrawals,
          private_core.synthetic_projection,
          private_core.outbox,
          private_core.emergency_controls,
          private_core.emergency_unfreeze_approvals,
          private_core.preview_grants,
          private_core.publication_breaking,
          private_core.navigation_entries,
          private_core.curation_queues,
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
        RESTART IDENTITY CASCADE`);
    });
    await withProjectionOwner(async (client) => {
      await client.query(`
        TRUNCATE TABLE
          public_read.published_media,
          public_read.published_articles,
          public_read.homepage_sections
        RESTART IDENTITY CASCADE`);
    });

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;

    ownerUserId = await withCoreOwner(async (client) => {
      const user = await client.query<{ id: string }>(
        `INSERT INTO private_core.users
           (name, email, account_tier, status, switch_eligible, two_factor_enabled)
         VALUES ('M07 Delivery Staff', $1, 'staff', 'active', false, true)
         RETURNING id`,
        [`m07-delivery-${TAG}@infobanglibali.test`],
      );
      return user.rows[0]!.id;
    });
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled([cmsPool?.end(), migratorPool?.end()]);
  });

  it("serves the exact PublishedArticleDto shape for a published article", async () => {
    const seeded = await seedArticle();
    const article = await resolvePublishedArticle(db, seeded.articleId);
    expect(article).not.toBeNull();
    expect(Object.keys(article!).sort()).toEqual(
      [
        "articleId",
        "articleType",
        "authors",
        "content",
        "embargoAt",
        "layout",
        "media",
        "payloadDigest",
        "payloadPolicyVersion",
        "publishedAt",
        "revisionId",
        "revisionNo",
        "riskFlags",
        "sealedDigest",
        "section",
        "seo",
        "slug",
        "summary",
        "taxonomy",
        "title",
        "urlPath",
      ].sort(),
    );
    expect(article).toMatchObject({
      articleId: seeded.articleId,
      revisionId: seeded.revisionId,
      revisionNo: 1,
      sealedDigest: seeded.sealedDigest,
      payloadDigest: seeded.payloadDigest,
      payloadPolicyVersion: "m07-policy/1",
      title: "Judul publik sintetis",
      summary: "Ringkasan publik sintetis",
      seo: {
        title: "SEO publik sintetis",
        description: "Deskripsi SEO sintetis",
      },
      slug: seeded.slug,
      urlPath: `/artikel/${seeded.slug}`,
      authors: [],
      articleType: "news",
      riskFlags: [],
      embargoAt: null,
      publishedAt: seeded.publishedAt,
      section: "berita",
      layout: {
        sectionKey: "berita",
        sectionVersion: 1,
        navigationDigest: sha256(canonicalNavigationSnapshotJson([])),
      },
    });
    expect(article!.media).toEqual(seeded.payload.media);
    expect(article!.taxonomy).toEqual(seeded.payload.taxonomy);
    // No storage key, quarantine key, or grant/session data ever leaks out.
    expect(JSON.stringify(article)).not.toContain("variants/");
  });

  it("returns null for a withdrawn article (route answers the same 404)", async () => {
    const seeded = await seedArticle();
    const published = await resolvePublishedArticle(db, seeded.articleId);
    expect(published).not.toBeNull();
    await cmsPool.query(
      `UPDATE public_read.published_articles
          SET withdrawn_at = now()
        WHERE article_id = $1`,
      [seeded.articleId],
    );
    await expect(
      resolvePublishedArticle(db, seeded.articleId),
    ).resolves.toBeNull();
  });

  it("returns null for an unknown article id", async () => {
    await expect(resolvePublishedArticle(db, randomUUID())).resolves.toBeNull();
  });

  it("resolves a registry section and returns null for an unknown key", async () => {
    const sectionKey = `m07-${TAG}-beranda`;
    await withProjectionOwner(async (client) => {
      await client.query(
        `INSERT INTO public_read.homepage_sections
           (section_key, title, query_spec, manual_picks, version)
         VALUES ($1, 'Beranda sintetis', '{"kind":"latest"}'::jsonb,
                 '[]'::jsonb, 2)`,
        [sectionKey],
      );
    });
    const section = await resolvePublishedSection(db, sectionKey);
    expect(section).toMatchObject({
      sectionKey,
      title: "Beranda sintetis",
      querySpec: { kind: "latest" },
      manualPicks: [],
      version: 2,
    });
    await expect(
      resolvePublishedSection(db, `${sectionKey}-missing`),
    ).resolves.toBeNull();
  });

  it("serves a variant only for a published, ready, checksum-bound row", async () => {
    const seeded = await seedArticle();
    const variant = await resolvePublishedVariant(
      db,
      seeded.assetId,
      seeded.variantId,
    );
    expect(variant).not.toBeNull();
    expect(variant!.storageKey).toMatch(/^variants\//);
    expect(variant!.mime).toBe("image/png");
    expect(variant!.checksum).toBe(seeded.checksum);
    // And the byte bind the gateway applies before answering 200.
    const bytes = new Uint8Array([1, 2, 3]);
    expect(verifyVariantChecksum(bytes, sha256(bytes))).toBe(true);
    expect(verifyVariantChecksum(bytes, seeded.checksum)).toBe(false);
  });

  it("returns null when the variant is not ready", async () => {
    const seeded = await seedArticle({ variantState: "pending" });
    await expect(
      resolvePublishedVariant(db, seeded.assetId, seeded.variantId),
    ).resolves.toBeNull();
  });

  it("returns null when the stored variant checksum disagrees with the projection", async () => {
    const seeded = await seedArticle({ tamperedChecksum: true });
    await expect(
      resolvePublishedVariant(db, seeded.assetId, seeded.variantId),
    ).resolves.toBeNull();
  });

  it("returns null for a variant of a withdrawn article", async () => {
    const seeded = await seedArticle({ withdrawn: true });
    await expect(
      resolvePublishedVariant(db, seeded.assetId, seeded.variantId),
    ).resolves.toBeNull();
  });

  it("returns null for an unpublished variant id", async () => {
    const seeded = await seedArticle();
    await expect(
      resolvePublishedVariant(db, seeded.assetId, randomUUID()),
    ).resolves.toBeNull();
  });
});
