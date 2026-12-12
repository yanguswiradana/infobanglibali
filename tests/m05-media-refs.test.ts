import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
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
  applyM05MediaMigration,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  archiveMedia,
  attachMediaToRevision,
  createMediaUploadIntent,
  finalizeMediaUpload,
  getMedia,
  getMediaPreview,
  mediaPreviewHeaders,
  revisionSealDigest,
  updateMediaMetadata,
  validateMediaReference,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
} from "../packages/auth/src/server.js";
import { canonicalSnapshotJson } from "../packages/domain/src/articles.js";
import { S3CompatibleStorage } from "../packages/storage-s3/src/server.js";

const TAG = randomUUID().replace(/-/g, "").slice(0, 8);
const S3_ENDPOINT = process.env.S3MOCK_ENDPOINT ?? "http://127.0.0.1:9090";
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let storage: S3CompatibleStorage;

let staff: AuthenticatedContext;
let otherStaff: AuthenticatedContext;
let deskAdmin: AuthenticatedContext;
let orgAdmin: AuthenticatedContext;

const future = () => new Date(Date.now() + 60 * 60 * 1000);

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

async function resetTables() {
  await withCoreOwner(async (client) => {
    await client.query(`
      DO $$
      DECLARE target text;
      BEGIN
        FOREACH target IN ARRAY ARRAY[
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
  scopeType: "org" | "desk" | "own";
  scopeKey: string;
}): Promise<AuthenticatedContext> {
  return withCoreOwner(async (client) => {
    const user = await client.query(
      `INSERT INTO private_core.users (name, email, status, account_tier, switch_eligible, two_factor_enabled)
       VALUES ($1, $2, 'active', $3, false, true) RETURNING id`,
      [input.name, input.email, input.accountTier],
    );
    const userId = user.rows[0].id as string;
    const grant = await client.query(
      `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [userId, input.role, input.scopeType, input.scopeKey],
    );
    const grantId = grant.rows[0].id as string;
    await client.query(
      "UPDATE private_core.users SET home_grant_id = $2 WHERE id = $1",
      [userId, grantId],
    );
    const session = await client.query(
      `INSERT INTO private_core.sessions (
         user_id, token, expires_at, absolute_expires_at, active_grant_id,
         authz_epoch, mfa_verified_at, last_activity_at
       ) VALUES ($1, $2, now() + interval '1 hour', now() + interval '2 hours', $3, 1, now(), now())
       RETURNING id`,
      [userId, randomUUID(), grantId],
    );
    const now = new Date();
    return {
      requestId: `req-${randomUUID()}`,
      actor: {
        id: userId,
        email: input.email,
        name: input.name,
        status: "active",
        accountTier: input.accountTier,
        switchEligible: false,
        homeGrantId: grantId,
        authzEpoch: 1,
        twoFactorEnabled: true,
        version: 1,
      },
      session: {
        id: session.rows[0].id as string,
        userId,
        activeGrantId: grantId,
        authzEpoch: 1,
        expiresAt: future(),
        absoluteExpiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
        lastActivityAt: now,
        mfaVerifiedAt: now,
        revokedAt: null,
      },
      activeGrant: {
        id: grantId,
        userId,
        role: input.role,
        scopeType: input.scopeType,
        scopeKey: input.scopeKey,
        revokedAt: null,
      },
      now,
    };
  });
}

async function setOwnScope(ctx: AuthenticatedContext) {
  await withCoreOwner(async (client) => {
    await client.query(
      "UPDATE private_core.role_grants SET scope_key = $2 WHERE id = $1",
      [ctx.activeGrant.id, ctx.actor.id],
    );
  });
  ctx.activeGrant.scopeKey = ctx.actor.id;
}

async function createAsset(
  ctx: AuthenticatedContext,
  options: { rights: boolean; ready: boolean; kind?: "image" | "document" },
): Promise<{ assetId: string; variantId: string; version: number }> {
  const intent = await createMediaUploadIntent(db, ctx, storage, {
    expectedBytes: PNG.byteLength,
    expectedFormat: "png",
    expectedChecksum: sha256(PNG),
    kind: options.kind ?? "image",
  });
  const put = await fetch(intent.uploadUrl, { method: "PUT", body: PNG });
  expect(put.status).toBe(200);
  const finalized = await finalizeMediaUpload(db, ctx, storage, intent.id, {
    idempotencyKey: `finalize-${randomUUID()}`,
  });
  const assetId = finalized.asset.id;
  if (options.ready) {
    await withCoreOwner(async (client) => {
      await client.query(
        `UPDATE private_core.media_assets
            SET state = 'ready', width = 1, height = 1,
                license = $2, credit = $3, alt_text = $4
          WHERE id = $1`,
        [
          assetId,
          options.rights ? "CC BY 4.0" : "",
          options.rights ? "Foto sintetis" : "",
          options.rights ? "Gambar uji sintetis" : "",
        ],
      );
    });
  }
  const variantId = randomUUID();
  const variantStorageKey = `variants/${randomUUID().replace(/-/g, "")}`;
  await storage.putObject({
    capability: "variants",
    key: variantStorageKey,
    body: PNG,
    contentType: "image/png",
    ifNoneMatch: true,
  });
  await withCoreOwner(async (client) => {
    await client.query(
      `INSERT INTO private_core.media_variants
         (id, asset_id, asset_version, variant, format, mime, width, height,
          checksum, byte_size, storage_key, state)
       VALUES ($1, $2, $3, 'processed', 'png', 'image/png', 1, 1, $4, $5, $6, 'ready')`,
      [
        variantId,
        assetId,
        finalized.asset.version,
        sha256(PNG),
        PNG.byteLength,
        variantStorageKey,
      ],
    );
  });
  return { assetId, variantId, version: finalized.asset.version };
}

async function createArticle(
  owner: AuthenticatedContext,
  slug: string,
): Promise<string> {
  return withCoreOwner(async (client) => {
    const result = await client.query(
      `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
       VALUES ($1, $2, 'desk:umum') RETURNING id`,
      [slug, owner.actor.id],
    );
    return result.rows[0].id as string;
  });
}

function docText(text: string) {
  return {
    version: 1,
    blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
  };
}

async function createRevision(
  owner: AuthenticatedContext,
  articleId: string,
  options: { sealed: boolean },
): Promise<string> {
  const title = `Media revision ${randomUUID()}`;
  const snapshot = {
    content: docText(title),
    title,
    summary: "",
    seoTitle: "",
    seoDescription: "",
    articleType: "news" as const,
    riskFlags: [] as string[],
    embargoAt: null,
  };
  const contentHash = createHash("sha256")
    .update(canonicalSnapshotJson(snapshot))
    .digest("hex");
  const digest = revisionSealDigest({
    contentHash,
    authors: [owner.actor.id],
    contributors: [owner.actor.id],
    schemaVersion: "cms-blocks/1",
  });

  return withCoreOwner(async (client) => {
    const profile = await client.query(
      `INSERT INTO private_core.editorial_profiles (user_id, public_name, slug)
       VALUES ($1, 'Profil Media', $2)
       ON CONFLICT (user_id) DO UPDATE SET public_name = EXCLUDED.public_name
       RETURNING id`,
      [owner.actor.id, `profil-media-${owner.actor.id.slice(0, 8)}`],
    );
    const result = await client.query(
      `INSERT INTO private_core.article_revisions
         (article_id, revision_no, schema_version, content, title, summary,
          seo_title, seo_description, article_type, risk_flags, content_hash,
          creator_user_id)
       VALUES ($1, 1, 'cms-blocks/1', $2::jsonb, $3, '', '', '', 'news',
               '[]'::jsonb, $4, $5)
       RETURNING id`,
      [
        articleId,
        JSON.stringify(docText(title)),
        title,
        contentHash,
        owner.actor.id,
      ],
    );
    const revisionId = result.rows[0].id as string;
    await client.query(
      `INSERT INTO private_core.revision_workflow (revision_id, review_state)
       VALUES ($1, 'draft')`,
      [revisionId],
    );
    await client.query(
      `INSERT INTO private_core.revision_contributors (revision_id, user_id)
       VALUES ($1, $2)`,
      [revisionId, owner.actor.id],
    );
    await client.query(
      `INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order)
       VALUES ($1, $2, 0)`,
      [revisionId, profile.rows[0].id],
    );
    if (options.sealed) {
      await client.query(
        `UPDATE private_core.article_revisions
            SET sealed_at = now(), integrity_version = 'v2',
                sealed_digest = $2, attribution_manifest = $3::jsonb
          WHERE id = $1`,
        [
          revisionId,
          digest,
          JSON.stringify({
            authors: [owner.actor.id],
            contributors: [owner.actor.id],
          }),
        ],
      );
    }
    return revisionId;
  });
}

async function count(table: string, where = "1 = 1", params: unknown[] = []) {
  return withCoreOwner(async (client) => {
    const result = await client.query(
      `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
      params,
    );
    return result.rows[0].n as number;
  });
}

describe("M05 media metadata, variants, references and privileges", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M05 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });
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
    await applyM05MediaMigration(migratorPool);
    await resetTables();

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    storage = new S3CompatibleStorage({
      endpoint: S3_ENDPOINT,
      accessKeyId: "m05-test",
      secretAccessKey: "m05-test",
      buckets: {
        quarantine: `m05rq-${TAG}`,
        originals: `m05ro-${TAG}`,
        variants: `m05rv-${TAG}`,
      },
    });
    await storage.ensureBucket("quarantine");
    await storage.ensureBucket("originals");
    await storage.ensureBucket("variants");

    staff = await seedUser({
      email: "m05r-staff@infobanglibali.test",
      name: "M05 Staff",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    await setOwnScope(staff);
    otherStaff = await seedUser({
      email: "m05r-other@infobanglibali.test",
      name: "M05 Other",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    await setOwnScope(otherStaff);
    deskAdmin = await seedUser({
      email: "m05r-desk@infobanglibali.test",
      name: "M05 Desk Admin",
      accountTier: "admin",
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:berita",
    });
    orgAdmin = await seedUser({
      email: "m05r-admin@infobanglibali.test",
      name: "M05 Org Admin",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([cmsPool?.end(), migratorPool?.end()]);
  });

  it("stores typed plain-text metadata and rejects markup/unsafe URLs", async () => {
    const { assetId } = await createAsset(staff, {
      ready: false,
      rights: false,
    });
    const updated = await updateMediaMetadata(db, staff, assetId, 1, {
      license: "CC BY 4.0",
      credit: "Foto: Redaksi",
      altText: "Ilustrasi berita",
      caption: "Suasana rapat",
      sourceNote: "Dokumentasi redaksi",
      retention: "standard",
    });
    expect(updated.version).toBe(2);
    expect(updated.rightsComplete).toBe(true);

    await expect(
      updateMediaMetadata(db, staff, assetId, 1, { caption: "stale" }),
    ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });

    for (const bad of [
      { caption: "<script>alert(1)</script>" },
      { sourceNote: "javascript:alert(1)" },
      { credit: "Foto\u200bTersembunyi" },
      { sourceNote: "https://user:pass@example.com/foto" },
    ]) {
      await expect(
        updateMediaMetadata(db, staff, assetId, 2, bad),
      ).rejects.toMatchObject({ status: 422 });
    }
  });

  it("never fetches source URLs and keeps confidential keys out of DTOs", async () => {
    const { assetId } = await createAsset(staff, {
      ready: false,
      rights: false,
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("network must not be used for media metadata");
    }) as typeof fetch;
    try {
      const updated = await updateMediaMetadata(db, staff, assetId, 1, {
        sourceNote: "Sumber: https://example.com/berita-sintetis",
      });
      expect(updated.sourceNote).toContain("https://example.com");
    } finally {
      globalThis.fetch = originalFetch;
    }
    const dto = await getMedia(db, staff, assetId);
    const serialized = JSON.stringify(dto).toLowerCase();
    expect(serialized).not.toContain("quarantine_key");
    expect(serialized).not.toContain("storage_key");
    expect(serialized).not.toContain("127.0.0.1");
    expect(serialized).not.toContain("x-amz");
    expect(dto.sourceNote).toContain("https://example.com");
  });

  it("validates exact variant binding, readiness and rights before attach", async () => {
    const ready = await createAsset(staff, { ready: true, rights: true });
    const unready = await createAsset(staff, { ready: false, rights: true });
    const noRights = await createAsset(staff, { ready: true, rights: false });
    const articleId = await createArticle(staff, `media-refs-${TAG}-1`);
    const revisionId = await createRevision(staff, articleId, {
      sealed: false,
    });

    const ok = await attachMediaToRevision(db, staff, revisionId, {
      assetId: ready.assetId,
      variantId: ready.variantId,
      role: "hero",
      position: 0,
    });
    expect(ok.assetId).toBe(ready.assetId);

    await expect(
      validateMediaReference(db, {
        assetId: ready.assetId,
        variantId: unready.variantId,
      }),
    ).resolves.toEqual({
      ok: false,
      code: "MEDIA_VARIANT_ASSET_MISMATCH",
    });
    await expect(
      validateMediaReference(db, {
        assetId: unready.assetId,
        variantId: unready.variantId,
      }),
    ).resolves.toEqual({ ok: false, code: "MEDIA_ASSET_NOT_READY" });
    await expect(
      validateMediaReference(db, {
        assetId: noRights.assetId,
        variantId: noRights.variantId,
      }),
    ).resolves.toEqual({ ok: false, code: "MEDIA_RIGHTS_INCOMPLETE" });

    await expect(
      attachMediaToRevision(db, staff, revisionId, {
        assetId: unready.assetId,
        variantId: unready.variantId,
        role: "inline",
        position: 1,
      }),
    ).rejects.toMatchObject({ status: 409, code: "MEDIA_ASSET_NOT_READY" });

    // DB trigger rejects a direct wrong-asset binding even outside the service.
    await expect(
      withCoreOwner(async (client) => {
        await client.query(
          `INSERT INTO private_core.revision_media
             (revision_id, asset_id, variant_id, role, position)
           VALUES ($1, $2, $3, 'inline', 5)`,
          [revisionId, noRights.assetId, ready.variantId],
        );
      }),
    ).rejects.toMatchObject({ code: "23514" });

    const sealedArticle = await createArticle(staff, `media-refs-${TAG}-2`);
    const sealedRevision = await createRevision(staff, sealedArticle, {
      sealed: true,
    });
    await expect(
      attachMediaToRevision(db, staff, sealedRevision, {
        assetId: ready.assetId,
        variantId: ready.variantId,
        role: "inline",
        position: 0,
      }),
    ).rejects.toMatchObject({ status: 409, code: "REVISION_SEALED" });
  });

  it("allows reference detach only before sealing", async () => {
    const ready = await createAsset(staff, { ready: true, rights: true });
    const articleId = await createArticle(staff, `media-refs-${TAG}-del`);
    const revisionId = await createRevision(staff, articleId, {
      sealed: false,
    });
    const attached = await attachMediaToRevision(db, staff, revisionId, {
      assetId: ready.assetId,
      variantId: ready.variantId,
      role: "inline",
      position: 0,
    });

    await expect(
      cmsPool.query("DELETE FROM private_core.revision_media WHERE id = $1", [
        attached.id,
      ]),
    ).resolves.toMatchObject({ rowCount: 1 });

    const attachedAgain = await attachMediaToRevision(db, staff, revisionId, {
      assetId: ready.assetId,
      variantId: ready.variantId,
      role: "inline",
      position: 0,
    });
    await withCoreOwner(async (client) => {
      await client.query(
        `UPDATE private_core.article_revisions
            SET sealed_at = now(), integrity_version = 'v2',
                sealed_digest = $2,
                attribution_manifest = jsonb_build_object(
                  'authors', jsonb_build_array($3::text),
                  'contributors', jsonb_build_array($3::text))
          WHERE id = $1`,
        [revisionId, sha256(PNG), staff.actor.id],
      );
    });
    await expect(
      cmsPool.query("DELETE FROM private_core.revision_media WHERE id = $1", [
        attachedAgain.id,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("blocks referenced asset deletion and protects archive semantics", async () => {
    const ready = await createAsset(staff, { ready: true, rights: true });
    const articleId = await createArticle(staff, `media-refs-${TAG}-fk`);
    const revisionId = await createRevision(staff, articleId, {
      sealed: false,
    });
    await attachMediaToRevision(db, staff, revisionId, {
      assetId: ready.assetId,
      variantId: ready.variantId,
      role: "inline",
      position: 0,
    });

    await expect(
      withCoreOwner(async (client) => {
        await client.query(
          "DELETE FROM private_core.media_assets WHERE id = $1",
          [ready.assetId],
        );
      }),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/^(23001|23503)$/),
    });

    await expect(
      cmsPool.query("DELETE FROM private_core.media_assets WHERE id = $1", [
        ready.assetId,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      cmsPool.query("DELETE FROM private_core.media_variants WHERE id = $1", [
        ready.variantId,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    // Staff cannot archive; an admin archives (archive is not delete).
    await expect(
      archiveMedia(db, staff, ready.assetId, ready.version),
    ).rejects.toMatchObject({ status: 403 });
    const archived = await archiveMedia(
      db,
      orgAdmin,
      ready.assetId,
      ready.version,
      {
        reason: "Synthetic archive",
      },
    );
    expect(archived.state).toBe("archived");
    expect(
      await count("private_core.media_assets", "id = $1", [ready.assetId]),
    ).toBe(1);
  });

  it("serves authorized private previews with no-store attachment headers and revokes archived previews", async () => {
    const ready = await createAsset(staff, { ready: true, rights: true });
    const preview = await getMediaPreview(db, staff, storage, ready.assetId);
    expect(Buffer.from(preview.body).equals(Buffer.from(PNG))).toBe(true);
    expect(preview.contentType).toBe("image/png");
    expect(preview.disposition).toBe("attachment");
    const headers = mediaPreviewHeaders(preview);
    expect(headers["Cache-Control"]).toBe("private, no-store");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Content-Disposition"]).toContain("attachment");
    expect(headers["Content-Disposition"]).not.toContain(PNG.toString());

    const pending = await createAsset(staff, { ready: false, rights: true });
    await expect(
      getMediaPreview(db, staff, storage, pending.assetId),
    ).rejects.toMatchObject({ status: 410, code: "MEDIA_PREVIEW_NOT_READY" });

    await expect(
      getMediaPreview(db, otherStaff, storage, ready.assetId),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      getMediaPreview(db, deskAdmin, storage, ready.assetId),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      getMediaPreview(db, orgAdmin, storage, ready.assetId),
    ).resolves.toBeDefined();

    await archiveMedia(db, orgAdmin, ready.assetId, ready.version);
    await expect(
      getMediaPreview(db, staff, storage, ready.assetId),
    ).rejects.toMatchObject({ status: 410, code: "MEDIA_PREVIEW_REVOKED" });

    const withdrawn = await createAsset(staff, { ready: true, rights: true });
    const articleId = await createArticle(
      staff,
      `media-preview-withdrawn-${TAG}`,
    );
    const revisionId = await createRevision(staff, articleId, {
      sealed: false,
    });
    await attachMediaToRevision(db, staff, revisionId, {
      assetId: withdrawn.assetId,
      variantId: withdrawn.variantId,
      role: "inline",
      position: 0,
    });
    await withCoreOwner(async (client) => {
      await client.query(
        `INSERT INTO private_core.withdrawals
           (article_id, revision_id, reason, notice_text, actor_user_id)
         VALUES ($1, $2, 'Synthetic withdrawal', 'Synthetic notice', $3)`,
        [articleId, revisionId, staff.actor.id],
      );
    });
    await expect(
      getMediaPreview(db, staff, storage, withdrawn.assetId),
    ).rejects.toMatchObject({ status: 410, code: "MEDIA_PREVIEW_REVOKED" });
  });

  it("records SEC-10 catalog and both-sign privilege evidence for 011 objects", async () => {
    const probe = await createAsset(staff, { ready: false, rights: false });
    const tables = [
      "media_assets",
      "media_upload_intents",
      "media_processing_jobs",
      "media_variants",
      "revision_media",
    ];
    const catalog = await withCoreOwner((client) =>
      client.query(
        `SELECT grantee, table_name, privilege_type
           FROM information_schema.role_table_grants
          WHERE table_schema = 'private_core'
            AND table_name = ANY($1::text[])
            AND grantee IN ('cms_runtime', 'worker_media', 'worker_publisher',
                            'portal_reader')
         UNION ALL
         SELECT grantee, table_name, privilege_type
           FROM information_schema.column_privileges
          WHERE table_schema = 'private_core'
            AND table_name = ANY($1::text[])
            AND grantee IN ('cms_runtime', 'worker_media', 'worker_publisher',
                            'portal_reader')
          ORDER BY table_name, grantee, privilege_type`,
        [tables],
      ),
    );
    const grants = catalog.rows as Array<{
      grantee: string;
      table_name: string;
      privilege_type: string;
    }>;
    const has = (grantee: string, table: string, privilege: string) =>
      grants.some(
        (row) =>
          row.grantee === grantee &&
          row.table_name === table &&
          row.privilege_type === privilege,
      );

    for (const table of tables) {
      expect(has("cms_runtime", table, "SELECT")).toBe(true);
      expect(has("portal_reader", table, "SELECT")).toBe(false);
    }
    expect(has("worker_media", "media_processing_jobs", "UPDATE")).toBe(true);
    expect(has("worker_media", "media_assets", "UPDATE")).toBe(true);
    expect(has("worker_media", "media_assets", "INSERT")).toBe(true);
    expect(has("worker_media", "media_variants", "INSERT")).toBe(true);
    expect(has("worker_media", "media_assets", "DELETE")).toBe(false);
    expect(has("worker_media", "media_upload_intents", "INSERT")).toBe(false);
    expect(has("worker_publisher", "media_assets", "SELECT")).toBe(true);
    expect(has("worker_publisher", "media_variants", "SELECT")).toBe(true);
    expect(has("worker_publisher", "revision_media", "SELECT")).toBe(true);
    expect(has("worker_publisher", "media_assets", "INSERT")).toBe(false);
    expect(has("cms_runtime", "media_assets", "DELETE")).toBe(false);
    expect(has("cms_runtime", "media_variants", "DELETE")).toBe(false);
    expect(has("cms_runtime", "media_variants", "INSERT")).toBe(false);
    expect(has("cms_runtime", "media_variants", "UPDATE")).toBe(false);
    expect(has("cms_runtime", "revision_media", "DELETE")).toBe(true);

    // Runtime both-sign checks against real identities.
    const cmsDenied = await cmsPool
      .query("DELETE FROM private_core.media_assets WHERE false")
      .then(() => undefined)
      .catch((error: { code?: string }) => error.code);
    expect(cmsDenied).toBe("42501");

    const cmsMarkReady = await cmsPool
      .query(
        "UPDATE private_core.media_assets SET state = 'ready' WHERE id = $1",
        [probe.assetId],
      )
      .then(() => undefined)
      .catch((error: { code?: string }) => error.code);
    expect(cmsMarkReady).toBe("42501");

    const cmsInsertReady = await cmsPool
      .query(
        `INSERT INTO private_core.media_assets
           (owner_user_id, desk_scope_key, state, checksum, byte_size,
            mime_guessed, quarantine_key)
         VALUES ($1, 'desk:umum', 'ready', repeat('a', 64), 1, 'image/png',
                 'media/scan-bypass-probe')`,
        [staff.actor.id],
      )
      .then(() => undefined)
      .catch((error: { code?: string }) => error.code);
    expect(cmsInsertReady).toBe("42501");

    const cmsInsertVariant = await cmsPool
      .query(
        `INSERT INTO private_core.media_variants
           (asset_id, asset_version, variant, format, mime, checksum, byte_size,
            storage_key, state)
         VALUES ($1, 1, 'processed', 'png', 'image/png', repeat('b', 64), 1,
                 'variants/probe', 'ready')`,
        [probe.assetId],
      )
      .then(() => undefined)
      .catch((error: { code?: string }) => error.code);
    expect(cmsInsertVariant).toBe("42501");

    const workerPublisherUrl = process.env.WORKER_PUBLISHER_DATABASE_URL;
    const portalReaderUrl = process.env.PORTAL_READER_DATABASE_URL;
    if (!workerPublisherUrl || !portalReaderUrl) {
      throw new Error("Missing runtime database URLs for privilege evidence.");
    }
    const publisherPool = new Pool({
      connectionString: workerPublisherUrl,
      max: 1,
    });
    const portalPool = new Pool({ connectionString: portalReaderUrl, max: 1 });
    try {
      await expect(
        publisherPool.query("SELECT id FROM private_core.media_assets LIMIT 1"),
      ).resolves.toBeDefined();
      const publisherWrite = await publisherPool
        .query("UPDATE private_core.media_assets SET caption = 'x' WHERE false")
        .then(() => undefined)
        .catch((error: { code?: string }) => error.code);
      expect(publisherWrite).toBe("42501");

      const portalRead = await portalPool
        .query("SELECT id FROM private_core.media_assets LIMIT 1")
        .then(() => undefined)
        .catch((error: { code?: string }) => error.code);
      expect(portalRead).toBe("42501");
    } finally {
      await publisherPool.end();
      await portalPool.end();
    }

    const evidenceDirectory = path.resolve("docs/development/evidence");
    mkdirSync(evidenceDirectory, { recursive: true });
    writeFileSync(
      path.join(evidenceDirectory, "M05_MEDIA_DATABASE_EVIDENCE.json"),
      `${JSON.stringify(
        {
          verifiedAt: new Date().toISOString(),
          migration: "011-m05-media.sql",
          tables,
          catalogGrants: grants,
          deniedSqlstates: {
            cmsRuntimeDeleteAsset: cmsDenied,
            cmsRuntimeMarkReady: cmsMarkReady,
            cmsRuntimeInsertReadyAsset: cmsInsertReady,
            cmsRuntimeInsertVariant: cmsInsertVariant,
            workerPublisherUpdateAsset: "42501",
            portalReaderSelectAsset: "42501",
          },
        },
        null,
        2,
      )}\n`,
    );
  });
});
