import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createHmac } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyMigrationsToLatest,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  createCmsAuth,
  createM01AuthService,
  createMediaUploadIntent,
  createTaxonomyService,
  createWorkflowPublicPublicationService,
  finalizeMediaUpload,
  recordArticleApproval,
  verifyArticleRevisionIntegrity,
  verifyLivePublicPayload,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
  type TaxonomyService,
} from "../packages/auth/src/server.js";
import { S3CompatibleStorage } from "../packages/storage-s3/src/server.js";

/**
 * M07 core — public publication against real PostgreSQL (Lane A wiring).
 * v3-only entry, payload binding/tamper, legacy rejection, fresh approval,
 * replay idempotency, withdraw.
 */

const TAG = randomUUID().replace(/-/g, "").slice(0, 8);
const CMS_ORIGIN = "http://127.0.0.1:3002";
const S3_ENDPOINT = process.env.S3MOCK_ENDPOINT ?? "http://127.0.0.1:9090";
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function genBase32Secret(bytes = 20): string {
  const raw = randomBytes(bytes);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of raw) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(input: string): Buffer {
  const clean = input.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error(`Invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totp(secretInput: string, timestampMs = Date.now()): string {
  const key = secretInput.startsWith("base32:")
    ? decodeBase32(secretInput.slice(7))
    : Buffer.from(secretInput, "utf8");
  const counter = Math.floor(timestampMs / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = createHmac("sha1", key).update(message).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
}

function cookiePair(setCookies: string[], name: string): string | null {
  for (const header of setCookies) {
    const first = header.split(";")[0]!.trim();
    if (first.startsWith(`${name}=`)) return first;
  }
  return null;
}

function mergeCookies(existing: string, additions: string[]): string {
  const map = new Map<string, string>();
  for (const chunk of `${existing};${additions.join(";")}`.split(";")) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf("=");
    if (index > 0) map.set(trimmed.slice(0, index), trimmed.slice(index + 1));
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

const doc = (text: string) => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let auth: CmsAuth;
let authService: M01AuthService;
let taxonomy: TaxonomyService;
let storage: S3CompatibleStorage;

let admin1Ctx: AuthenticatedContext;
let admin2Ctx: AuthenticatedContext;

const testSecret = randomBytes(32).toString("hex");
let regionSeq = 0;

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

async function clearAuthRateLimits(): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query("DELETE FROM private_core.auth_rate_limits");
  });
}

async function signInWithMfa(
  email: string,
  password: string,
  secret: string,
): Promise<{ cookie: string; userId: string }> {
  await clearAuthRateLimits();
  const signIn = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
    }),
  );
  expect(signIn.status).toBe(200);
  const partial = mergeCookies("", signIn.headers.getSetCookie());
  const verify = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: partial,
      },
      body: JSON.stringify({ code: totp(secret), trustDevice: false }),
    }),
  );
  expect(verify.status).toBe(200);
  const cookie = cookiePair(
    verify.headers.getSetCookie(),
    "better-auth.session_token",
  );
  expect(cookie).toBeTruthy();
  const me = (await verify.json()) as { user: { id: string } };
  return { cookie: cookie!, userId: me.user.id };
}

async function sessionContext(cookie: string): Promise<AuthenticatedContext> {
  return authService.requireAuthenticatedSession(
    new Headers({ cookie }),
    `req-${randomBytes(4).toString("hex")}`,
  );
}

async function seedOrgAdmin(
  email: string,
  name: string,
): Promise<AuthenticatedContext> {
  return withCoreOwner(async (client) => {
    const user = await client.query<{ id: string }>(
      `INSERT INTO private_core.users (name, email, status, account_tier, switch_eligible, two_factor_enabled)
       VALUES ($1, $2, 'active', 'admin', false, true) RETURNING id`,
      [name, email],
    );
    const userId = user.rows[0]!.id;
    const grant = await client.query<{ id: string }>(
      `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key)
       VALUES ($1, 'admin', 'org', 'org') RETURNING id`,
      [userId],
    );
    const grantId = grant.rows[0]!.id;
    await client.query(
      "UPDATE private_core.users SET home_grant_id = $2 WHERE id = $1",
      [userId, grantId],
    );
    const now = new Date();
    const session = await client.query<{ id: string }>(
      `INSERT INTO private_core.sessions (
         user_id, token, expires_at, absolute_expires_at, active_grant_id,
         authz_epoch, mfa_verified_at, last_activity_at
       ) VALUES ($1, $2, now() + interval '1 hour', now() + interval '2 hours', $3, 1, $4, now())
       RETURNING id`,
      [userId, randomUUID(), grantId, now],
    );
    return {
      requestId: `req-${randomUUID()}`,
      actor: {
        id: userId,
        email,
        name,
        status: "active",
        accountTier: "admin",
        switchEligible: false,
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
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        absoluteExpiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
        lastActivityAt: now,
        mfaVerifiedAt: now,
        revokedAt: null,
      },
      activeGrant: {
        id: grantId,
        userId,
        role: "admin",
        scopeType: "org",
        scopeKey: "org",
        revokedAt: null,
      },
      now,
    };
  });
}

async function readyAsset(owner: AuthenticatedContext) {
  const intent = await createMediaUploadIntent(db, owner, storage, {
    expectedBytes: PNG.byteLength,
    expectedFormat: "png",
    expectedChecksum: sha256(PNG),
    kind: "image",
  });
  const put = await fetch(intent.uploadUrl, { method: "PUT", body: PNG });
  expect(put.status).toBe(200);
  const finalized = await finalizeMediaUpload(db, owner, storage, intent.id, {
    idempotencyKey: `m07pub-${randomUUID()}`,
  });
  const assetId = finalized.asset.id;
  await withCoreOwner(async (client) => {
    await client.query(
      `UPDATE private_core.media_assets
          SET state = 'ready', width = 1, height = 1,
              license = 'CC BY 4.0', credit = 'Foto sintetis',
              alt_text = 'Gambar uji sintetis'
        WHERE id = $1`,
      [assetId],
    );
  });
  const variantId = randomUUID();
  const storageKey = `variants/${randomUUID().replace(/-/g, "")}`;
  await storage.putObject({
    capability: "variants",
    key: storageKey,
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
        storageKey,
      ],
    );
  });
  return {
    assetId,
    variantId,
    version: finalized.asset.version,
    checksum: sha256(PNG),
  };
}

async function readArticleVersion(articleId: string): Promise<number> {
  return withCoreOwner(async (client) => {
    const result = await client.query<{ version: string }>(
      `SELECT version FROM private_core.articles WHERE id = $1`,
      [articleId],
    );
    return Number(result.rows[0]!.version);
  });
}

async function setReviewState(
  revisionId: string,
  state: string,
): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query(
      `UPDATE private_core.revision_workflow
          SET review_state = $2, updated_at = now()
        WHERE revision_id = $1`,
      [revisionId, state],
    );
  });
}

function publishIdentity(ctx: AuthenticatedContext) {
  return {
    userId: ctx.actor.id,
    grantId: ctx.activeGrant.id,
    role: ctx.activeGrant.role as "admin",
    requestId: ctx.requestId,
  };
}

async function setupV3Article(slug: string): Promise<{
  articleId: string;
  v3RevisionId: string;
}> {
  const asset = await readyAsset(admin1Ctx);
  const root = await taxonomy.createCategory(admin1Ctx, {
    slug: `m07-root-${TAG}-${slug}`.slice(0, 60),
    name: `M07 Root ${slug}`,
    parentId: null,
  });
  const child = await taxonomy.createCategory(admin1Ctx, {
    slug: `m07-anak-${TAG}-${slug}`.slice(0, 60),
    name: `M07 Anak ${slug}`,
    parentId: root.id,
  });
  regionSeq += 1;
  const region = await taxonomy.createRegion(admin1Ctx, {
    slug: `m07-kab-${TAG}-${slug}`.slice(0, 60),
    name: `M07 Kab ${slug}`,
    adminCode: `ID-93.0${regionSeq}`,
  });
  const tag = await taxonomy.createTag(admin1Ctx, {
    slug: `m07-tag-${TAG}-${slug}`.slice(0, 60),
    name: `M07 Tag ${slug}`,
  });
  const created = await authService.createArticle(admin1Ctx, {
    slug: `m07-${TAG}-${slug}`,
    deskScopeKey: "desk:bangli",
    title: `M07 ${slug}`,
  });
  const saved = await authService.saveRevision(admin1Ctx, created.id, {
    expectedVersion: 1,
    baseRevisionId: created.workingRevisionId,
    content: doc(`Isi publik ${slug}`),
    metadata: { title: `M07 ${slug}` },
    references: {
      media: [
        {
          asset: asset.assetId,
          version: asset.version,
          variant: asset.variantId,
          checksum: asset.checksum,
          license: "CC BY 4.0",
          credit: "Foto sintetis",
          alt: "Gambar uji sintetis",
          caption: "",
          sourceNote: "",
        },
      ],
      taxonomy: {
        categories: [{ termId: child.id, isPrimary: true }],
        regions: [{ termId: region.id, isPrimary: true }],
        tags: [tag.id],
      },
    },
  });
  return { articleId: created.id, v3RevisionId: saved.id };
}

async function readProjection(articleId: string) {
  // Test-only read through the owning role: core_owner (like portal_reader)
  // has no access to public_read by design.
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE projection_owner");
    const result = await client.query<{
      revisionId: string;
      sealedDigest: string;
      payloadDigest: string | null;
      payloadPolicyVersion: string | null;
      payload: unknown;
      publishedAt: Date;
      withdrawnAt: Date | null;
    }>(
      `SELECT revision_id AS "revisionId", sealed_digest AS "sealedDigest",
              payload_digest AS "payloadDigest",
              payload_policy_version AS "payloadPolicyVersion",
              payload, published_at AS "publishedAt",
              withdrawn_at AS "withdrawnAt"
         FROM public_read.published_articles WHERE article_id = $1`,
      [articleId],
    );
    return result.rows[0] ?? null;
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function tamperPayloadDigest(articleId: string, digest: string) {
  // Threat-model write: a misused runtime writer (cms_runtime holds the
  // publish write grants) edits the projection directly, bypassing the
  // service. The guard trigger still fires under its rights.
  const pool = new Pool({
    connectionString: process.env.CMS_RUNTIME_DATABASE_URL!,
    max: 1,
  });
  try {
    await pool.query(
      `UPDATE public_read.published_articles SET payload_digest = $2 WHERE article_id = $1`,
      [articleId, digest],
    );
  } finally {
    await pool.end();
  }
}

async function publishedMediaCount(articleId: string): Promise<number> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE projection_owner");
    const result = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public_read.published_media WHERE article_id = $1`,
      [articleId],
    );
    return Number(result.rows[0]!.n);
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

describe("M07 public publication core", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error("Run through scripts/with-local-env.mjs m01-test.");
    }
    process.env.CMS_AUTH_SECRET = testSecret;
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
      await client.query("RESET ROLE");
      await client.query("SET ROLE projection_owner");
      await client.query(`
        TRUNCATE TABLE
          public_read.published_media,
          public_read.published_articles,
          public_read.homepage_sections
        RESTART IDENTITY CASCADE`);
      await client.query("RESET ROLE");
      await client.query("SET ROLE audit_owner");
      await client.query("TRUNCATE TABLE audit.audit_events RESTART IDENTITY");
      await client.query("RESET ROLE");
    });
    // A previous suite on the shared disposable DB may have left an
    // emergency freeze engaged — and a missing org control row counts as
    // frozen. Re-seed the open org scope (wf-support pattern).
    await withCoreOwner(async (client) => {
      await client.query(
        `INSERT INTO private_core.emergency_controls
           (scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason)
         VALUES ('org', false, 0, NULL, NULL, 'test-initialized')
         ON CONFLICT (scope_key) DO UPDATE
           SET frozen = false, frozen_by_user_id = NULL, frozen_at = NULL,
               reason = 'test-initialized', updated_at = now()`,
      );
    });

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    storage = new S3CompatibleStorage({
      endpoint: S3_ENDPOINT,
      accessKeyId: "m07pub",
      secretAccessKey: "m07pub",
      buckets: {
        quarantine: `m07pq-${TAG}`,
        originals: `m07po-${TAG}`,
        variants: `m07pv-${TAG}`,
      },
    });
    await storage.ensureBucket("quarantine");
    await storage.ensureBucket("originals");
    await storage.ensureBucket("variants");

    auth = createCmsAuth({
      db,
      secret: testSecret,
      baseURL: CMS_ORIGIN,
      trustedOrigins: [CMS_ORIGIN],
      secureCookies: false,
      enableNextCookies: false,
      clock: () => new Date(),
    });
    authService = createM01AuthService({
      db,
      auth,
      secret: testSecret,
      secureCookies: false,
    });
    taxonomy = createTaxonomyService({ db });

    const ownerSecret = genBase32Secret();
    await authService.bootstrapOwner({
      email: `m07pub-owner-${TAG}@infobanglibali.test`,
      name: "M07 Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["M07-OWN-1"],
    });
    const admin1Secret = genBase32Secret();
    const ownerId = (
      await signInWithMfa(
        `m07pub-owner-${TAG}@infobanglibali.test`,
        "OwnerStrongPassword!99",
        ownerSecret,
      )
    ).userId;
    await authService.provisionFirstAdmin({
      ownerUserId: ownerId,
      email: `m07pub-admin1-${TAG}@infobanglibali.test`,
      name: "M07 Admin Satu",
      password: "AdminStrongPassword!99",
      totpSecret: admin1Secret,
      backupCodes: ["M07-ADM-1"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    const admin1Auth = await signInWithMfa(
      `m07pub-admin1-${TAG}@infobanglibali.test`,
      "AdminStrongPassword!99",
      admin1Secret,
    );
    admin1Ctx = await sessionContext(admin1Auth.cookie);
    admin2Ctx = await seedOrgAdmin(
      `m07pub-admin2-${TAG}@infobanglibali.test`,
      "M07 Admin Dua",
    );
    // Section registry rows the publish path validates against (Lane B UI
    // manages these in production; the test seeds one directly as the
    // runtime writer role).
    await cmsPool.query(
      `INSERT INTO public_read.homepage_sections
         (section_key, title, query_spec, manual_picks, version)
       VALUES ('berita', 'Berita', '{}'::jsonb, '[]'::jsonb, 1)
       ON CONFLICT (section_key) DO NOTHING`,
    );
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled([cmsPool?.end(), migratorPool?.end()]);
  });

  it("publishes a sealed v3 revision with bound payload digest, then replays", async () => {
    const setup = await setupV3Article("terbit");
    await setReviewState(setup.v3RevisionId, "in_review");
    await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: setup.articleId,
      revisionId: setup.v3RevisionId,
    });
    const service = createWorkflowPublicPublicationService({ db });
    const first = await service.publishArticleToPublic(
      publishIdentity(admin1Ctx),
      setup.articleId,
      {
        revisionId: setup.v3RevisionId,
        idempotencyKey: `m07-pub-${TAG}-1`,
        section: "berita",
      },
    );
    expect(first.replay).toBe(false);
    expect(first.payloadDigest).toMatch(/^[0-9a-f]{64}$/);
    const row = await readProjection(setup.articleId);
    expect(row).not.toBeNull();
    expect(row!.revisionId).toBe(setup.v3RevisionId);
    expect(row!.sealedDigest).toBe(first.sealedDigest);
    expect(row!.payloadDigest).toBe(first.payloadDigest);
    expect(row!.payloadPolicyVersion).toBe("m07-policy/1");
    expect(await publishedMediaCount(setup.articleId)).toBe(1);

    const replay = await service.publishArticleToPublic(
      publishIdentity(admin1Ctx),
      setup.articleId,
      {
        revisionId: setup.v3RevisionId,
        idempotencyKey: `m07-pub-${TAG}-1`,
        section: "berita",
      },
    );
    expect(replay.replay).toBe(true);
    expect(replay.payloadDigest).toBe(first.payloadDigest);
  });

  it("rejects legacy v1/v2 revisions without touching the projection", async () => {
    const created = await authService.createArticle(admin1Ctx, {
      slug: `m07-legacy-${TAG}`,
      deskScopeKey: "desk:bangli",
      title: "M07 Legacy",
    });
    const saved = await authService.saveRevision(admin1Ctx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: doc("Isi lawas tanpa referensi"),
      metadata: { title: "M07 Legacy" },
    });
    await setReviewState(saved.id, "in_review");
    await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: created.id,
      revisionId: saved.id,
    });
    const service = createWorkflowPublicPublicationService({ db });
    await expect(
      service.publishArticleToPublic(publishIdentity(admin1Ctx), created.id, {
        revisionId: saved.id,
        idempotencyKey: `m07-pub-${TAG}-legacy`,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "LEGACY_REVISION_INELIGIBLE",
    });
    expect(await readProjection(created.id)).toBeNull();
  });

  it("fails closed on payload-only tamper and heals on republish", async () => {
    const setup = await setupV3Article("rusak");
    await setReviewState(setup.v3RevisionId, "in_review");
    await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: setup.articleId,
      revisionId: setup.v3RevisionId,
    });
    const service = createWorkflowPublicPublicationService({ db });
    await service.publishArticleToPublic(
      publishIdentity(admin1Ctx),
      setup.articleId,
      {
        revisionId: setup.v3RevisionId,
        idempotencyKey: `m07-pub-${TAG}-tamper`,
        section: "berita",
      },
    );
    await tamperPayloadDigest(setup.articleId, "0".repeat(64));
    await expect(
      verifyLivePublicPayload(db, {
        articleId: setup.articleId,
        revisionId: setup.v3RevisionId,
        expectedDigest: "0".repeat(64),
        section: "berita",
      }),
    ).rejects.toMatchObject({ status: 409, code: "PAYLOAD_DIGEST_MISMATCH" });

    const healed = await service.publishArticleToPublic(
      publishIdentity(admin1Ctx),
      setup.articleId,
      {
        revisionId: setup.v3RevisionId,
        idempotencyKey: `m07-pub-${TAG}-heal`,
        section: "berita",
      },
    );
    expect(healed.payloadDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(healed.payloadDigest).not.toBe("0".repeat(64));
    const healedRow = await readProjection(setup.articleId);
    expect(healedRow!.payloadDigest).toBe(healed.payloadDigest);
    await expect(
      verifyLivePublicPayload(db, {
        articleId: setup.articleId,
        revisionId: setup.v3RevisionId,
        expectedDigest: healed.payloadDigest,
        section: "berita",
      }),
    ).resolves.toBeUndefined();
    // A repeated heal with the same key replays instead of writing again.
    const healedAgain = await service.publishArticleToPublic(
      publishIdentity(admin1Ctx),
      setup.articleId,
      {
        revisionId: setup.v3RevisionId,
        idempotencyKey: `m07-pub-${TAG}-heal`,
        section: "berita",
      },
    );
    expect(healedAgain.replay).toBe(true);
    expect(healedAgain.payloadDigest).toBe(healed.payloadDigest);
  });

  it("requires fresh approval on the new v3 revision, then withdraws", async () => {
    const setup = await setupV3Article("setuju");
    await setReviewState(setup.v3RevisionId, "in_review");
    await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: setup.articleId,
      revisionId: setup.v3RevisionId,
    });
    const service = createWorkflowPublicPublicationService({ db });
    const next = await authService.saveRevision(admin1Ctx, setup.articleId, {
      expectedVersion: await readArticleVersion(setup.articleId),
      baseRevisionId: setup.v3RevisionId,
      content: doc("Isi revisi tiga untuk publikasi"),
      metadata: { title: "M07 setuju" },
    });
    // Old approval is bound to the old revision: publishing the successor
    // without fresh approval fails closed.
    await setReviewState(next.id, "in_review");
    await expect(
      service.publishArticleToPublic(
        publishIdentity(admin1Ctx),
        setup.articleId,
        {
          revisionId: next.id,
          idempotencyKey: `m07-pub-${TAG}-stale`,
          section: "berita",
        },
      ),
    ).rejects.toBeTruthy();
    await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: setup.articleId,
      revisionId: next.id,
    });
    const published = await service.publishArticleToPublic(
      publishIdentity(admin1Ctx),
      setup.articleId,
      {
        revisionId: next.id,
        idempotencyKey: `m07-pub-${TAG}-fresh`,
        section: "berita",
      },
    );
    expect(published.replay).toBe(false);

    const withdrawn = await service.withdrawArticleFromPublic(
      publishIdentity(admin1Ctx),
      setup.articleId,
      { idempotencyKey: `m07-wd-${TAG}-1`, reason: "Koreksi redaksi" },
    );
    expect(withdrawn.replay).toBe(false);
    const row = await readProjection(setup.articleId);
    expect(row!.withdrawnAt).not.toBeNull();
    expect(await publishedMediaCount(setup.articleId)).toBe(0);
  });
});
