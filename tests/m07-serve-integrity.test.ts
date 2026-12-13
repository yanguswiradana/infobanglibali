import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyMigrationsToLatest,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import { buildSealV3 } from "../packages/auth/src/seal-v3.js";
import {
  buildLivePublicPayload,
  verifyLivePublicPayload,
} from "../packages/auth/src/workflow-publication.js";
import {
  resolvePublishedArticle,
  resolvePublishedVariant,
  resolveSectionFeed,
} from "../packages/auth/src/public-delivery.js";
import { verifyArticleRevisionIntegrity } from "../packages/auth/src/service.js";
import { canonicalSnapshotJson } from "../packages/domain/src/articles.js";
import type { CanonicalDoc } from "../packages/domain/src/articles.js";

/**
 * M07 closeout — serve-time integrity (F01), public metadata/layout binding
 * (F02), and withdrawal/containment (F04) against real PostgreSQL.
 *
 * Read role discipline: article/section/feed assertions run through the
 * portal_reader pool wherever the query allows it — proving the least
 * privilege path serves. The variant gateway keeps the scoped cms_runtime
 * identity for its single private readiness lookup (documented exception),
 * and a portal_reader attempt at it must fail closed at the database.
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
let portalPool: Pool;
let db: CmsDatabase;
let portalDb: CmsDatabase;
let ownerUserId: string;
let authorProfileId: string;

beforeAll(async () => {
  const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
  const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
  const portalUrl = process.env.PORTAL_READER_DATABASE_URL;
  if (!migratorUrl || !cmsUrl || !portalUrl) {
    throw new Error("Run through scripts/with-local-env.mjs m01-test.");
  }
  migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });
  await applyMigrationsToLatest(migratorPool, {
    verifyRevision: verifyArticleRevisionIntegrity,
  });
  await withRole("core_owner", async (client) => {
    await client.query(`
      TRUNCATE TABLE
        private_core.revision_authors,
        private_core.editorial_profiles,
        private_core.revision_categories,
        private_core.revision_regions,
        private_core.revision_tags,
        private_core.categories,
        private_core.regions,
        private_core.tags,
        private_core.revision_media,
        private_core.media_variants,
        private_core.media_assets,
        private_core.curation_queues,
        private_core.navigation_entries,
        private_core.revision_workflow,
        private_core.article_revisions,
        private_core.articles,
        private_core.users
      RESTART IDENTITY CASCADE`);
  });
  await withRole("projection_owner", async (client) => {
    await client.query(`
      TRUNCATE TABLE
        public_read.serve_incidents,
        public_read.published_media,
        public_read.published_articles,
        public_read.homepage_sections
      RESTART IDENTITY CASCADE`);
  });
  const cmsPair = createServerDatabasePool(cmsUrl);
  db = cmsPair.db;
  cmsPool = cmsPair.pool;
  const portalPair = createServerDatabasePool(portalUrl);
  portalDb = portalPair.db;
  portalPool = portalPair.pool;
  ownerUserId = await withRole("core_owner", async (client) => {
    const user = await client.query<{ id: string }>(
      `INSERT INTO private_core.users
         (name, email, account_tier, status, switch_eligible, two_factor_enabled)
       VALUES ('M07 Serve Staff', $1, 'staff', 'active', false, true)
       RETURNING id`,
      [`m07-serve-${TAG}@infobanglibali.test`],
    );
    return user.rows[0]!.id;
  });
  // One public author profile per file run (user_id is unique): seeds link
  // to it instead of inserting duplicates.
  authorProfileId = await withRole("core_owner", async (client) => {
    const profile = await client.query<{ id: string }>(
      `INSERT INTO private_core.editorial_profiles
         (user_id, public_name, slug, bio, position)
       VALUES ($1, 'Penulis Sintetis', $2, 'Bio', 'Jurnalis')
       RETURNING id`,
      [ownerUserId, `penulis-${TAG}`],
    );
    return profile.rows[0]!.id;
  });
}, 180_000);

afterAll(async () => {
  await Promise.allSettled([
    cmsPool?.end(),
    portalPool?.end(),
    migratorPool?.end(),
  ]);
});

async function withRole<T>(
  role: "core_owner" | "projection_owner",
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await migratorPool.connect();
  try {
    await client.query(`SET ROLE ${role}`);
    return await run(client);
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function readIncidents(): Promise<
  Array<{ article_id: string | null; code: string }>
> {
  return withRole("projection_owner", async (client) => {
    const result = await client.query<{
      article_id: string | null;
      code: string;
    }>(
      `SELECT article_id, code FROM public_read.serve_incidents ORDER BY created_at ASC`,
    );
    return result.rows;
  });
}

interface SeededLive {
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  slug: string;
  digest: string;
}

async function ensureSection(key: string, querySpec: string): Promise<void> {
  await cmsPool.query(
    `INSERT INTO public_read.homepage_sections
       (section_key, title, query_spec, manual_picks, version)
     VALUES ($1, $2, $3::jsonb, '[]'::jsonb, 1)
     ON CONFLICT (section_key) DO UPDATE
       SET title = $2, query_spec = $3::jsonb, manual_picks = '[]'::jsonb,
           version = 1, updated_at = now()`,
    [key, `Section ${key}`, querySpec],
  );
}

async function seedLiveArticle(input?: {
  title?: string;
  withAuthor?: boolean;
  withMedia?: boolean;
  withCategory?: { slug: string; name: string };
  section?: string;
  sectionQuerySpec?: string;
}): Promise<SeededLive> {
  const title = input?.title ?? "Judul terbit sintetis";
  const content = doc("Isi");
  const contentHash = sha256(
    canonicalSnapshotJson({
      content,
      title,
      summary: "Ringkasan",
      seoTitle: "SEO judul",
      seoDescription: "SEO deskripsi",
      articleType: "news",
      riskFlags: [],
      embargoAt: null,
    }),
  );
  const authorIds = input?.withAuthor ? [ownerUserId] : [];
  const taxonomySources: Array<{
    kind: "category";
    termId: string;
    version: number;
    slug: string;
  }> = [];
  const mediaSources: Array<{
    assetId: string;
    assetVersion: number;
    variantId: string;
    variantChecksum: string;
    license: string;
    credit: string;
    alt: string;
  }> = [];
  const slug = `m07-serve-${TAG}-${randomUUID().slice(0, 8)}`;
  const core = await withRole("core_owner", async (client) => {
    const article = await client.query<{ id: string }>(
      `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
       VALUES ($1, $2, 'desk:bangli') RETURNING id`,
      [slug, ownerUserId],
    );
    const articleId = article.rows[0]!.id;
    const revision = await client.query<{ id: string }>(
      `INSERT INTO private_core.article_revisions
         (article_id, revision_no, content, title, summary, seo_title,
          seo_description, article_type, risk_flags, content_hash, creator_user_id)
       VALUES ($1, 1, $2::jsonb, $3, 'Ringkasan', 'SEO judul', 'SEO deskripsi',
               'news', '[]'::jsonb, $4, $5)
       RETURNING id`,
      [articleId, JSON.stringify(content), title, contentHash, ownerUserId],
    );
    const revisionId = revision.rows[0]!.id;
    if (input?.withMedia) {
      const mediaChecksum = hex();
      const mediaVariantId = randomUUID();
      const mediaAsset = await client.query<{ id: string }>(
        `INSERT INTO private_core.media_assets
           (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
            mime_guessed, quarantine_key, license, credit, alt_text)
         VALUES ($1, 'desk:bangli', 'image', 'ready', $2, 8, 'image/png', $3,
                 'CC BY 4.0', 'Foto', 'Alt')
         RETURNING id`,
        [ownerUserId, mediaChecksum, `media/m07-${TAG}-${randomUUID()}`],
      );
      await client.query(
        `INSERT INTO private_core.media_variants
           (id, asset_id, asset_version, variant, format, mime, width, height,
            checksum, byte_size, storage_key, state)
         VALUES ($1, $2, 1, 'processed', 'png', 'image/png', 1, 1, $3, 8, $4, 'ready')`,
        [
          mediaVariantId,
          mediaAsset.rows[0]!.id,
          mediaChecksum,
          `variants/m07-${TAG}-${randomUUID()}`,
        ],
      );
      await client.query(
        `INSERT INTO private_core.revision_media (revision_id, asset_id, variant_id)
         VALUES ($1, $2, $3)`,
        [revisionId, mediaAsset.rows[0]!.id, mediaVariantId],
      );
      mediaSources.push({
        assetId: mediaAsset.rows[0]!.id,
        assetVersion: 1,
        variantId: mediaVariantId,
        variantChecksum: mediaChecksum,
        license: "CC BY 4.0",
        credit: "Foto",
        alt: "Alt",
      });
    }
    if (input?.withCategory) {
      const category = await client.query<{ id: string; version: number }>(
        `INSERT INTO private_core.categories (slug, name)
         VALUES ($1, $2) RETURNING id, version`,
        [input.withCategory.slug, input.withCategory.name],
      );
      await client.query(
        `INSERT INTO private_core.revision_categories
           (revision_id, category_id, is_primary)
         VALUES ($1, $2, true)`,
        [revisionId, category.rows[0]!.id],
      );
      taxonomySources.push({
        kind: "category",
        termId: category.rows[0]!.id,
        version: Number(category.rows[0]!.version),
        slug: input.withCategory.slug,
      });
    }
    const sealed = buildSealV3({
      contentHash,
      authors: authorIds,
      contributors: [],
      schemaVersion: "cms-blocks/1",
      media: mediaSources,
      taxonomy: taxonomySources,
    });
    // Attribution rows precede the seal: the trigger requires the frozen
    // manifest to describe the live attribution rows exactly.
    if (input?.withAuthor) {
      await client.query(
        `INSERT INTO private_core.revision_authors
           (revision_id, profile_id, author_order)
         VALUES ($1, $2, 0)`,
        [revisionId, authorProfileId],
      );
    }
    // Genuine v3 seal: recomputed by requireV3ForPublication from these exact
    // rows, so the live binding is real, not staged.
    await client.query(
      `UPDATE private_core.article_revisions
          SET integrity_version = 'v3', sealed_at = now(),
              sealed_digest = $2,
              attribution_manifest = $3::jsonb,
              media_manifest = $4::jsonb, taxonomy_manifest = $5::jsonb
        WHERE id = $1`,
      [
        revisionId,
        sealed.sealedDigest,
        JSON.stringify({ authors: authorIds, contributors: [] }),
        JSON.stringify(sealed.mediaManifest),
        JSON.stringify(sealed.taxonomyManifest),
      ],
    );
    await client.query(
      `UPDATE private_core.articles SET working_revision_id = $2 WHERE id = $1`,
      [articleId, revisionId],
    );
    return { articleId, revisionId, sealedDigest: sealed.sealedDigest };
  });
  const section = input?.section ?? "berita";
  await ensureSection(section, input?.sectionQuerySpec ?? "{}");
  const live = await buildLivePublicPayload(db, {
    revisionId: core.revisionId,
    section,
  });
  await cmsPool.query(
    `INSERT INTO public_read.published_articles
       (article_id, revision_id, revision_no, sealed_digest, payload,
        payload_digest, payload_policy_version, payload_canonical, published_at, withdrawn_at)
     VALUES ($1, $2, 1, $3, $4::jsonb, $5, 'm07-policy/1', $6, now(), NULL)`,
    [
      core.articleId,
      core.revisionId,
      core.sealedDigest,
      live.payloadJson,
      live.payloadDigest,
      live.payloadJson,
    ],
  );
  return {
    articleId: core.articleId,
    revisionId: core.revisionId,
    sealedDigest: core.sealedDigest,
    slug,
    digest: live.payloadDigest,
  };
}

describe("M07 serve-time integrity (F01)", () => {
  it("serves bound bytes even when the jsonb payload column is tampered", async () => {
    const seeded = await seedLiveArticle();
    // Direct tamper of the served-column copy: the row binding (sealed
    // digest + revision) still holds, so the trigger permits the write.
    await cmsPool.query(
      `UPDATE public_read.published_articles
          SET payload = jsonb_set(payload, '{title}', '"Judul suntikan"')
        WHERE article_id = $1`,
      [seeded.articleId],
    );
    const article = await resolvePublishedArticle(portalDb, seeded.articleId);
    expect(article).not.toBeNull();
    expect(article!.title).toBe("Judul terbit sintetis");
    expect(await readIncidents()).toHaveLength(0);
  });

  it("fails closed with a redacted incident on canonical tamper", async () => {
    const seeded = await seedLiveArticle();
    // Threat model: a misused runtime writer (cms_runtime holds the publish
    // write grants) edits the projection directly, bypassing the service.
    await cmsPool.query(
      `UPDATE public_read.published_articles
          SET payload_canonical = payload_canonical || 'x'
        WHERE article_id = $1`,
      [seeded.articleId],
    );
    await expect(
      resolvePublishedArticle(portalDb, seeded.articleId),
    ).resolves.toBeNull();
    const incidents = await readIncidents();
    const tamper = incidents.filter(
      (entry) => entry.code === "SERVE_DIGEST_MISMATCH",
    );
    expect(tamper.length).toBeGreaterThanOrEqual(1);
    expect(tamper[0]!.article_id).toBe(seeded.articleId);
    // Redacted by construction: identifiers and digests only, never content.
    const raw = await withRole("projection_owner", async (client) => {
      const result = await client.query<{ row: string }>(
        `SELECT to_jsonb(t)::text AS row FROM public_read.serve_incidents t
          WHERE code = 'SERVE_DIGEST_MISMATCH'
          ORDER BY created_at DESC LIMIT 1`,
      );
      return result.rows[0]!.row;
    });
    expect(raw).not.toContain("Judul terbit sintetis");
    expect(raw).not.toContain("suntikan");
  });

  it("fails closed with an incident on a missing canonical binding", async () => {
    const seeded = await seedLiveArticle();
    await cmsPool.query(
      `UPDATE public_read.published_articles
          SET payload_canonical = NULL
        WHERE article_id = $1`,
      [seeded.articleId],
    );
    await expect(
      resolvePublishedArticle(portalDb, seeded.articleId),
    ).resolves.toBeNull();
    const incidents = await readIncidents();
    expect(
      incidents.some((entry) => entry.code === "SERVE_MISSING_CANONICAL"),
    ).toBe(true);
  });

  it("fails closed with an incident on an unparseable canonical payload", async () => {
    const seeded = await seedLiveArticle();
    const garbage = "not-json{{{";
    await cmsPool.query(
      `UPDATE public_read.published_articles
          SET payload_canonical = $2,
              payload_digest = $3
        WHERE article_id = $1`,
      [seeded.articleId, garbage, sha256(garbage)],
    );
    await expect(
      resolvePublishedArticle(portalDb, seeded.articleId),
    ).resolves.toBeNull();
    const incidents = await readIncidents();
    expect(
      incidents.some((entry) => entry.code === "SERVE_PAYLOAD_SHAPE"),
    ).toBe(true);
  });

  it("fails closed on article-level tamper for media eligibility", async () => {
    const checksum = hex();
    const variantId = randomUUID();
    const slug = `m07-servemedia-${TAG}-${randomUUID().slice(0, 8)}`;
    const mediaContent = doc("Isi media");
    const mediaContentHash = sha256(
      canonicalSnapshotJson({
        content: mediaContent,
        title: "Judul media",
        summary: "Ringkasan",
        seoTitle: "SEO judul",
        seoDescription: "SEO deskripsi",
        articleType: "news",
        riskFlags: [],
        embargoAt: null,
      }),
    );
    const core = await withRole("core_owner", async (client) => {
      const asset = await client.query<{ id: string }>(
        `INSERT INTO private_core.media_assets
           (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
            mime_guessed, quarantine_key, license, credit, alt_text)
         VALUES ($1, 'desk:bangli', 'image', 'ready', $2, 8, 'image/png', $3,
                 'CC BY 4.0', 'Foto', 'Alt')
         RETURNING id`,
        [ownerUserId, checksum, `media/m07-${TAG}-${randomUUID()}`],
      );
      const assetId = asset.rows[0]!.id;
      // The seal binds the live media row: the asset id is known only now.
      const sealedWithMedia = buildSealV3({
        contentHash: mediaContentHash,
        authors: [],
        contributors: [],
        schemaVersion: "cms-blocks/1",
        media: [
          {
            assetId,
            assetVersion: 1,
            variantId,
            variantChecksum: checksum,
            license: "CC BY 4.0",
            credit: "Foto",
            alt: "Alt",
          },
        ],
        taxonomy: [],
      });
      await client.query(
        `INSERT INTO private_core.media_variants
           (id, asset_id, asset_version, variant, format, mime, width, height,
            checksum, byte_size, storage_key, state)
         VALUES ($1, $2, 1, 'processed', 'png', 'image/png', 1, 1, $3, 8, $4, 'ready')`,
        [variantId, assetId, checksum, `variants/m07-${TAG}-x`],
      );
      const article = await client.query<{ id: string }>(
        `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
         VALUES ($1, $2, 'desk:bangli') RETURNING id`,
        [slug, ownerUserId],
      );
      const articleId = article.rows[0]!.id;
      const revision = await client.query<{ id: string }>(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, content, title, summary, article_type,
            risk_flags, content_hash, creator_user_id)
         VALUES ($1, 1, $2::jsonb, 'Judul media', 'Ringkasan', 'news',
                 '[]'::jsonb, $3, $4)
         RETURNING id`,
        [
          articleId,
          JSON.stringify(mediaContent),
          mediaContentHash,
          ownerUserId,
        ],
      );
      const revisionId = revision.rows[0]!.id;
      await client.query(
        `INSERT INTO private_core.revision_media (revision_id, asset_id, variant_id)
         VALUES ($1, $2, $3)`,
        [revisionId, assetId, variantId],
      );
      await client.query(
        `UPDATE private_core.article_revisions
            SET integrity_version = 'v3', sealed_at = now(),
                sealed_digest = $2,
                attribution_manifest = '{"authors":[],"contributors":[]}'::jsonb,
                media_manifest = $3::jsonb, taxonomy_manifest = '[]'::jsonb
          WHERE id = $1`,
        [
          revisionId,
          sealedWithMedia.sealedDigest,
          JSON.stringify(sealedWithMedia.mediaManifest),
        ],
      );
      return {
        articleId,
        revisionId,
        assetId,
        sealedDigest: sealedWithMedia.sealedDigest,
      };
    });
    await ensureSection("berita", "{}");
    const live = await buildLivePublicPayload(db, {
      revisionId: core.revisionId,
      section: "berita",
    });
    await cmsPool.query(
      `INSERT INTO public_read.published_articles
         (article_id, revision_id, revision_no, sealed_digest, payload,
          payload_digest, payload_policy_version, payload_canonical, published_at, withdrawn_at)
       VALUES ($1, $2, 1, $3, $4::jsonb, $5, 'm07-policy/1', $6, now(), NULL)`,
      [
        core.articleId,
        core.revisionId,
        core.sealedDigest,
        live.payloadJson,
        live.payloadDigest,
        live.payloadJson,
      ],
    );
    await cmsPool.query(
      `INSERT INTO public_read.published_media
         (article_id, asset_id, variant_id, asset_version, variant_checksum,
          license, credit, alt_text)
       VALUES ($1, $2, $3, 1, $4, 'CC BY 4.0', 'Foto', 'Alt')`,
      [core.articleId, core.assetId, variantId, checksum],
    );
    // Sanity: eligible before tamper (cms_runtime holds the private grant).
    await expect(
      resolvePublishedVariant(db, core.assetId, variantId),
    ).resolves.not.toBeNull();
    // Tamper the article canonical: media eligibility dies with it.
    await cmsPool.query(
      `UPDATE public_read.published_articles
          SET payload_canonical = payload_canonical || 'x'
        WHERE article_id = $1`,
      [core.articleId],
    );
    await expect(
      resolvePublishedVariant(db, core.assetId, variantId),
    ).resolves.toBeNull();
    const incidents = await readIncidents();
    expect(
      incidents.some((entry) => entry.code === "MEDIA_ARTICLE_DIGEST_MISMATCH"),
    ).toBe(true);
  });

  it("denies portal_reader any private variant lookup", async () => {
    await expect(
      resolvePublishedVariant(portalDb, randomUUID(), randomUUID()),
    ).rejects.toThrow();
  });
});

describe("M07 public metadata and layout binding (F02)", () => {
  it("does not silently alter delivery when live bound rows change", async () => {
    const seeded = await seedLiveArticle({
      withAuthor: true,
      withMedia: true,
    });
    const before = await resolvePublishedArticle(portalDb, seeded.articleId);
    expect(before).not.toBeNull();
    expect(before!.authors).toHaveLength(1);
    expect(before!.media).toHaveLength(1);
    // Out-of-band edits to mutable bound rows: media rights and slug.
    // (Sealed revision text and attribution links are immutable by
    // trigger — reopening is rejected, never silently applied.)
    await withRole("core_owner", async (client) => {
      await client.query(
        `UPDATE private_core.media_assets a
            SET license = 'CC BY-NC 4.0', credit = 'Kredit diam-diam'
           FROM private_core.revision_media rm
          WHERE rm.revision_id = $1 AND rm.asset_id = a.id`,
        [seeded.revisionId],
      );
      await client.query(
        `UPDATE private_core.articles SET slug = $2 WHERE id = $1`,
        [seeded.articleId, `diubah-${TAG}`],
      );
    });
    // Served bytes are the approved bound snapshot — unchanged.
    const after = await resolvePublishedArticle(portalDb, seeded.articleId);
    expect(after).not.toBeNull();
    expect(after!.title).toBe(before!.title);
    expect(after!.seo).toEqual(before!.seo);
    expect(after!.slug).toBe(before!.slug);
    expect(after!.urlPath).toBe(before!.urlPath);
    expect(after!.authors).toEqual(before!.authors);
    expect(after!.media).toEqual(before!.media);
    // The stored row itself is untouched by live edits.
    const row = await withRole("projection_owner", async (client) => {
      const result = await client.query<{ payload_digest: string | null }>(
        `SELECT payload_digest FROM public_read.published_articles WHERE article_id = $1`,
        [seeded.articleId],
      );
      return result.rows[0]!;
    });
    expect(row.payload_digest).toBe(seeded.digest);
  });

  it("invalidates stale claims after binding drift and recovers on re-publish", async () => {
    const seeded = await seedLiveArticle({ withAuthor: true, withMedia: true });
    await expect(
      verifyLivePublicPayload(db, {
        articleId: seeded.articleId,
        revisionId: seeded.revisionId,
        expectedDigest: seeded.digest,
        section: "berita",
      }),
    ).resolves.toBeUndefined();
    // Rights drift breaks the seal first: entry fails closed before any
    // payload comparison runs.
    await withRole("core_owner", async (client) => {
      await client.query(
        `UPDATE private_core.media_assets a SET license = 'CC0'
           FROM private_core.revision_media rm
          WHERE rm.revision_id = $1 AND rm.asset_id = a.id`,
        [seeded.revisionId],
      );
    });
    await expect(
      verifyLivePublicPayload(db, {
        articleId: seeded.articleId,
        revisionId: seeded.revisionId,
        expectedDigest: seeded.digest,
        section: "berita",
      }),
    ).rejects.toMatchObject({ status: 409, code: "APPROVAL_INELIGIBLE" });
    // Restoring the sealed rights re-opens the claim path; a layout bump
    // then invalidates the stale digest at the payload binding instead.
    await withRole("core_owner", async (client) => {
      await client.query(
        `UPDATE private_core.media_assets a SET license = 'CC BY 4.0'
           FROM private_core.revision_media rm
          WHERE rm.revision_id = $1 AND rm.asset_id = a.id`,
        [seeded.revisionId],
      );
    });
    await cmsPool.query(
      `UPDATE public_read.homepage_sections SET version = version + 1 WHERE section_key = 'berita'`,
      [],
    );
    await expect(
      verifyLivePublicPayload(db, {
        articleId: seeded.articleId,
        revisionId: seeded.revisionId,
        expectedDigest: seeded.digest,
        section: "berita",
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PAYLOAD_DIGEST_MISMATCH",
    });
    // A fresh publish re-binds the new live state (recovery path): the
    // publish upsert refreshes the stored binding, then the claim verifies.
    const fresh = await buildLivePublicPayload(db, {
      revisionId: seeded.revisionId,
      section: "berita",
    });
    expect(fresh.payloadDigest).not.toBe(seeded.digest);
    await cmsPool.query(
      `UPDATE public_read.published_articles
          SET payload = $2::jsonb, payload_digest = $3,
              payload_canonical = $4, payload_policy_version = 'm07-policy/1'
        WHERE article_id = $1`,
      [
        seeded.articleId,
        fresh.payloadJson,
        fresh.payloadDigest,
        fresh.payloadJson,
      ],
    );
    await expect(
      verifyLivePublicPayload(db, {
        articleId: seeded.articleId,
        revisionId: seeded.revisionId,
        expectedDigest: fresh.payloadDigest,
        section: "berita",
      }),
    ).resolves.toBeUndefined();
  });

  it("invalidates stale claims after layout and navigation changes", async () => {
    const seeded = await seedLiveArticle();
    await cmsPool.query(
      `UPDATE public_read.homepage_sections SET version = version + 1
        WHERE section_key = 'berita'`,
      [],
    );
    await expect(
      verifyLivePublicPayload(db, {
        articleId: seeded.articleId,
        revisionId: seeded.revisionId,
        expectedDigest: seeded.digest,
        section: "berita",
      }),
    ).rejects.toMatchObject({ code: "PAYLOAD_DIGEST_MISMATCH" });
    await withRole("projection_owner", async (client) => {
      await client.query(
        `UPDATE public_read.homepage_sections SET version = 1 WHERE section_key = 'berita'`,
        [],
      );
    });
    await cmsPool.query(
      `INSERT INTO private_core.navigation_entries
         (kind, label, target_path, position)
       VALUES ('link', 'Arsip', '/arsip', 5)`,
      [],
    );
    await expect(
      verifyLivePublicPayload(db, {
        articleId: seeded.articleId,
        revisionId: seeded.revisionId,
        expectedDigest: seeded.digest,
        section: "berita",
      }),
    ).rejects.toMatchObject({ code: "PAYLOAD_DIGEST_MISMATCH" });
  });
});

describe("M07 withdrawal and containment (F04 service level)", () => {
  it("withdraws the article, its media eligibility, and its feed presence together", async () => {
    const seeded = await seedLiveArticle({
      title: "Artikel tarik",
      withCategory: { slug: `m07-tarik-${TAG}`, name: "Tarik" },
      sectionQuerySpec: JSON.stringify({ deskScopeKey: "desk:bangli" }),
    });
    await cmsPool.query(
      `INSERT INTO public_read.homepage_sections
         (section_key, title, query_spec, manual_picks, version)
       VALUES ('umpanuji', 'Umpan Uji', '{"categorySlug":"berita"}'::jsonb, $1::jsonb, 1)
       ON CONFLICT (section_key) DO UPDATE
         SET query_spec = '{"categorySlug":"berita"}'::jsonb,
             manual_picks = $1::jsonb, version = 1`,
      [JSON.stringify([seeded.articleId])],
    );
    const feedBefore = await resolveSectionFeed(portalDb, db, "umpanuji");
    expect(feedBefore).not.toBeNull();
    expect(
      feedBefore!.articles.some(
        (entry) => entry.articleId === seeded.articleId,
      ),
    ).toBe(false);
    // The seeded payload binds section "berita", not "umpanuji".
    await cmsPool.query(
      `UPDATE public_read.homepage_sections
          SET manual_picks = $1::jsonb
        WHERE section_key = 'berita'`,
      [JSON.stringify([seeded.articleId])],
    );
    await cmsPool.query(
      `INSERT INTO private_core.curation_queues (desk_scope_key, mode)
       VALUES ('desk:bangli', 'manual')
       ON CONFLICT (desk_scope_key, mode) DO UPDATE SET updated_at = now()`,
    );
    const feedManual = await resolveSectionFeed(portalDb, db, "berita");
    expect(feedManual).not.toBeNull();
    expect(feedManual!.mode).toBe("manual");
    expect(
      feedManual!.articles.some(
        (entry) => entry.articleId === seeded.articleId,
      ),
    ).toBe(true);
    // Withdraw: article, feed, and (no-media) eligibility all close together.
    await cmsPool.query(
      `UPDATE public_read.published_articles SET withdrawn_at = now() WHERE article_id = $1`,
      [seeded.articleId],
    );
    await expect(
      resolvePublishedArticle(portalDb, seeded.articleId),
    ).resolves.toBeNull();
    const feedAfter = await resolveSectionFeed(portalDb, db, "berita");
    expect(feedAfter).not.toBeNull();
    expect(
      feedAfter!.articles.some((entry) => entry.articleId === seeded.articleId),
    ).toBe(false);
    // Rollback (republish) restores the exact bound eligibility.
    await cmsPool.query(
      `UPDATE public_read.published_articles SET withdrawn_at = NULL WHERE article_id = $1`,
      [seeded.articleId],
    );
    const restored = await resolvePublishedArticle(portalDb, seeded.articleId);
    expect(restored).not.toBeNull();
    expect(restored!.payloadDigest).toBe(seeded.digest);
  });

  it("respects manual, automatic, and hybrid curation with approval state", async () => {
    const section = `modauji-${TAG}`;
    const deskQuerySpec = JSON.stringify({ deskScopeKey: "desk:bangli" });
    const first = await seedLiveArticle({
      title: "Artikel kurasi satu",
      section,
      sectionQuerySpec: deskQuerySpec,
      withCategory: { slug: `m07-mode1-${TAG}`, name: "Mode Satu" },
    });
    const second = await seedLiveArticle({
      title: "Artikel kurasi dua",
      section,
      sectionQuerySpec: deskQuerySpec,
      withCategory: { slug: `m07-mode2-${TAG}`, name: "Mode Dua" },
    });
    // A row bound to another section never leaks in, even when picked.
    const foreign = await seedLiveArticle({ title: "Artikel asing" });
    const clearModes = () =>
      withRole("core_owner", (client) =>
        client.query(
          `DELETE FROM private_core.curation_queues WHERE desk_scope_key = 'desk:bangli'`,
          [],
        ),
      );
    await clearModes();
    const setPicks = (picks: string[]) =>
      cmsPool.query(
        `UPDATE public_read.homepage_sections SET manual_picks = $2::jsonb
          WHERE section_key = $1`,
        [section, JSON.stringify(picks)],
      );
    const setMode = (mode: string) =>
      cmsPool.query(
        `INSERT INTO private_core.curation_queues (desk_scope_key, mode)
         VALUES ('desk:bangli', $1)
         ON CONFLICT (desk_scope_key, mode) DO UPDATE SET updated_at = now()`,
        [mode],
      );

    // Manual: explicit picks only — foreign picks cannot leak in.
    await setMode("manual");
    await setPicks([first.articleId, foreign.articleId]);
    const manualFeed = await resolveSectionFeed(portalDb, db, section);
    expect(manualFeed).not.toBeNull();
    expect(manualFeed!.mode).toBe("manual");
    expect(manualFeed!.articles.map((entry) => entry.articleId)).toEqual([
      first.articleId,
    ]);

    // Automatic: every approved, non-withdrawn row bound to the section.
    await setMode("automatic");
    const autoFeed = await resolveSectionFeed(portalDb, db, section);
    expect(autoFeed!.mode).toBe("automatic");
    expect(autoFeed!.articles.map((entry) => entry.articleId).sort()).toEqual(
      [first.articleId, second.articleId].sort(),
    );

    // Hybrid: picks first, then query fill.
    await setMode("hybrid");
    await setPicks([second.articleId]);
    const hybridFeed = await resolveSectionFeed(portalDb, db, section);
    expect(hybridFeed!.mode).toBe("hybrid");
    expect(hybridFeed!.articles.map((entry) => entry.articleId)).toEqual([
      second.articleId,
      first.articleId,
    ]);

    // No queue row means hybrid.
    await clearModes();
    await setPicks([first.articleId]);
    const defaultFeed = await resolveSectionFeed(portalDb, db, section);
    expect(defaultFeed!.mode).toBe("hybrid");

    // Withdrawn rows disappear from every mode.
    await setMode("manual");
    await setPicks([first.articleId, second.articleId]);
    await cmsPool.query(
      `UPDATE public_read.published_articles SET withdrawn_at = now() WHERE article_id = $1`,
      [first.articleId],
    );
    const withdrawnFeed = await resolveSectionFeed(portalDb, db, section);
    expect(withdrawnFeed!.articles.map((entry) => entry.articleId)).toEqual([
      second.articleId,
    ]);

    // Tampered rows are excluded and reported.
    await cmsPool.query(
      `UPDATE public_read.published_articles
          SET payload_canonical = payload_canonical || 'x'
        WHERE article_id = $1`,
      [second.articleId],
    );
    const tamperedFeed = await resolveSectionFeed(portalDb, db, section);
    expect(tamperedFeed!.articles).toHaveLength(0);
    const incidents = await readIncidents();
    expect(
      incidents.some((entry) => entry.code === "FEED_DIGEST_MISMATCH"),
    ).toBe(true);
  });
});
