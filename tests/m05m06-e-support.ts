import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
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
  applyM06ClassificationMigration,
  applyM06SealMigration,
  applyM06TaxonomyMigration,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
} from "../packages/auth/src/server.js";
import { S3CompatibleStorage } from "../packages/storage-s3/src/server.js";

/**
 * Lane G shared harness for the M05/M06 independent security matrices.
 * One suite per process; sequential DB windows only.
 */

export const S3_ENDPOINT =
  process.env.S3MOCK_ENDPOINT ?? "http://127.0.0.1:9090";
export const TAG = randomUUID().replace(/-/g, "").slice(0, 8);

export interface SeededActor extends AuthenticatedContext {
  email: string;
}

export function future(ms = 60 * 60 * 1000): Date {
  return new Date(Date.now() + ms);
}

export function unique(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export async function setupM05M06() {
  const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
  const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
  const workerUrl = process.env.WORKER_MEDIA_DATABASE_URL;
  if (!migratorUrl || !cmsUrl || !workerUrl) {
    throw new Error(
      "Run Lane G tests through scripts/with-local-env.mjs m01-test.",
    );
  }

  const migratorPool = new Pool({ connectionString: migratorUrl, max: 8 });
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
  await applyM06TaxonomyMigration(migratorPool);
  await applyM06ClassificationMigration(migratorPool);
  await applyM06SealMigration(migratorPool);

  const cmsPair = createServerDatabasePool(cmsUrl);
  const workerPair = createServerDatabasePool(workerUrl);

  const withCoreOwner = async <T>(
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> => {
    const client = await migratorPool.connect();
    try {
      await client.query("SET ROLE core_owner");
      return await run(client);
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }
  };

  const resetTables = async (): Promise<void> => {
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
    const auditClient = await migratorPool.connect();
    try {
      await auditClient.query("SET ROLE audit_owner");
      await auditClient.query(
        "TRUNCATE TABLE audit.audit_events RESTART IDENTITY",
      );
      await auditClient.query("RESET ROLE");
    } finally {
      auditClient.release();
    }
  };

  const seedActor = async (input: {
    name: string;
    email: string;
    accountTier: "owner" | "admin" | "staff";
    role: "owner" | "admin" | "staff";
    scopeType: "org" | "desk" | "own";
    scopeKey: string;
  }): Promise<SeededActor> =>
    withCoreOwner(async (client) => {
      const user = await client.query<{ id: string }>(
        `INSERT INTO private_core.users
           (name, email, status, account_tier, switch_eligible, two_factor_enabled)
         VALUES ($1, $2, 'active', $3, $4, true)
         RETURNING id`,
        [
          input.name,
          input.email,
          input.accountTier,
          input.accountTier === "owner",
        ],
      );
      const userId = user.rows[0]!.id;
      const grant = await client.query<{ id: string }>(
        `INSERT INTO private_core.role_grants
           (user_id, role, scope_type, scope_key)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [userId, input.role, input.scopeType, input.scopeKey],
      );
      const grantId = grant.rows[0]!.id;
      await client.query(
        "UPDATE private_core.users SET home_grant_id = $2 WHERE id = $1",
        [userId, grantId],
      );
      const session = await client.query<{ id: string }>(
        `INSERT INTO private_core.sessions
           (user_id, token, expires_at, absolute_expires_at, active_grant_id,
            authz_epoch, mfa_verified_at, last_activity_at)
         VALUES ($1, $2, now() + interval '1 hour',
                 now() + interval '2 hours', $3, 1, now(), now())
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
          switchEligible: input.accountTier === "owner",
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
          expiresAt: future(),
          absoluteExpiresAt: future(2 * 60 * 60 * 1000),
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
        email: input.email,
      };
    });

  const storage = new S3CompatibleStorage({
    endpoint: S3_ENDPOINT,
    accessKeyId: "lane-g-e2e",
    secretAccessKey: "lane-g-e2e",
    buckets: {
      quarantine: `m05m06gq-${TAG}`,
      originals: `m05m06go-${TAG}`,
      variants: `m05m06gv-${TAG}`,
    },
  });
  await storage.ensureBucket("quarantine");
  await storage.ensureBucket("originals");
  await storage.ensureBucket("variants");

  return {
    migratorPool,
    cmsPool: cmsPair.pool,
    db: cmsPair.db as CmsDatabase,
    workerPool: workerPair.pool,
    workerDb: workerPair.db as CmsDatabase,
    storage,
    withCoreOwner,
    resetTables,
    seedActor,
  };
}

export async function uploadBytes(
  url: string,
  bytes: Uint8Array,
): Promise<void> {
  const response = await fetch(url, { method: "PUT", body: bytes });
  if (response.status !== 200) {
    throw new Error(`S3Mock PUT failed: ${response.status}`);
  }
}
