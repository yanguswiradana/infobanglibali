import { createHash, randomUUID } from "node:crypto";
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
  createMediaUploadIntent,
  expireAbandonedUploads,
  finalizeMediaUpload,
  type AuthenticatedContext,
  verifyArticleRevisionIntegrity,
} from "../packages/auth/src/server.js";
import { S3CompatibleStorage } from "../packages/storage-s3/src/server.js";
import {
  MEDIA_LIMITS,
  createMediaUploadIntentSchema,
} from "../packages/validation/src/media.js";

const TAG = randomUUID().replace(/-/g, "").slice(0, 8);
const S3_ENDPOINT = process.env.S3MOCK_ENDPOINT ?? "http://127.0.0.1:9090";

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const WEBP = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let storage: S3CompatibleStorage;

let uploader: AuthenticatedContext;
let otherStaff: AuthenticatedContext;
let quotaUser: AuthenticatedContext;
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

async function upload(url: string, bytes: Uint8Array) {
  const response = await fetch(url, { method: "PUT", body: bytes });
  expect(response.status).toBe(200);
}

async function createIntent(
  ctx: AuthenticatedContext,
  bytes: Uint8Array,
  overrides: {
    format?: "jpeg" | "png" | "webp";
    expectedBytes?: number;
    expectedChecksum?: string;
    kind?: "image" | "video" | "audio" | "document";
  } = {},
) {
  return createMediaUploadIntent(db, ctx, storage, {
    expectedBytes: overrides.expectedBytes ?? bytes.byteLength,
    expectedFormat: overrides.format ?? "png",
    expectedChecksum: overrides.expectedChecksum ?? sha256(bytes),
    kind: overrides.kind ?? "image",
  });
}

async function intentRow(id: string) {
  return withCoreOwner(async (client) => {
    const result = await client.query(
      "SELECT state, asset_id, key FROM private_core.media_upload_intents WHERE id = $1",
      [id],
    );
    return result.rows[0];
  });
}

async function countAssets() {
  return withCoreOwner(async (client) => {
    const result = await client.query(
      "SELECT count(*)::int AS n FROM private_core.media_assets",
    );
    return result.rows[0].n as number;
  });
}

describe("M05 media upload intents and quarantine finalize", () => {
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
        quarantine: `m05q-${TAG}`,
        originals: `m05o-${TAG}`,
        variants: `m05v-${TAG}`,
      },
    });
    await storage.ensureBucket("quarantine");
    await storage.ensureBucket("originals");
    await storage.ensureBucket("variants");

    uploader = await seedUser({
      email: "m05i-uploader@infobanglibali.test",
      name: "M05 Uploader",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    // Own-scope keys are actor ids.
    await withCoreOwner(async (client) => {
      await client.query(
        "UPDATE private_core.role_grants SET scope_key = $2 WHERE id = $1",
        [uploader.activeGrant.id, uploader.actor.id],
      );
    });
    uploader.activeGrant.scopeKey = uploader.actor.id;
    otherStaff = await seedUser({
      email: "m05i-other@infobanglibali.test",
      name: "M05 Other",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    await withCoreOwner(async (client) => {
      await client.query(
        "UPDATE private_core.role_grants SET scope_key = $2 WHERE id = $1",
        [otherStaff.activeGrant.id, otherStaff.actor.id],
      );
    });
    otherStaff.activeGrant.scopeKey = otherStaff.actor.id;
    quotaUser = await seedUser({
      email: "m05i-quota@infobanglibali.test",
      name: "M05 Quota",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    await withCoreOwner(async (client) => {
      await client.query(
        "UPDATE private_core.role_grants SET scope_key = $2 WHERE id = $1",
        [quotaUser.activeGrant.id, quotaUser.actor.id],
      );
    });
    quotaUser.activeGrant.scopeKey = quotaUser.actor.id;
    orgAdmin = await seedUser({
      email: "m05i-admin@infobanglibali.test",
      name: "M05 Admin",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([cmsPool?.end(), migratorPool?.end()]);
  });

  it("issues a signed quarantine capability and finalizes verified bytes idempotently", async () => {
    const intent = await createIntent(uploader, PNG);
    expect(intent.uploadUrl).toContain("/media/");
    expect(intent.uploadUrl).toContain("X-Amz-Signature=");
    expect(intent.uploadUrl).not.toContain("client");
    expect(intent.uploadUrl).not.toContain("passwd");
    await upload(intent.uploadUrl, PNG);

    const first = await finalizeMediaUpload(db, uploader, storage, intent.id, {
      idempotencyKey: `finalize-${TAG}-happy-1`,
    });
    expect(first.replay).toBe(false);
    expect(first.asset.checksum).toBe(sha256(PNG));
    expect(first.asset.byteSize).toBe(PNG.byteLength);
    expect(first.asset.mimeType).toBe("image/png");
    expect(first.asset.state).toBe("pending");
    expect(first.job.state).toBe("queued");
    expect(first.job.assetId).toBe(first.asset.id);

    const second = await finalizeMediaUpload(db, uploader, storage, intent.id, {
      idempotencyKey: `finalize-${TAG}-happy-1`,
    });
    expect(second.replay).toBe(true);
    expect(second.asset.id).toBe(first.asset.id);
    expect(second.job.id).toBe(first.job.id);

    const row = await intentRow(intent.id);
    expect(row.state).toBe("finalized");
    expect(row.asset_id).toBe(first.asset.id);

    // Confidential private keys/URLs never appear in the asset DTO.
    const serialized = JSON.stringify(first.asset).toLowerCase();
    expect(serialized).not.toContain("quarantine");
    expect(serialized).not.toContain("storage");
    expect(serialized).not.toContain("http");

    const jobs = await withCoreOwner(async (client) => {
      const result = await client.query(
        "SELECT count(*)::int AS n FROM private_core.media_processing_jobs WHERE asset_id = $1",
        [first.asset.id],
      );
      return result.rows[0].n as number;
    });
    expect(jobs).toBe(1);
  });

  it("rejects a reused intent with a different Idempotency-Key", async () => {
    const intent = await createIntent(uploader, PNG);
    await upload(intent.uploadUrl, PNG);
    await finalizeMediaUpload(db, uploader, storage, intent.id, {
      idempotencyKey: `finalize-${TAG}-reuse-a`,
    });
    await expect(
      finalizeMediaUpload(db, uploader, storage, intent.id, {
        idempotencyKey: `finalize-${TAG}-reuse-b`,
      }),
    ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
  });

  it("rejects expired intents and marks them expired", async () => {
    const intent = await createIntent(uploader, PNG);
    const expiredContext = {
      ...uploader,
      now: new Date(
        Date.now() + (MEDIA_LIMITS.capabilityTtlSeconds + 5) * 1000,
      ),
    };
    await expect(
      finalizeMediaUpload(db, expiredContext, storage, intent.id, {
        idempotencyKey: `finalize-${TAG}-expired`,
      }),
    ).rejects.toMatchObject({ status: 410, code: "INTENT_EXPIRED" });
    expect((await intentRow(intent.id)).state).toBe("expired");
  });

  it("rejects size, checksum, format and missing-object mismatches without creating assets", async () => {
    const before = await countAssets();

    const sizeIntent = await createIntent(uploader, PNG, {
      expectedBytes: PNG.byteLength + 1,
    });
    await upload(sizeIntent.uploadUrl, PNG);
    await expect(
      finalizeMediaUpload(db, uploader, storage, sizeIntent.id, {
        idempotencyKey: `finalize-${TAG}-size`,
      }),
    ).rejects.toMatchObject({ status: 422, code: "SIZE_MISMATCH" });

    const checksumIntent = await createIntent(uploader, PNG, {
      expectedChecksum: sha256(JPEG),
    });
    await upload(checksumIntent.uploadUrl, PNG);
    await expect(
      finalizeMediaUpload(db, uploader, storage, checksumIntent.id, {
        idempotencyKey: `finalize-${TAG}-checksum`,
      }),
    ).rejects.toMatchObject({ status: 422, code: "CHECKSUM_MISMATCH" });

    const formatIntent = await createIntent(uploader, JPEG, { format: "png" });
    await upload(formatIntent.uploadUrl, JPEG);
    await expect(
      finalizeMediaUpload(db, uploader, storage, formatIntent.id, {
        idempotencyKey: `finalize-${TAG}-format`,
      }),
    ).rejects.toMatchObject({ status: 422, code: "FORMAT_MISMATCH" });

    const missing = await createIntent(uploader, WEBP, { format: "webp" });
    await expect(
      finalizeMediaUpload(db, uploader, storage, missing.id, {
        idempotencyKey: `finalize-${TAG}-missing`,
      }),
    ).rejects.toMatchObject({ status: 409, code: "UPLOAD_NOT_FOUND" });

    expect(await countAssets()).toBe(before);
    for (const intent of [sizeIntent, checksumIntent, formatIntent]) {
      expect((await intentRow(intent.id)).state).toBe("open");
    }
  });

  it("denies cross-staff finalize and keeps the intent open", async () => {
    const intent = await createIntent(uploader, PNG);
    await upload(intent.uploadUrl, PNG);
    await expect(
      finalizeMediaUpload(db, otherStaff, storage, intent.id, {
        idempotencyKey: `finalize-${TAG}-cross`,
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    expect((await intentRow(intent.id)).state).toBe("open");
  });

  it("enforces open-intent quota per user", async () => {
    for (
      let index = 0;
      index < MEDIA_LIMITS.maxOpenIntentsPerUser;
      index += 1
    ) {
      await createIntent(quotaUser, PNG);
    }
    await expect(createIntent(quotaUser, PNG)).rejects.toMatchObject({
      status: 429,
      code: "MEDIA_QUOTA_EXCEEDED",
    });
  });

  it("expires abandoned uploads and deletes only unreferenced quarantine objects", async () => {
    const intent = await createIntent(uploader, PNG);
    await upload(intent.uploadUrl, PNG);
    const beforeAssets = await countAssets();
    const later = new Date(
      Date.now() + (MEDIA_LIMITS.capabilityTtlSeconds + 5) * 1000,
    );
    const result = await expireAbandonedUploads(db, storage, later, 25);
    expect(result.expired).toBeGreaterThanOrEqual(1);
    expect((await intentRow(intent.id)).state).toBe("expired");
    expect(await countAssets()).toBe(beforeAssets);

    const key = (await intentRow(intent.id)).key as string;
    const stat = await storage.headObject({ capability: "quarantine", key });
    expect(stat).toBeNull();
  });

  it("passes the intent kind through with allowlist validation", async () => {
    const intent = await createIntent(uploader, PNG, { kind: "document" });
    await upload(intent.uploadUrl, PNG);
    const result = await finalizeMediaUpload(db, uploader, storage, intent.id, {
      idempotencyKey: `finalize-${TAG}-kind`,
    });
    expect(result.asset.kind).toBe("document");
    const invalid = createMediaUploadIntentSchema.safeParse({
      expectedBytes: 12,
      expectedFormat: "png",
      expectedChecksum: sha256(PNG),
      kind: "executable",
    });
    expect(invalid.success).toBe(false);
  });

  it("serializes concurrent intent creation so quotas cannot be bypassed", async () => {
    const concurrencyUser = await seedUser({
      email: "m05i-concurrent@infobanglibali.test",
      name: "M05 Concurrent",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    for (
      let index = 0;
      index < MEDIA_LIMITS.maxOpenIntentsPerUser - 1;
      index += 1
    ) {
      await createIntent(concurrencyUser, PNG);
    }
    const results = await Promise.allSettled([
      createIntent(concurrencyUser, PNG),
      createIntent(concurrencyUser, PNG),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 429,
      code: "MEDIA_QUOTA_EXCEEDED",
    });
    const open = await withCoreOwner(async (client) => {
      const result = await client.query(
        "SELECT count(*)::int AS n FROM private_core.media_upload_intents WHERE owner_user_id = $1 AND state = 'open'",
        [concurrencyUser.actor.id],
      );
      return result.rows[0].n as number;
    });
    expect(open).toBe(MEDIA_LIMITS.maxOpenIntentsPerUser);
  });

  it("rejects client-supplied URLs/unknown fields and client-chosen keys", () => {
    const parsed = createMediaUploadIntentSchema.safeParse({
      expectedBytes: 12,
      expectedFormat: "png",
      expectedChecksum: sha256(PNG),
      url: "https://evil.example/remote.png",
      key: "client/chosen.png",
      filename: "../../etc/passwd",
      mime: "image/png",
    });
    expect(parsed.success).toBe(false);
  });

  it("scopes list results by desk/own grant", async () => {
    const { listMedia } = await import("../packages/auth/src/server.js");
    const own = await listMedia(db, uploader, { limit: 50 });
    expect(own.length).toBeGreaterThan(0);
    const other = await listMedia(db, otherStaff, { limit: 50 });
    expect(
      other.every((asset) => asset.ownerUserId === otherStaff.actor.id),
    ).toBe(true);
    const all = await listMedia(db, orgAdmin, { limit: 50 });
    expect(all.length).toBeGreaterThanOrEqual(own.length);
    await expect(
      listMedia(db, uploader, { limit: 50, state: "bogus" as never }),
    ).rejects.toMatchObject({ status: 422 });
  });
});
