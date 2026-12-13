import { createHash, randomBytes, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyMigrationsToLatest,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import { verifyArticleRevisionIntegrity } from "../packages/auth/src/service.js";
import {
  createPreviewGrantService,
  PREVIEW_GRANT_TTL_MINUTES,
  type PreviewGrantService,
} from "../packages/auth/src/preview-grants.js";
import type { AuthenticatedContext } from "../packages/auth/src/service.js";

/**
 * M07 PUB-04 (Lane D) — protected preview grants against real PostgreSQL.
 * 018 preview_grants: single-exchange hash-only tokens, ≤15 min TTL,
 * revocation on withdraw/supersede, non-disclosing redemption failures.
 */

const TAG = randomUUID().replace(/-/g, "").slice(0, 8);

const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

let migratorPool: Pool;
let cmsPool: Pool;
let maintenanceClient: Client | undefined;
let db: CmsDatabase;
let maintenanceDb: CmsDatabase;
let service: PreviewGrantService;
let purgeService: PreviewGrantService;

let admin: AuthenticatedContext;
let staff: AuthenticatedContext;
let staffUserId: string;

function withCoreOwner<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  return (async () => {
    const client = await migratorPool.connect();
    try {
      await client.query("SET ROLE core_owner");
      return await run(client);
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }
  })();
}

async function resetTables(): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query(`
      DO $$
      DECLARE target text;
      BEGIN
        FOREACH target IN ARRAY ARRAY[
          'private_core.preview_grants',
          'private_core.publication_breaking',
          'private_core.revision_authors',
          'private_core.revision_contributors',
          'private_core.revision_workflow',
          'private_core.article_revisions',
          'private_core.articles',
          'private_core.editorial_profiles',
          'private_core.sessions',
          'private_core.auth_two_factors',
          'private_core.auth_accounts',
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
}

async function seedUser(input: {
  email: string;
  name: string;
  accountTier: "admin" | "staff";
  role: "admin" | "staff";
  scopeType: "org" | "own";
}): Promise<{ ctx: AuthenticatedContext; userId: string; grantId: string }> {
  return withCoreOwner(async (client) => {
    const user = await client.query<{ id: string }>(
      `INSERT INTO private_core.users (name, email, status, account_tier, switch_eligible, two_factor_enabled)
       VALUES ($1, $2, 'active', $3, false, true) RETURNING id`,
      [input.name, input.email, input.accountTier],
    );
    const userId = user.rows[0]!.id;
    const scopeKey = input.scopeType === "own" ? userId : "org";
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
    const session = await client.query<{ id: string }>(
      `INSERT INTO private_core.sessions (
         user_id, token, expires_at, absolute_expires_at, active_grant_id,
         authz_epoch, mfa_verified_at, last_activity_at
       ) VALUES ($1, $2, now() + interval '1 hour', now() + interval '2 hours', $3, 1, now(), now())
       RETURNING id`,
      [userId, randomUUID(), grantId],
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
          expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
          absoluteExpiresAt: new Date(now.getTime() + 2 * 60 * 60 * 1000),
          lastActivityAt: now,
          mfaVerifiedAt: now,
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
         (article_id, revision_no, schema_version, content, title, content_hash, creator_user_id,
          integrity_version)
       VALUES ($1, 1, 'cms-blocks/1', '{"version":1,"blocks":[]}'::jsonb, $2, $3, $4, 'v2')
       RETURNING id`,
      [articleId, `Artikel ${input.slug}`, "a".repeat(64), input.ownerUserId],
    );
    const revisionId = revision.rows[0]!.id;
    await client.query(
      `INSERT INTO private_core.revision_workflow (revision_id, review_state)
       VALUES ($1, 'draft')`,
      [revisionId],
    );
    return { articleId, revisionId };
  });
}

async function expireGrant(
  tokenHash: string,
  expiredAgoMs: number,
): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query(
      `UPDATE private_core.preview_grants
          SET expires_at = now() - ($2::bigint * interval '1 millisecond'),
              created_at = now() - ($2::bigint * interval '1 millisecond')
                                 - interval '1 minute'
        WHERE token_hash = $1`,
      [tokenHash, expiredAgoMs],
    );
  });
}

async function grantRow(token: string) {
  const result = await cmsPool.query<{
    token_hash: string;
    revision_id: string;
    revoked_at: Date | null;
    expires_at: Date;
    created_by_user_id: string;
  }>(
    `SELECT token_hash, revision_id, revoked_at, expires_at, created_by_user_id
       FROM private_core.preview_grants
      WHERE token_hash = $1`,
    [sha256(token)],
  );
  return result.rows[0];
}

describe("M07 preview grants", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M07 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 6 });
    await applyMigrationsToLatest(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await resetTables();

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    // purgeExpired needs a maintenance identity (cms_runtime has no DELETE
    // on preview_grants by design). A dedicated connection running as the
    // creating owner stands in for it; test-only, no grants are changed.
    maintenanceClient = new Client({ connectionString: migratorUrl });
    await maintenanceClient.connect();
    await maintenanceClient.query("SET ROLE core_owner");
    maintenanceDb = drizzle(maintenanceClient) as unknown as CmsDatabase;
    service = createPreviewGrantService({ db });
    purgeService = createPreviewGrantService({ db: maintenanceDb });

    const a = await seedUser({
      email: `m07-preview-admin-${TAG}@infobanglibali.test`,
      name: "Preview Admin",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
    });
    const s = await seedUser({
      email: `m07-preview-staff-${TAG}@infobanglibali.test`,
      name: "Preview Staff",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
    });
    admin = a.ctx;
    staff = s.ctx;
    staffUserId = s.userId;
  }, 180_000);

  afterAll(async () => {
    try {
      await resetTables();
    } catch {
      // Teardown must not mask a real failure.
    } finally {
      await Promise.allSettled([
        migratorPool?.end(),
        cmsPool?.end(),
        maintenanceClient?.end(),
      ]);
    }
  }, 180_000);

  it("issues a revision-bound grant and redeems it exactly once", async () => {
    const { revisionId } = await createArticleRevision({
      slug: `preview-round-trip-${TAG}`,
      ownerUserId: staffUserId,
    });
    const issued = await service.issueGrant(admin, revisionId);
    expect(issued.token).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(issued.expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + PREVIEW_GRANT_TTL_MINUTES * 60 * 1000 + 5_000,
    );

    await expect(service.redeemGrant(issued.token)).resolves.toEqual({
      revisionId,
    });
    // Single-use: the same token cannot be exchanged twice.
    await expect(service.redeemGrant(issued.token)).rejects.toMatchObject({
      status: 410,
      code: "PREVIEW_REVOKED",
    });
  });

  it("rejects TTLs above 15 minutes", async () => {
    const { revisionId } = await createArticleRevision({
      slug: `preview-ttl-${TAG}`,
      ownerUserId: staffUserId,
    });
    await expect(
      service.issueGrant(admin, revisionId, PREVIEW_GRANT_TTL_MINUTES + 1),
    ).rejects.toMatchObject({ status: 422, code: "INVALID_PREVIEW_TTL" });
    await expect(
      service.issueGrant(admin, revisionId, 0),
    ).rejects.toMatchObject({ status: 422, code: "INVALID_PREVIEW_TTL" });
  });

  it("stores only the sha256 token hash, never the clear token", async () => {
    const { revisionId } = await createArticleRevision({
      slug: `preview-hash-${TAG}`,
      ownerUserId: staffUserId,
    });
    const issued = await service.issueGrant(staff, revisionId);
    const row = await grantRow(issued.token);
    expect(row).toBeTruthy();
    expect(row!.token_hash).toBe(sha256(issued.token));
    expect(row!.token_hash).not.toBe(issued.token);
    expect(row!.revision_id).toBe(revisionId);
    expect(row!.created_by_user_id).toBe(staffUserId);
    expect(row!.revoked_at).toBeNull();
  });

  it("rejects unknown, expired and revoked tokens with one non-disclosing error", async () => {
    const { revisionId } = await createArticleRevision({
      slug: `preview-reject-${TAG}`,
      ownerUserId: staffUserId,
    });
    const unknown = randomBytes(32).toString("hex");
    const expired = await service.issueGrant(admin, revisionId);
    await expireGrant(sha256(expired.token), 60_000);
    const revoked = await service.issueGrant(admin, revisionId);
    await service.revokeGrantsForRevision(revisionId);

    const outcomes = await Promise.allSettled([
      service.redeemGrant(unknown),
      service.redeemGrant(expired.token),
      service.redeemGrant(revoked.token),
    ]);
    const errors = outcomes.map((outcome) => {
      expect(outcome.status).toBe("rejected");
      return (outcome as PromiseRejectedResult).reason as {
        status: number;
        code: string;
        message: string;
      };
    });
    for (const error of errors) {
      expect(error.status).toBe(410);
      expect(error.code).toBe("PREVIEW_REVOKED");
    }
    // Same code, status and message: no existence/expiry disclosure.
    expect(new Set(errors.map((error) => error.message)).size).toBe(1);
  });

  it("revokeGrantsForRevision blocks redemption of every live grant", async () => {
    const { revisionId } = await createArticleRevision({
      slug: `preview-revoke-${TAG}`,
      ownerUserId: staffUserId,
    });
    const first = await service.issueGrant(admin, revisionId);
    const second = await service.issueGrant(admin, revisionId);
    // Consume one grant so only the other remains live.
    await service.redeemGrant(first.token);

    const revoked = await service.revokeGrantsForRevision(revisionId);
    expect(revoked.revokedCount).toBe(1);
    await expect(service.redeemGrant(second.token)).rejects.toMatchObject({
      status: 410,
      code: "PREVIEW_REVOKED",
    });
    const rows = await cmsPool.query<{ revoked: number }>(
      `SELECT count(*)::int AS revoked
         FROM private_core.preview_grants
        WHERE revision_id = $1 AND revoked_at IS NOT NULL`,
      [revisionId],
    );
    expect(rows.rows[0]!.revoked).toBe(2);
  });

  it("purgeExpired deletes only grants expired beyond the 24h grace window", async () => {
    const { revisionId } = await createArticleRevision({
      slug: `preview-purge-${TAG}`,
      ownerUserId: staffUserId,
    });
    const stale = await service.issueGrant(admin, revisionId);
    const recentExpired = await service.issueGrant(admin, revisionId);
    const live = await service.issueGrant(admin, revisionId);
    await expireGrant(sha256(stale.token), 25 * 60 * 60 * 1000);
    await expireGrant(sha256(recentExpired.token), 60_000);

    const purged = await purgeService.purgeExpired();
    expect(purged).toBe(1);

    await expect(grantRow(stale.token)).resolves.toBeUndefined();
    await expect(grantRow(recentExpired.token)).resolves.toBeTruthy();
    await expect(grantRow(live.token)).resolves.toBeTruthy();
  });
});
