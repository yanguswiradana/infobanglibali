import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createHmac } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  applyM03ArticleMigration,
  applyM03IntegrityMigration,
  applyM04ApprovalMigration,
  applyM04ApprovalUniquenessMigration,
  applyM04AssignmentsReviewsMigration,
  applyM04PublicationMigration,
  applyM04SchedulesFreezeMigration,
  applyM04SealMigration,
  applyM05MediaMigration,
  applyM06ClassificationMigration,
  applyM06SealMigration,
  applyM06TaxonomyMigration,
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
  requireSealedRevision,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
  type TaxonomyService,
} from "../packages/auth/src/server.js";
import { S3CompatibleStorage } from "../packages/storage-s3/src/server.js";

/**
 * Batch 2 verification — sticky v3 lineage (HIGH fix) against PostgreSQL.
 *
 * Covers what no other suite exercises through the service:
 * - a content-only save on a v3 base carries bindings forward and stays v3;
 * - intentional reference removal cannot produce a gate-bypassing v2;
 * - concurrent saves serialize with exactly one v3 successor;
 * - approvals bound to the old sealed digest do not transfer to the new v3.
 */

const TAG = randomUUID().replace(/-/g, "").slice(0, 8);
const CMS_ORIGIN = "http://127.0.0.1:3002";
const S3_ENDPOINT = process.env.S3MOCK_ENDPOINT ?? "http://127.0.0.1:9090";
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
let regionSeq = 0;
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
let db: CmsDatabase;
let auth: CmsAuth;
let authService: M01AuthService;
let taxonomy: TaxonomyService;
let storage: S3CompatibleStorage;

let ownerCtx: AuthenticatedContext;
let admin1Ctx: AuthenticatedContext;
let admin2Ctx: AuthenticatedContext;

const testSecret = randomBytes(32).toString("hex");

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

async function signInAndEnableMfa(
  email: string,
  password: string,
): Promise<{ cookie: string; secret: string }> {
  await clearAuthRateLimits();
  const signIn = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
    }),
  );
  expect(signIn.status).toBe(200);
  const preCookie = cookiePair(
    signIn.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  const enable = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/enable`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: preCookie,
      },
      body: JSON.stringify({ password }),
    }),
  );
  expect(enable.status).toBe(200);
  const { totpURI } = (await enable.json()) as { totpURI: string };
  const secret = `base32:${new URL(totpURI).searchParams.get("secret")}`;
  const verify = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: preCookie,
      },
      body: JSON.stringify({ code: totp(secret), trustDevice: false }),
    }),
  );
  expect(verify.status).toBe(200);
  const cookie = cookiePair(
    verify.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  return { cookie, secret };
}

async function enrollAdmin(input: {
  email: string;
  name: string;
  password: string;
}): Promise<AuthenticatedContext> {
  const invitation = await authService.createInvitation(ownerCtx, {
    email: input.email,
    name: input.name,
    accountTier: "admin",
    switchEligible: false,
    grants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
    homeGrantIndex: 0,
    expiresInHours: 72,
  });
  let token: string;
  if (invitation.approvalRequired) {
    const confirmed = await authService.confirmAdminInvitation(admin1Ctx, {
      invitationId: invitation.invitationId,
      proposalHash: invitation.proposalHash,
      decision: "approved",
    });
    if (confirmed.approvalStatus !== "approved") {
      throw new Error("admin invitation was not approved");
    }
    token = confirmed.token;
  } else {
    token = invitation.token;
  }
  const accepted = await authService.acceptInvitation({
    token,
    password: input.password,
    requestId: `req-acc-${randomBytes(4).toString("hex")}`,
  });
  const activated = await signInAndEnableMfa(accepted.email, input.password);
  return sessionContext(activated.cookie);
}

async function readyAsset(owner: AuthenticatedContext): Promise<{
  assetId: string;
  variantId: string;
  version: number;
  checksum: string;
}> {
  const intent = await createMediaUploadIntent(db, owner, storage, {
    expectedBytes: PNG.byteLength,
    expectedFormat: "png",
    expectedChecksum: sha256(PNG),
    kind: "image",
  });
  const put = await fetch(intent.uploadUrl, { method: "PUT", body: PNG });
  expect(put.status).toBe(200);
  const finalized = await finalizeMediaUpload(db, owner, storage, intent.id, {
    idempotencyKey: `v3lin-${randomUUID()}`,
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

async function revisionRow(revisionId: string): Promise<{
  integrityVersion: string;
  sealedDigest: string;
  revisionNo: number;
}> {
  return withCoreOwner(async (client) => {
    const result = await client.query<{
      integrity_version: string;
      sealed_digest: string;
      revision_no: number;
    }>(
      `SELECT integrity_version, sealed_digest, revision_no
         FROM private_core.article_revisions WHERE id = $1`,
      [revisionId],
    );
    const row = result.rows[0]!;
    return {
      integrityVersion: row.integrity_version,
      sealedDigest: row.sealed_digest,
      revisionNo: Number(row.revision_no),
    };
  });
}

async function mediaBindingCount(revisionId: string): Promise<number> {
  return withCoreOwner(async (client) => {
    const result = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM private_core.revision_media
        WHERE revision_id = $1`,
      [revisionId],
    );
    return Number(result.rows[0]!.n);
  });
}

async function taxonomyBindingCount(revisionId: string): Promise<number> {
  return withCoreOwner(async (client) => {
    const result = await client.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM private_core.revision_categories WHERE revision_id = $1)
            + (SELECT count(*) FROM private_core.revision_regions WHERE revision_id = $1)
            + (SELECT count(*) FROM private_core.revision_tags WHERE revision_id = $1)::int AS n`,
      [revisionId],
    );
    return Number(result.rows[0]!.n);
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

// articles.version is bigint, so pg returns text: coerce for saveRevision.
async function readArticleVersion(articleId: string): Promise<number> {
  return withCoreOwner(async (client) => {
    const result = await client.query<{ version: string }>(
      `SELECT version FROM private_core.articles WHERE id = $1`,
      [articleId],
    );
    return Number(result.rows[0]!.version);
  });
}

async function setupV3Article(slug: string): Promise<{
  articleId: string;
  v3RevisionId: string;
  asset: {
    assetId: string;
    variantId: string;
    version: number;
    checksum: string;
  };
  categoryId: string;
  tagId: string;
}> {
  const asset = await readyAsset(admin1Ctx);
  const root = await taxonomy.createCategory(admin1Ctx, {
    slug: `v3-root-${TAG}-${slug}`.slice(0, 60),
    name: `V3 Root ${slug}`,
    parentId: null,
  });
  const child = await taxonomy.createCategory(admin1Ctx, {
    slug: `v3-anak-${TAG}-${slug}`.slice(0, 60),
    name: `V3 Anak ${slug}`,
    parentId: root.id,
  });
  const tag = await taxonomy.createTag(admin1Ctx, {
    slug: `v3-tag-${TAG}-${slug}`.slice(0, 60),
    name: `V3 Tag ${slug}`,
  });
  regionSeq += 1;
  const region = await taxonomy.createRegion(admin1Ctx, {
    slug: `v3-kab-${TAG}-${slug}`.slice(0, 60),
    name: `V3 Kab ${slug}`,
    adminCode: `ID-91.0${regionSeq}`,
  });

  const created = await authService.createArticle(admin1Ctx, {
    slug: `v3-${TAG}-${slug}`,
    deskScopeKey: "desk:bangli",
    title: `V3 ${slug}`,
  });
  const saved = await authService.saveRevision(admin1Ctx, created.id, {
    expectedVersion: 1,
    baseRevisionId: created.workingRevisionId,
    content: doc(`Isi bervisi ${slug}`),
    metadata: { title: `V3 ${slug}` },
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
  const sealed = await revisionRow(saved.id);
  expect(sealed.integrityVersion).toBe("v3");
  return {
    articleId: created.id,
    v3RevisionId: saved.id,
    asset,
    categoryId: child.id,
    tagId: tag.id,
  };
}

describe("M05/M06 sticky v3 lineage against PostgreSQL", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error("Run through scripts/with-local-env.mjs m01-test.");
    }
    process.env.CMS_AUTH_SECRET = testSecret;
    migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });
    // Pre-migration truncate: this suite leaves sealed v3 rows behind, and
    // re-applying 005 (v2-only shape check) over them would fail. Guarded by
    // to_regclass so the first run on a fresh database is a no-op.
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
    await applyM04ApprovalUniquenessMigration(migratorPool);
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);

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
      await client.query("RESET ROLE");
      await client.query("SET ROLE audit_owner");
      await client.query("TRUNCATE TABLE audit.audit_events RESTART IDENTITY");
      await client.query("RESET ROLE");
    });

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    storage = new S3CompatibleStorage({
      endpoint: S3_ENDPOINT,
      accessKeyId: "v3lin",
      secretAccessKey: "v3lin",
      buckets: {
        quarantine: `v3linq-${TAG}`,
        originals: `v3lino-${TAG}`,
        variants: `v3linv-${TAG}`,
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
      email: `v3lin-owner-${TAG}@infobanglibali.test`,
      name: "V3 Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["V3L-OWN-1"],
    });
    const admin1Secret = genBase32Secret();
    await authService.provisionFirstAdmin({
      ownerUserId: (
        await signInWithMfa(
          `v3lin-owner-${TAG}@infobanglibali.test`,
          "OwnerStrongPassword!99",
          ownerSecret,
        )
      ).userId,
      email: `v3lin-admin1-${TAG}@infobanglibali.test`,
      name: "V3 Admin Satu",
      password: "AdminStrongPassword!99",
      totpSecret: admin1Secret,
      backupCodes: ["V3L-ADM-1"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    const ownerAuth = await signInWithMfa(
      `v3lin-owner-${TAG}@infobanglibali.test`,
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    ownerCtx = await sessionContext(ownerAuth.cookie);
    const admin1Auth = await signInWithMfa(
      `v3lin-admin1-${TAG}@infobanglibali.test`,
      "AdminStrongPassword!99",
      admin1Secret,
    );
    admin1Ctx = await sessionContext(admin1Auth.cookie);
    admin2Ctx = await enrollAdmin({
      email: `v3lin-admin2-${TAG}@infobanglibali.test`,
      name: "V3 Admin Dua",
      password: "AdminTwoStrongPassword!99",
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([cmsPool?.end(), migratorPool?.end()]);
  });

  it("stays v3 and preserves bindings when references are omitted", async () => {
    const setup = await setupV3Article("bawa");
    const articleVersion = await readArticleVersion(setup.articleId);

    const saved = await authService.saveRevision(admin1Ctx, setup.articleId, {
      expectedVersion: articleVersion,
      baseRevisionId: setup.v3RevisionId,
      content: doc("Isi revisi tanpa referensi eksplisit"),
      metadata: { title: "V3 bawa" },
    });
    const sealed = await revisionRow(saved.id);
    expect(sealed.integrityVersion).toBe("v3");
    expect(sealed.revisionNo).toBe(3);
    expect(await mediaBindingCount(saved.id)).toBe(1);
    expect(await taxonomyBindingCount(saved.id)).toBe(3);
    const resealed = await requireSealedRevision(db, saved.id);
    expect(resealed.digest).toBe(sealed.sealedDigest);
    const baseResealed = await requireSealedRevision(db, setup.v3RevisionId);
    expect(baseResealed.digest).not.toBe(sealed.sealedDigest);
  });

  it("rejects intentional reference removal without creating a v2", async () => {
    const setup = await setupV3Article("hapus");
    const articleVersion = await readArticleVersion(setup.articleId);

    await expect(
      authService.saveRevision(admin1Ctx, setup.articleId, {
        expectedVersion: articleVersion,
        baseRevisionId: setup.v3RevisionId,
        content: doc("Isi dengan referensi dikosongkan"),
        metadata: { title: "V3 hapus" },
        references: {
          media: [],
          taxonomy: { categories: [], regions: [], tags: [] },
        },
      }),
    ).rejects.toBeTruthy();

    const versions = await withCoreOwner(async (client) => {
      const result = await client.query<{ integrity_version: string }>(
        `SELECT integrity_version FROM private_core.article_revisions
          WHERE article_id = $1 ORDER BY revision_no`,
        [setup.articleId],
      );
      return result.rows.map((row) => row.integrity_version);
    });
    expect(versions).toEqual(["v2", "v3"]);
  });

  it("serializes concurrent saves with exactly one v3 successor", async () => {
    const setup = await setupV3Article("balap");
    const articleVersion = await readArticleVersion(setup.articleId);

    const attempts = await Promise.allSettled([
      authService.saveRevision(admin1Ctx, setup.articleId, {
        expectedVersion: articleVersion,
        baseRevisionId: setup.v3RevisionId,
        content: doc("Isi balap A"),
        metadata: { title: "V3 balap" },
      }),
      authService.saveRevision(admin1Ctx, setup.articleId, {
        expectedVersion: articleVersion,
        baseRevisionId: setup.v3RevisionId,
        content: doc("Isi balap B"),
        metadata: { title: "V3 balap" },
      }),
    ]);
    const fulfilled = attempts.filter((r) => r.status === "fulfilled");
    const rejected = attempts.filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
    });

    const versions = await withCoreOwner(async (client) => {
      const result = await client.query<{ integrity_version: string }>(
        `SELECT integrity_version FROM private_core.article_revisions
          WHERE article_id = $1 ORDER BY revision_no`,
        [setup.articleId],
      );
      return result.rows.map((row) => row.integrity_version);
    });
    expect(versions).toEqual(["v2", "v3", "v3"]);
  });

  it("does not transfer approvals to the carried v3 successor", async () => {
    const setup = await setupV3Article("setuju");
    await setReviewState(setup.v3RevisionId, "in_review");
    const sealed = await requireSealedRevision(db, setup.v3RevisionId);
    const approval = await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: setup.articleId,
      revisionId: setup.v3RevisionId,
    });
    expect(approval.approval.sealedDigest).toBe(sealed.digest);
    expect(approval.approvalComplete).toBe(true);
    const whileWorking = await evaluateApprovalState(db, {
      articleId: setup.articleId,
      revisionId: setup.v3RevisionId,
    });
    expect(whileWorking.approvalComplete).toBe(true);

    const articleVersion = await readArticleVersion(setup.articleId);
    const next = await authService.saveRevision(admin1Ctx, setup.articleId, {
      expectedVersion: articleVersion,
      baseRevisionId: setup.v3RevisionId,
      content: doc("Isi pasca-persetujuan"),
      metadata: { title: "V3 setuju" },
    });
    const nextSealed = await revisionRow(next.id);
    expect(nextSealed.integrityVersion).toBe("v3");
    expect(nextSealed.sealedDigest).not.toBe(sealed.digest);

    const evaluation = await evaluateApprovalState(db, {
      articleId: setup.articleId,
      revisionId: next.id,
    });
    expect(evaluation.approvalComplete).toBe(false);
    expect(evaluation.recordedStages).toEqual([]);
    const oldEvaluation = await evaluateApprovalState(db, {
      articleId: setup.articleId,
      revisionId: setup.v3RevisionId,
    });
    // Supersession: the old approval row still exists bound to the old
    // digest (recorded stage intact) but no longer confers currency.
    expect(oldEvaluation.isCurrentWorkingRevision).toBe(false);
    expect(oldEvaluation.recordedStages).toContain("standard");
    expect(oldEvaluation.approvalComplete).toBe(false);
    const bound = await withCoreOwner(async (client) => {
      const result = await client.query<{
        revision_id: string;
        sealed_digest: string;
      }>(
        `SELECT revision_id, sealed_digest FROM private_core.approvals
          WHERE article_id = $1`,
        [setup.articleId],
      );
      return result.rows;
    });
    expect(bound.length).toBe(1);
    expect(bound[0]!.revision_id).toBe(setup.v3RevisionId);
    expect(bound[0]!.sealed_digest).toBe(sealed.digest);
  });
});
