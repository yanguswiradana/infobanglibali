import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyMigrationsToLatest,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
} from "../packages/auth/src/server.js";
import { createBreakingService } from "../packages/auth/src/publication-breaking.js";
import {
  ensureProfile,
  insertArticle,
  insertGrant,
  insertSession,
  insertUser,
  withCoreOwner,
} from "./m04-wf-support.js";

/**
 * M07 Lane E — breaking/rollback journal (018) against PostgreSQL.
 *
 * Seeds a sealed v3 revision (the projection trigger only admits sealed v3
 * rows) plus a published projection and ready media refs through
 * `projection_owner`, then exercises declare validation and the idempotent
 * purge (media delete, withdrawn stamp, receipt, outbox replay/repurge).
 */

const TAG = randomUUID().replace(/-/g, "").slice(0, 8);

const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let adminUserId: string;
let adminCtx: AuthenticatedContext;

async function withProjectionOwner<T>(
  run: (client: import("pg").PoolClient) => Promise<T>,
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

/**
 * Projection writes must run as a role that can BOTH write public_read AND
 * read private_core (the guard trigger re-reads the live revision). Only
 * cms_runtime/worker_publisher hold both; projection_owner owns the tables
 * but cannot see private_core. Mirrors the service path exactly.
 */
async function withCmsWriter<T>(
  run: (client: import("pg").PoolClient) => Promise<T>,
): Promise<T> {
  const client = await cmsPool.connect();
  try {
    return await run(client);
  } finally {
    client.release();
  }
}

async function seedV3Published(
  tag: string,
): Promise<{ articleId: string; revisionId: string; digest: string }> {
  const articleId = await insertArticle(migratorPool, {
    slug: `m07brk-${tag}`,
    ownerUserId: adminUserId,
  });
  const profileId = await ensureProfile(
    migratorPool,
    adminUserId,
    "Breaking Author",
    `brk-author-${tag}`,
  );
  const digest = sha256(`sealed-${tag}`);

  const seeded = await withCoreOwner(migratorPool, async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO private_core.article_revisions
         (article_id, revision_no, integrity_version, schema_version, content,
          title, summary, seo_title, seo_description, article_type, risk_flags,
          content_hash, creator_user_id)
       VALUES ($1, 1, 'v2', 'cms-blocks/1', '{}'::jsonb, $2, '', '', '', 'news',
               '[]'::jsonb, $3, $4)
       RETURNING id`,
      [articleId, "Breaking Fixture", sha256(`content-${tag}`), adminUserId],
    );
    const id = inserted.rows[0]!.id;
    await client.query(
      `INSERT INTO private_core.revision_contributors (revision_id, user_id)
       VALUES ($1, $2)`,
      [id, adminUserId],
    );
    await client.query(
      `INSERT INTO private_core.revision_authors
         (revision_id, profile_id, author_order)
       VALUES ($1, $2, 0)`,
      [id, profileId],
    );
    // Genuine media bindings: the public projection guard requires
    // published_media to match live revision_media + variant rows.
    const bindings = [];
    for (const n of [1, 2]) {
      const assetRow = await client.query(
        `INSERT INTO private_core.media_assets
           (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
            mime_guessed, quarantine_key, license, credit, alt_text, version)
         VALUES ($1, 'desk:bangli', 'image', 'ready', $2, 8, 'image/png',
                 $3, 'CC BY 4.0', 'Foto sintetis', $4, 1)
         RETURNING id`,
        [
          adminUserId,
          sha256("brk-asset-" + tag + "-" + n),
          "media/m07brk-" + tag + "-" + n,
          "Gambar uji " + n,
        ],
      );
      const assetId = assetRow.rows[0].id;
      const variantId = randomUUID();
      const variantChecksum = sha256("brk-variant-" + tag + "-" + n);
      await client.query(
        `INSERT INTO private_core.media_variants
           (id, asset_id, asset_version, variant, format, mime, width, height,
            checksum, byte_size, storage_key, state)
         VALUES ($1, $2, 1, 'processed', 'png', 'image/png', 1, 1, $3, 8, $4, 'ready')`,
        [
          variantId,
          assetId,
          variantChecksum,
          "variants/m07brk-" + tag + "-" + n,
        ],
      );
      await client.query(
        `INSERT INTO private_core.revision_media
           (revision_id, asset_id, variant_id, role, position)
         VALUES ($1, $2, $3, 'inline', $4)`,
        [id, assetId, variantId, n - 1],
      );
      bindings.push({ assetId, variantId, checksum: variantChecksum, n });
    }
    // One-way seal update: the 014 trigger validates the v3 manifests against
    // the live media/taxonomy rows and the live attribution rows.
    const mediaManifest = [...bindings]
      .sort((left, right) =>
        left.assetId < right.assetId
          ? -1
          : left.assetId > right.assetId
            ? 1
            : left.variantId < right.variantId
              ? -1
              : left.variantId > right.variantId
                ? 1
                : 0,
      )
      .map((entry) => ({
        asset: entry.assetId,
        version: 1,
        variant: entry.variantId,
        checksum: entry.checksum,
        license: "CC BY 4.0",
        credit: "Foto sintetis",
        alt: "Gambar uji " + entry.n,
      }));
    await client.query(
      `UPDATE private_core.article_revisions
          SET sealed_at = now(), integrity_version = 'v3', sealed_digest = $2,
              attribution_manifest = $3::jsonb,
              media_manifest = $4::jsonb, taxonomy_manifest = '[]'::jsonb
        WHERE id = $1`,
      [
        id,
        digest,
        JSON.stringify({
          authors: [adminUserId],
          contributors: [adminUserId],
        }),
        JSON.stringify(mediaManifest),
      ],
    );
    return { id, bindings };
  });
  const revisionId = seeded.id;
  const seedBindings = seeded.bindings;

  await withCmsWriter(async (client) => {
    await client.query(
      `INSERT INTO public_read.published_articles
         (article_id, revision_id, revision_no, sealed_digest, payload_digest,
         payload_policy_version, payload, published_at)
       VALUES ($1, $2, 1, $3, $4, 'm07-policy/1', $5::jsonb, now())`,
      [
        articleId,
        revisionId,
        digest,
        digest,
        JSON.stringify({
          title: "Breaking Fixture",
          sealedDigest: digest,
          revision: revisionId,
        }),
      ],
    );
    for (const entry of seedBindings) {
      await client.query(
        `INSERT INTO public_read.published_media
           (article_id, asset_id, variant_id, asset_version, variant_checksum,
            license, credit, alt_text)
         VALUES ($1, $2, $3, 1, $4, 'CC BY 4.0', 'Foto sintetis', $5)`,
        [
          articleId,
          entry.assetId,
          entry.variantId,
          entry.checksum,
          "Gambar uji sintetis",
        ],
      );
    }
  });

  return { articleId, revisionId, digest };
}

async function publishedMediaCount(articleId: string): Promise<number> {
  return withProjectionOwner(async (client) => {
    const result = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n
         FROM public_read.published_media WHERE article_id = $1`,
      [articleId],
    );
    return Number(result.rows[0]!.n);
  });
}

async function readWithdrawnAt(articleId: string): Promise<Date | null> {
  return withProjectionOwner(async (client) => {
    const result = await client.query<{ withdrawnAt: Date | null }>(
      `SELECT withdrawn_at AS "withdrawnAt"
         FROM public_read.published_articles WHERE article_id = $1`,
      [articleId],
    );
    return result.rows[0]?.withdrawnAt ?? null;
  });
}

async function readJournal(breakingId: string): Promise<{
  purgedAt: Date | null;
  receipt: { purgedMedia?: number; at?: string } | null;
}> {
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{
      purgedAt: Date | null;
      receipt: { purgedMedia?: number; at?: string } | null;
    }>(
      `SELECT purged_at AS "purgedAt", receipt
         FROM private_core.publication_breaking WHERE id = $1`,
      [breakingId],
    );
    return result.rows[0]!;
  });
}

async function purgeEvent(
  idempotencyKey: string,
): Promise<{ aggregateId: string; payload: unknown } | null> {
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{
      aggregateId: string;
      payload: unknown;
    }>(
      `SELECT aggregate_id AS "aggregateId", payload
         FROM private_core.outbox
        WHERE idempotency_key = $1 AND event_type = 'article.public.purged'`,
      [idempotencyKey],
    );
    return result.rows[0] ?? null;
  });
}

describe("M07 breaking journal and purge", () => {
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

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;

    adminUserId = await insertUser(migratorPool, {
      name: "Breaking Admin",
      email: `m07brk-admin-${TAG}@infobanglibali.test`,
      tier: "admin",
    });
    const grantId = await insertGrant(migratorPool, {
      userId: adminUserId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    const now = new Date();
    const sessionId = await insertSession(migratorPool, {
      userId: adminUserId,
      grantId,
      authzEpoch: 1,
    });
    adminCtx = {
      requestId: `req-${randomUUID()}`,
      actor: {
        id: adminUserId,
        email: `m07brk-admin-${TAG}@infobanglibali.test`,
        name: "Breaking Admin",
        status: "active",
        accountTier: "admin",
        switchEligible: false,
        homeGrantId: grantId,
        authzEpoch: 1,
        twoFactorEnabled: false,
        version: 1,
      },
      session: {
        id: sessionId,
        userId: adminUserId,
        activeGrantId: grantId,
        authzEpoch: 1,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
        absoluteExpiresAt: new Date(now.getTime() + 2 * 60 * 60 * 1000),
        lastActivityAt: now,
        mfaVerifiedAt: now,
        revokedAt: null,
      },
      activeGrant: {
        id: grantId,
        userId: adminUserId,
        role: "admin",
        scopeType: "org",
        scopeKey: "org",
        revokedAt: null,
      },
      now,
    };
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled([cmsPool?.end(), migratorPool?.end()]);
  });

  it("rejects a reason shorter than 3 characters with 422", async () => {
    const seeded = await seedV3Published(`short-${TAG}`);
    const service = createBreakingService({ db });
    await expect(
      service.declareBreaking(adminCtx, seeded.articleId, {
        supersedesRevisionId: seeded.revisionId,
        reason: "no",
      }),
    ).rejects.toMatchObject({ status: 422, code: "INVALID_REASON" });
  });

  it("returns 404 for an unknown article", async () => {
    const service = createBreakingService({ db });
    await expect(
      service.declareBreaking(adminCtx, randomUUID(), {
        supersedesRevisionId: randomUUID(),
        reason: "Alasan darurat valid",
      }),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("declares breaking, purges media, stamps withdrawal and replays by key", async () => {
    const seeded = await seedV3Published(`purge-${TAG}`);
    const service = createBreakingService({ db });

    const declared = await service.declareBreaking(adminCtx, seeded.articleId, {
      supersedesRevisionId: seeded.revisionId,
      reason: "Konten memuat kesalahan faktual mendesak",
    });
    expect(declared.id).toMatch(/^[0-9a-f-]{36}$/);

    const firstKey = `m07brk-purge-${TAG}-1`;
    const purged = await service.executePurge(adminCtx, seeded.articleId, {
      breakingId: declared.id,
      idempotencyKey: firstKey,
    });
    expect(purged.replay).toBe(false);
    expect(purged.purgedMedia).toBe(2);
    expect(await publishedMediaCount(seeded.articleId)).toBe(0);
    expect(await readWithdrawnAt(seeded.articleId)).not.toBeNull();

    const journal = await readJournal(declared.id);
    expect(journal.purgedAt).not.toBeNull();
    expect(journal.receipt?.purgedMedia).toBe(2);
    expect(journal.receipt?.at).toBeTruthy();

    const event = await purgeEvent(firstKey);
    expect(event?.aggregateId).toBe(seeded.articleId);
    expect(event?.payload).toMatchObject({
      articleId: seeded.articleId,
      breakingId: declared.id,
    });

    const replay = await service.executePurge(adminCtx, seeded.articleId, {
      breakingId: declared.id,
      idempotencyKey: firstKey,
    });
    expect(replay.replay).toBe(true);
    expect(replay.purgedMedia).toBe(2);

    const retry = await service.retryPurge(adminCtx, seeded.articleId, {
      breakingId: declared.id,
      idempotencyKey: firstKey,
    });
    expect(retry.replay).toBe(true);

    const secondKey = `m07brk-purge-${TAG}-2`;
    const repurge = await service.retryPurge(adminCtx, seeded.articleId, {
      breakingId: declared.id,
      idempotencyKey: secondKey,
    });
    expect(repurge.replay).toBe(false);
    expect(repurge.purgedMedia).toBe(0);
    expect(await publishedMediaCount(seeded.articleId)).toBe(0);
  });

  it("rejects an idempotency key reused for a different article", async () => {
    const first = await seedV3Published(`conflict-a-${TAG}`);
    const second = await seedV3Published(`conflict-b-${TAG}`);
    const service = createBreakingService({ db });
    const key = `m07brk-conflict-${TAG}`;

    const journalA = await service.declareBreaking(adminCtx, first.articleId, {
      supersedesRevisionId: first.revisionId,
      reason: "Alasan darurat artikel pertama",
    });
    await service.executePurge(adminCtx, first.articleId, {
      breakingId: journalA.id,
      idempotencyKey: key,
    });

    const journalB = await service.declareBreaking(adminCtx, second.articleId, {
      supersedesRevisionId: second.revisionId,
      reason: "Alasan darurat artikel kedua",
    });
    await expect(
      service.executePurge(adminCtx, second.articleId, {
        breakingId: journalB.id,
        idempotencyKey: key,
      }),
    ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
  });

  it("revokes live preview grants when purging", async () => {
    const seeded = await seedV3Published(`revoke-${TAG}`);
    const tokenHash = createHash("sha256")
      .update(`m07brk-token-${TAG}`)
      .digest("hex");
    await cmsPool.query(
      `INSERT INTO private_core.preview_grants
         (token_hash, revision_id, expires_at, created_by_user_id)
       VALUES ($1, $2, now() + interval '10 minutes', $3)`,
      [tokenHash, seeded.revisionId, adminUserId],
    );
    const service = createBreakingService({ db });
    const declared = await service.declareBreaking(adminCtx, seeded.articleId, {
      supersedesRevisionId: seeded.revisionId,
      reason: "Penarikan darurat dengan tautan pratinjau aktif",
    });
    await service.executePurge(adminCtx, seeded.articleId, {
      breakingId: declared.id,
      idempotencyKey: `m07brk-revoke-${TAG}`,
    });
    const revoked = await withCoreOwner(migratorPool, async (client) => {
      const result = await client.query<{ revoked_at: Date | null }>(
        `SELECT revoked_at FROM private_core.preview_grants WHERE token_hash = $1`,
        [tokenHash],
      );
      return result.rows[0]?.revoked_at ?? null;
    });
    expect(revoked).not.toBeNull();
  });
});
