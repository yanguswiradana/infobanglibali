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
  evaluateApprovalState,
  finalizeMediaUpload,
  recordArticleApproval,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
  type TaxonomyService,
} from "../packages/auth/src/server.js";
import { S3CompatibleStorage } from "../packages/storage-s3/src/server.js";

/**
 * Batch 2 final migration safety gate — lifecycle risks on real PostgreSQL.
 *
 * - 005 rerun after 014 on populated v3 data (v2-only shape vs v3 rows).
 * - 007 rerun with 010 present and repeat approvals by the same Admin
 *   across multiple revisions (legacy article-wide UNIQUE vs populated rows).
 *
 * The supported command (`applyMigrationsToLatest`) is version-aware: 005 is
 * skipped once 014 is present, 007's legacy index DDL is skipped once 010's
 * revision-scoped index is present. No SQL rewritten, no data truncated,
 * reset, or deleted by the migration path.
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
    bits += 8;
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
    (hmac[offset + 3]! & 0xff);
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
let cmsDb: CmsDatabase;
let storage: S3CompatibleStorage;
let auth: CmsAuth;
let authService: M01AuthService;
let taxonomy: TaxonomyService;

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
  const intent = await createMediaUploadIntent(cmsDb, owner, storage, {
    expectedBytes: PNG.byteLength,
    expectedFormat: "png",
    expectedChecksum: sha256(PNG),
    kind: "image",
  });
  const put = await fetch(intent.uploadUrl, { method: "PUT", body: PNG });
  expect(put.status).toBe(200);
  const finalized = await finalizeMediaUpload(
    cmsDb,
    owner,
    storage,
    intent.id,
    {
      idempotencyKey: `mig-${randomUUID()}`,
    },
  );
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

interface DataSnapshot {
  revisions: unknown[];
  approvals: unknown[];
  revisionMedia: unknown[];
  revisionCategories: unknown[];
  revisionRegions: unknown[];
  revisionTags: unknown[];
  articleCount: number;
}

async function snapshotData(articleId: string): Promise<DataSnapshot> {
  return withCoreOwner(async (client) => {
    const revisions = await client.query(
      `SELECT id, revision_no, integrity_version, sealed_digest, content_hash,
              media_manifest, taxonomy_manifest, attribution_manifest
         FROM private_core.article_revisions
        WHERE article_id = $1 ORDER BY revision_no`,
      [articleId],
    );
    const approvals = await client.query(
      `SELECT article_id, revision_id, sealed_digest, policy_version, stage,
              approver_user_id, grant_id, decision, facts_verified
         FROM private_core.approvals
        WHERE article_id = $1 ORDER BY decided_at, id`,
      [articleId],
    );
    const revisionIds = revisions.rows.map((row) => row.id);
    const revisionMedia = await client.query(
      `SELECT revision_id, asset_id, variant_id, role, position
         FROM private_core.revision_media
        WHERE revision_id = ANY($1) ORDER BY revision_id, position`,
      [revisionIds],
    );
    const revisionCategories = await client.query(
      `SELECT revision_id, category_id, is_primary
         FROM private_core.revision_categories
        WHERE revision_id = ANY($1) ORDER BY revision_id, category_id`,
      [revisionIds],
    );
    const revisionRegions = await client.query(
      `SELECT revision_id, region_id, is_primary
         FROM private_core.revision_regions
        WHERE revision_id = ANY($1) ORDER BY revision_id, region_id`,
      [revisionIds],
    );
    const revisionTags = await client.query(
      `SELECT revision_id, tag_id
         FROM private_core.revision_tags
        WHERE revision_id = ANY($1) ORDER BY revision_id, tag_id`,
      [revisionIds],
    );
    const articles = await client.query(
      `SELECT count(*)::text AS n FROM private_core.articles WHERE id = $1`,
      [articleId],
    );
    return {
      revisions: revisions.rows,
      approvals: approvals.rows,
      revisionMedia: revisionMedia.rows,
      revisionCategories: revisionCategories.rows,
      revisionRegions: revisionRegions.rows,
      revisionTags: revisionTags.rows,
      articleCount: Number(articles.rows[0]!.n),
    };
  });
}

interface GuardSnapshot {
  legacyIndex: string | null;
  revisionScopedIndex: string | null;
  constraints: string[];
  triggers: Array<{ name: string; enabled: string }>;
  portalDenied: boolean;
  publisherInsertDenied: boolean;
  cmsVariantInsertDenied: boolean;
  cmsMediaInsertAllowed: boolean;
}

async function snapshotGuards(): Promise<GuardSnapshot> {
  return withCoreOwner(async (client) => {
    const indexes = await client.query<{
      legacy: string | null;
      scoped: string | null;
    }>(
      `SELECT
         to_regclass('private_core.approvals_article_stage_approver_uq')::text AS legacy,
         to_regclass('private_core.approvals_revision_stage_approver_uq')::text AS scoped`,
    );
    const constraints = await client.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint
        WHERE conrelid IN (
          to_regclass('private_core.article_revisions'),
          to_regclass('private_core.approvals'),
          to_regclass('private_core.revision_media')
        )
        ORDER BY conname`,
    );
    const triggers = await client.query<{ name: string; enabled: string }>(
      `SELECT tgname AS name, tgenabled AS enabled FROM pg_trigger
        WHERE tgrelid IN (
          to_regclass('private_core.article_revisions'),
          to_regclass('private_core.approvals'),
          to_regclass('private_core.revision_media'),
          to_regclass('private_core.revision_categories'),
          to_regclass('private_core.media_assets')
        ) AND NOT tgisinternal
        ORDER BY tgname`,
    );
    const privileges = await client.query<{
      portal_denied: boolean;
      publisher_insert_denied: boolean;
      cms_variant_insert_denied: boolean;
      cms_media_insert_allowed: boolean;
    }>(
      `SELECT
         NOT has_table_privilege('portal_reader', 'private_core.media_assets', 'SELECT') AS portal_denied,
         NOT has_table_privilege('worker_publisher', 'private_core.revision_media', 'INSERT') AS publisher_insert_denied,
         NOT has_table_privilege('cms_runtime', 'private_core.media_variants', 'INSERT') AS cms_variant_insert_denied,
         has_table_privilege('cms_runtime', 'private_core.revision_media', 'INSERT') AS cms_media_insert_allowed`,
    );
    const priv = privileges.rows[0]!;
    return {
      legacyIndex: indexes.rows[0]!.legacy,
      revisionScopedIndex: indexes.rows[0]!.scoped,
      constraints: constraints.rows.map((row) => row.name),
      triggers: triggers.rows,
      portalDenied: priv.portal_denied,
      publisherInsertDenied: priv.publisher_insert_denied,
      cmsVariantInsertDenied: priv.cms_variant_insert_denied,
      cmsMediaInsertAllowed: priv.cms_media_insert_allowed,
    };
  });
}

describe("M05/M06 migration lifecycle safety gate", () => {
  let articleId: string;
  let before: { data: DataSnapshot; guards: GuardSnapshot };

  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error("Run through scripts/with-local-env.mjs m01-test.");
    }
    process.env.CMS_AUTH_SECRET = testSecret;
    migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });

    // Supported command on whatever state the shared disposable DB is in
    // (fresh, M04-only, or populated Batch 2): converges to 014.
    await applyMigrationsToLatest(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });

    // Test isolation AFTER the migration path (never before it).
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
      // M07 public projection lives in public_read (projection_owner);
      // core_owner cannot even see those relations.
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

    const pair = createServerDatabasePool(cmsUrl);
    cmsDb = pair.db;
    cmsPool = pair.pool;
    storage = new S3CompatibleStorage({
      endpoint: S3_ENDPOINT,
      accessKeyId: "miglife",
      secretAccessKey: "miglife",
      buckets: {
        quarantine: `miglifeq-${TAG}`,
        originals: `miglifo-${TAG}`,
        variants: `miglifv-${TAG}`,
      },
    });
    await storage.ensureBucket("quarantine");
    await storage.ensureBucket("originals");
    await storage.ensureBucket("variants");

    auth = createCmsAuth({
      db: cmsDb,
      secret: testSecret,
      baseURL: CMS_ORIGIN,
      trustedOrigins: [CMS_ORIGIN],
      secureCookies: false,
      enableNextCookies: false,
      clock: () => new Date(),
    });
    authService = createM01AuthService({
      db: cmsDb,
      auth,
      secret: testSecret,
      secureCookies: false,
    });
    taxonomy = createTaxonomyService({ db: cmsDb });

    const ownerSecret = genBase32Secret();
    await authService.bootstrapOwner({
      email: `miglife-owner-${TAG}@infobanglibali.test`,
      name: "Mig Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["MIG-OWN-1"],
    });
    const admin1Secret = genBase32Secret();
    await authService.provisionFirstAdmin({
      ownerUserId: (
        await signInWithMfa(
          `miglife-owner-${TAG}@infobanglibali.test`,
          "OwnerStrongPassword!99",
          ownerSecret,
        )
      ).userId,
      email: `miglife-admin1-${TAG}@infobanglibali.test`,
      name: "Mig Admin Satu",
      password: "AdminStrongPassword!99",
      totpSecret: admin1Secret,
      backupCodes: ["MIG-ADM-1"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    const ownerAuth = await signInWithMfa(
      `miglife-owner-${TAG}@infobanglibali.test`,
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    expect(ownerAuth.userId).toBeTruthy();
    const admin1Auth = await signInWithMfa(
      `miglife-admin1-${TAG}@infobanglibali.test`,
      "AdminStrongPassword!99",
      admin1Secret,
    );
    admin1Ctx = await sessionContext(admin1Auth.cookie);
    admin2Ctx = await seedOrgAdmin(
      `miglife-admin2-${TAG}@infobanglibali.test`,
      "Mig Admin Dua",
    );

    // Populated Batch 2 state: v3 revision with media + taxonomy, then a
    // carried v3 successor, with the SAME admin approving BOTH revisions
    // (repeat approvals across revisions — arms the 007 rerun risk).
    const asset = await readyAsset(admin1Ctx);
    const root = await taxonomy.createCategory(admin1Ctx, {
      slug: `mig-root-${TAG}`.slice(0, 60),
      name: `Mig Root ${TAG}`,
      parentId: null,
    });
    const child = await taxonomy.createCategory(admin1Ctx, {
      slug: `mig-anak-${TAG}`.slice(0, 60),
      name: `Mig Anak ${TAG}`,
      parentId: root.id,
    });
    regionSeq += 1;
    const region = await taxonomy.createRegion(admin1Ctx, {
      slug: `mig-kab-${TAG}`.slice(0, 60),
      name: `Mig Kab ${TAG}`,
      adminCode: `ID-92.0${regionSeq}`,
    });
    const tag = await taxonomy.createTag(admin1Ctx, {
      slug: `mig-tag-${TAG}`.slice(0, 60),
      name: `Mig Tag ${TAG}`,
    });
    const refs = {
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
    };

    const created = await authService.createArticle(admin1Ctx, {
      slug: `miglife-${TAG}`,
      deskScopeKey: "desk:bangli",
      title: "Mig Life",
    });
    articleId = created.id;
    const second = await authService.saveRevision(admin1Ctx, articleId, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: doc("Isi migrasi hidup"),
      metadata: { title: "Mig Life" },
      references: refs,
    });
    await setReviewState(second.id, "in_review");
    await recordArticleApproval({
      db: cmsDb,
      ctx: admin2Ctx,
      articleId,
      revisionId: second.id,
    });
    const third = await authService.saveRevision(admin1Ctx, articleId, {
      expectedVersion: await readArticleVersion(articleId),
      baseRevisionId: second.id,
      content: doc("Isi migrasi hidup revisi tiga"),
      metadata: { title: "Mig Life" },
    });
    await setReviewState(third.id, "in_review");
    await recordArticleApproval({
      db: cmsDb,
      ctx: admin2Ctx,
      articleId,
      revisionId: third.id,
    });
    const evaluation = await evaluateApprovalState(cmsDb, {
      articleId,
      revisionId: third.id,
    });
    expect(evaluation.approvalComplete).toBe(true);

    before = {
      data: await snapshotData(articleId),
      guards: await snapshotGuards(),
    };
    expect(before.guards.legacyIndex).toBeNull();
    expect(before.guards.revisionScopedIndex).not.toBeNull();

    // Execute the supported migration command again on the populated state.
    await applyMigrationsToLatest(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled([cmsPool?.end(), migratorPool?.end()]);
  });

  it("leaves revision data, manifests, hashes, approvals and references unchanged", async () => {
    const after = await snapshotData(articleId);
    expect(after).toEqual(before.data);
  });

  it("keeps v3 constraints and triggers active without rearming legacy uniqueness", async () => {
    const guards = await snapshotGuards();
    expect(guards.legacyIndex).toBeNull();
    expect(guards.revisionScopedIndex).toBe(before.guards.revisionScopedIndex);
    for (const name of [
      "article_revisions_integrity_shape_chk",
      "article_revisions_media_manifest_shape_chk",
      "article_revisions_taxonomy_manifest_shape_chk",
      "article_revisions_manifest_pair_chk",
    ]) {
      expect(guards.constraints).toContain(name);
    }
    expect(guards.constraints).toEqual(before.guards.constraints);
    const sealGuards = guards.triggers.filter((trigger) =>
      trigger.name.includes("seal_guard"),
    );
    expect(sealGuards.length).toBeGreaterThan(0);
    for (const trigger of guards.triggers) {
      expect(trigger.enabled).not.toBe("D");
    }
    expect(guards.triggers).toEqual(before.guards.triggers);
  });

  it("preserves the publication boundary", async () => {
    const guards = await snapshotGuards();
    expect(guards.portalDenied).toBe(true);
    expect(guards.publisherInsertDenied).toBe(true);
    expect(guards.cmsVariantInsertDenied).toBe(true);
    expect(guards.cmsMediaInsertAllowed).toBe(true);
    expect(guards).toEqual(before.guards);
  });
});
