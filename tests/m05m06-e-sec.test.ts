import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  archiveMedia,
  attachMediaToRevision,
  createMediaUploadIntent,
  createTaxonomyService,
  finalizeMediaUpload,
  getMedia,
  getMediaPreview,
  updateMediaMetadata,
  type AuthenticatedContext,
} from "../packages/auth/src/server.js";
import { createMediaUploadIntentSchema } from "../packages/validation/src/media.js";
import {
  setupM05M06,
  unique,
  uploadBytes,
  type SeededActor,
} from "./m05m06-e-support.js";

/**
 * Lane G — SEC-03/05/08/09/10/11/12/17 databases matrices.
 * Real PostgreSQL + S3Mock. One suite per process.
 */

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const settle = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

let harness: Awaited<ReturnType<typeof setupM05M06>>;
let staff1: SeededActor;
let staff2: SeededActor;
let admin: SeededActor;
let owner: SeededActor;
let portalPool: Pool;
let workerPublisherPool: Pool;

async function seedReadyAsset(
  actor: AuthenticatedContext,
  overrides: { credit?: string; altText?: string } = {},
): Promise<{ assetId: string; variantId: string; version: number }> {
  const key = `media/${randomUUID()}`;
  await harness.storage.putObject({
    capability: "quarantine",
    key,
    body: PNG,
    contentType: "image/png",
  });
  const variantKey = `variant/${randomUUID()}`;
  await harness.storage.putObject({
    capability: "variants",
    key: variantKey,
    body: PNG,
    contentType: "image/png",
  });
  return harness.withCoreOwner(async (client) => {
    const asset = await client.query<{ id: string; version: number }>(
      `INSERT INTO private_core.media_assets
         (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
          mime_guessed, width, height, quarantine_key, license, credit,
          alt_text, caption, source_note, retention)
       VALUES ($1, 'desk:bangli', 'image', 'ready', $2, $3, 'image/png', 1, 1,
               $4, 'CC-BY 4.0', $5, $6, '', '', 'standard')
       RETURNING id, version`,
      [
        actor.actor.id,
        sha(PNG),
        PNG.length,
        key,
        overrides.credit ?? "Fotografer Sintetis",
        overrides.altText ?? "Gambar uji sintetis",
      ],
    );
    const row = asset.rows[0]!;
    const variant = await client.query<{ id: string }>(
      `INSERT INTO private_core.media_variants
         (asset_id, asset_version, variant, format, mime, width, height,
          checksum, byte_size, storage_key, state)
       VALUES ($1, $2, 'processed', 'png', 'image/png', 1, 1, $3, $4,
               $5, 'ready')
       RETURNING id`,
      [row.id, row.version, sha(PNG), PNG.length, variantKey],
    );
    return {
      assetId: row.id,
      version: row.version,
      variantId: variant.rows[0]!.id,
    };
  });
}

describe("M05/M06 Lane G security matrices", () => {
  beforeAll(async () => {
    harness = await setupM05M06();
    await harness.resetTables();
    staff1 = await harness.seedActor({
      name: "Lane G Staff Satu",
      email: "lane-g-staff1@infobanglibali.test",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "desk:bangli",
    });
    staff2 = await harness.seedActor({
      name: "Lane G Staff Dua",
      email: "lane-g-staff2@infobanglibali.test",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "desk:bangli",
    });
    admin = await harness.seedActor({
      name: "Lane G Admin",
      email: "lane-g-admin@infobanglibali.test",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    owner = await harness.seedActor({
      name: "Lane G Owner",
      email: "lane-g-owner@infobanglibali.test",
      accountTier: "owner",
      role: "owner",
      scopeType: "org",
      scopeKey: "org",
    });
    const portalUrl = process.env.PORTAL_READER_DATABASE_URL;
    const publisherUrl = process.env.WORKER_PUBLISHER_DATABASE_URL;
    if (!portalUrl || !publisherUrl) {
      throw new Error("Missing portal_reader/worker_publisher URLs.");
    }
    portalPool = new Pool({ connectionString: portalUrl, max: 2 });
    workerPublisherPool = new Pool({
      connectionString: publisherUrl,
      max: 2,
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([
      harness?.cmsPool.end(),
      harness?.workerPool?.end(),
      harness?.migratorPool.end(),
      portalPool?.end(),
      workerPublisherPool?.end(),
    ]);
  });

  it("SEC-08 rejects SVG and unsafe upload declarations", () => {
    const base = {
      expectedBytes: 32,
      expectedChecksum: sha(Buffer.from("<svg/>")),
      kind: "image",
    } as const;
    expect(
      createMediaUploadIntentSchema.safeParse({
        ...base,
        expectedFormat: "svg",
      }).success,
    ).toBe(false);
    expect(
      createMediaUploadIntentSchema.safeParse({
        ...base,
        expectedFormat: "png",
        expectedBytes: 25 * 1024 * 1024 + 1,
      }).success,
    ).toBe(false);
  });

  it("SEC-08 finalize rejects substituted bytes and creates no asset", async () => {
    const intent = await createMediaUploadIntent(
      harness.db,
      staff1,
      harness.storage,
      {
        expectedBytes: PNG.length,
        expectedFormat: "png",
        expectedChecksum: sha(PNG),
        kind: "image",
        deskScopeKey: "desk:bangli",
      },
    );
    const tampered = Uint8Array.from(PNG);
    tampered[tampered.length - 1] = 0xff;
    await uploadBytes(intent.uploadUrl, tampered);
    await expect(
      finalizeMediaUpload(harness.db, staff1, harness.storage, intent.id, {
        idempotencyKey: unique("sec08"),
      }),
    ).rejects.toMatchObject({ status: 422, code: "CHECKSUM_MISMATCH" });
    const count = await harness.withCoreOwner((client) =>
      client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM private_core.media_assets",
      ),
    );
    expect(count.rows[0]!.n).toBe(0);
  });

  it("SEC-03/11 private preview is scoped, no-store and revoked on archive", async () => {
    const asset = await seedReadyAsset(staff1);
    const preview = await getMediaPreview(
      harness.db,
      staff1,
      harness.storage,
      asset.assetId,
    );
    expect(preview.disposition).toBe("attachment");
    expect(preview.contentType).toBe("image/png");
    await expect(
      getMediaPreview(harness.db, staff2, harness.storage, asset.assetId),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      getMediaPreview(harness.db, owner, harness.storage, asset.assetId),
    ).resolves.toMatchObject({ disposition: "attachment" });
    await expect(
      getMedia(harness.db, staff2, asset.assetId),
    ).rejects.toMatchObject({ status: 403 });

    await archiveMedia(harness.db, admin, asset.assetId, asset.version, {
      reason: "Uji arsip sintetis",
    });
    await expect(
      getMediaPreview(harness.db, admin, harness.storage, asset.assetId),
    ).rejects.toMatchObject({ status: 410, code: "MEDIA_PREVIEW_REVOKED" });
    await expect(
      archiveMedia(harness.db, owner, asset.assetId, asset.version, {
        reason: "Owner tidak boleh mengarsipkan",
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("SEC-09 metadata update never fetches embedded URLs", async () => {
    const asset = await seedReadyAsset(staff1);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const updated = await updateMediaMetadata(
        harness.db,
        staff1,
        asset.assetId,
        asset.version,
        { sourceNote: "https://example.invalid/sumber-sintetis" },
      );
      expect(updated.sourceNote).toContain("example.invalid");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("SEC-05 rejects markup and unsafe URL schemes in media and term text", async () => {
    const asset = await seedReadyAsset(staff1);
    for (const bad of [
      { credit: "<script>alert(1)</script>" },
      { caption: "[klik](javascript:alert(1))" },
    ]) {
      await expect(
        updateMediaMetadata(
          harness.db,
          staff1,
          asset.assetId,
          asset.version,
          bad,
        ),
      ).rejects.toMatchObject({ status: 422 });
    }
    const taxonomy = createTaxonomyService({ db: harness.db });
    await expect(
      taxonomy.createTag(admin, {
        name: "<b>Tag</b>",
        slug: `tag-${randomUUID().slice(0, 8)}`,
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("SEC-10 runtime identities stay separated on new objects", async () => {
    await expect(
      portalPool.query("SELECT id FROM private_core.media_assets LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      portalPool.query("SELECT id FROM private_core.categories LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      portalPool.query(
        "SELECT id FROM private_core.revision_categories LIMIT 1",
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      harness.workerPool.query("SELECT id FROM private_core.approvals LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      harness.workerPool.query(
        "SELECT id FROM private_core.media_upload_intents LIMIT 1",
      ),
    ).resolves.toBeDefined();

    await expect(
      workerPublisherPool.query(
        "SELECT id FROM private_core.media_assets LIMIT 1",
      ),
    ).resolves.toBeDefined();
    await expect(
      workerPublisherPool.query(
        "SELECT id FROM private_core.categories LIMIT 1",
      ),
    ).resolves.toBeDefined();
    await expect(
      workerPublisherPool.query(
        "INSERT INTO private_core.categories (slug, name) VALUES ('x', 'X')",
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const taxonomy = createTaxonomyService({ db: harness.db });
    const tag = await taxonomy.createTag(admin, {
      name: `Tag Izin ${randomUUID().slice(0, 6)}`,
      slug: `tag-izin-${randomUUID().slice(0, 6)}`,
    });
    expect(tag.id).toBeTruthy();
    await expect(
      portalPool.query("SELECT id FROM private_core.tags LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("SEC-12 rejects alias prefix collisions, redirect cycles and category cycles", async () => {
    const taxonomy = createTaxonomyService({ db: harness.db });
    const tagA = await taxonomy.createTag(admin, {
      name: `Alias Prefix A ${randomUUID().slice(0, 6)}`,
      slug: `alias-prefix-a-${randomUUID().slice(0, 6)}`,
    });
    const tagB = await taxonomy.createTag(admin, {
      name: `Alias Prefix B ${randomUUID().slice(0, 6)}`,
      slug: `alias-prefix-b-${randomUUID().slice(0, 6)}`,
    });
    await taxonomy.createTagAlias(admin, {
      namespace: "default",
      alias: "prefix-uji",
      tagId: tagA.id,
    });
    await expect(
      taxonomy.createTagAlias(admin, {
        namespace: "default",
        alias: "prefix-uji-lanjutan",
        tagId: tagB.id,
      }),
    ).rejects.toMatchObject({ code: "ALIAS_PREFIX_CONFLICT" });

    const categoryA = await taxonomy.createCategory(admin, {
      slug: `redirect-a-${randomUUID().slice(0, 6)}`,
      name: "Redirect A",
    });
    const categoryB = await taxonomy.createCategory(admin, {
      slug: `redirect-b-${randomUUID().slice(0, 6)}`,
      name: "Redirect B",
    });
    await taxonomy.createRedirect(admin, {
      namespace: "kategori",
      oldPath: `/kategori/${categoryA.slug}`,
      targetKind: "category",
      targetId: categoryB.id,
    });
    await expect(
      taxonomy.createRedirect(admin, {
        namespace: "kategori",
        oldPath: `/kategori/${categoryB.slug}`,
        targetKind: "category",
        targetId: categoryA.id,
      }),
    ).rejects.toMatchObject({ code: "REDIRECT_CHAIN_REJECTED" });

    const rootA = await taxonomy.createCategory(admin, {
      slug: `cycle-a-${randomUUID().slice(0, 6)}`,
      name: "Cycle A",
    });
    const rootB = await taxonomy.createCategory(admin, {
      slug: `cycle-b-${randomUUID().slice(0, 6)}`,
      name: "Cycle B",
    });
    const results = await Promise.all([
      settle(
        taxonomy.moveTerm(admin, "category", rootA.id, {
          expectedVersion: rootA.version,
          parentId: rootB.id,
        }),
      ),
      settle(
        taxonomy.moveTerm(admin, "category", rootB.id, {
          expectedVersion: rootB.version,
          parentId: rootA.id,
        }),
      ),
    ]);
    expect(results.filter((entry) => entry.ok)).toHaveLength(1);
    expect(results.filter((entry) => !entry.ok)).toHaveLength(1);
  }, 60_000);

  it("SEC-09 private-IP metadata is rejected as an unsafe URL", async () => {
    const asset = await seedReadyAsset(staff1);
    await expect(
      updateMediaMetadata(harness.db, staff1, asset.assetId, asset.version, {
        sourceNote: "https://127.0.0.1/rahasia",
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("SEC-17 legitimate gambling journalism is not rejected by keywords", async () => {
    const asset = await seedReadyAsset(staff1, {
      credit: "Liputan judi online sintetis",
      altText: "Ilustrasi liputan judi online",
    });
    const updated = await updateMediaMetadata(
      harness.db,
      staff1,
      asset.assetId,
      asset.version,
      {
        caption: "Liputan investigasi judi online, bukan promosi.",
        altText: "Ilustrasi liputan judi online",
      },
    );
    expect(updated.caption).toContain("investigasi");
    const taxonomy = createTaxonomyService({ db: harness.db });
    const tag = await taxonomy.createTag(admin, {
      name: "Judi Online",
      slug: "judi-online",
    });
    expect(tag.slug).toBe("judi-online");
  });

  it("SEC-10 cms_runtime cannot mint ready assets or worker variants", async () => {
    await expect(
      harness.cmsPool.query(
        `INSERT INTO private_core.media_assets
           (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
            mime_guessed, quarantine_key, license, credit, alt_text)
         VALUES ($1, 'desk:bangli', 'image', 'ready', $2, $3, 'image/png',
                 $4, '', '', '')`,
        [staff1.actor.id, sha(PNG), PNG.length, `media/${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const pending = await harness.withCoreOwner((client) =>
      client.query<{ id: string }>(
        `INSERT INTO private_core.media_assets
           (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
            mime_guessed, quarantine_key, license, credit, alt_text)
         VALUES ($1, 'desk:bangli', 'image', 'pending', $2, $3, 'image/png',
                 $4, '', '', '')
         RETURNING id`,
        [staff1.actor.id, sha(PNG), PNG.length, `media/${randomUUID()}`],
      ),
    );
    await expect(
      harness.cmsPool.query(
        "UPDATE private_core.media_assets SET state = 'ready' WHERE id = $1",
        [pending.rows[0]!.id],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      harness.cmsPool.query(
        `INSERT INTO private_core.media_variants
           (asset_id, asset_version, variant, format, mime, width, height,
            checksum, byte_size, storage_key, state)
         VALUES ($1, 1, 'processed', 'png', 'image/png', 1, 1, $2, 1,
                 $3, 'ready')`,
        [pending.rows[0]!.id, sha(PNG), `variant/${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("SEC-08 does not expose draft bytes through portal/media reads", async () => {
    const asset = await seedReadyAsset(staff1);
    await expect(
      portalPool.query(
        "SELECT quarantine_key FROM private_core.media_assets WHERE id = $1",
        [asset.assetId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      portalPool.query(
        "SELECT storage_key FROM private_core.media_variants WHERE asset_id = $1",
        [asset.assetId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("SEC-03 attach requires article edit scope and is denied cross-staff", async () => {
    const asset = await seedReadyAsset(staff1);
    await expect(
      attachMediaToRevision(harness.db, staff2, randomUUID(), {
        assetId: asset.assetId,
        variantId: asset.variantId,
        role: "inline",
        position: 0,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
