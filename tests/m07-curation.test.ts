import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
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
import {
  createCurationService,
  type CurationService,
} from "../packages/auth/src/curation.js";

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let service: CurationService;

let admin: AuthenticatedContext;
let staff: AuthenticatedContext;
let owner: AuthenticatedContext;

let deskKey: string;

function future(ms = 60 * 60 * 1000) {
  return new Date(Date.now() + ms);
}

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

async function resetTables(): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query(`
      DO $$
      DECLARE target text;
      BEGIN
        FOREACH target IN ARRAY ARRAY[
          'private_core.navigation_entries',
          'private_core.curation_queues',
          'private_core.media_variants',
          'private_core.media_assets',
          'private_core.taxonomy_merge_proposals',
          'private_core.redirects',
          'private_core.tag_aliases',
          'private_core.tags',
          'private_core.regions',
          'private_core.categories',
          'private_core.revision_categories',
          'private_core.revision_regions',
          'private_core.revision_tags',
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
  scopeType: "org" | "desk" | "own" | "assigned";
  scopeKey?: string;
}): Promise<{ ctx: AuthenticatedContext; userId: string; grantId: string }> {
  return withCoreOwner(async (client) => {
    const user = await client.query<{ id: string }>(
      `INSERT INTO private_core.users (name, email, status, account_tier, switch_eligible, two_factor_enabled)
       VALUES ($1, $2, 'active', $3, $4, true) RETURNING id`,
      [
        input.name,
        input.email,
        input.accountTier,
        input.accountTier === "owner",
      ],
    );
    const userId = user.rows[0]!.id;
    const scopeKey =
      input.scopeKey ?? (input.scopeType === "own" ? userId : "org");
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
          scopeKey,
          revokedAt: null,
        },
        now,
      },
    };
  });
}

async function expectAuthError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ status, code });
}

describe("M07 curation queues and navigation", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M07 curation tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 6 });
    // Supported migration command: full 002-018 chain, order-complete on any
    // shared-DB state (fresh, M04-only, populated Batch 2, or M07).
    await applyMigrationsToLatest(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await resetTables();

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    service = createCurationService({ db });

    deskKey = `desk:m07curation${randomUUID().slice(0, 8)}`;

    const a = await seedUser({
      email: "m07-admin@infobanglibali.test",
      name: "Admin M07",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
    });
    const s = await seedUser({
      email: "m07-staff@infobanglibali.test",
      name: "Staff M07",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
    });
    const o = await seedUser({
      email: "m07-owner@infobanglibali.test",
      name: "Owner M07",
      accountTier: "owner",
      role: "owner",
      scopeType: "org",
    });
    admin = a.ctx;
    staff = s.ctx;
    owner = o.ctx;
  }, 180_000);

  afterAll(async () => {
    try {
      await resetTables();
    } catch {
      // Teardown must not mask a real failure.
    } finally {
      await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
    }
  }, 180_000);

  describe("PUB-03 curation queues", () => {
    it("creates and lists desk-scoped queues with validated modes", async () => {
      const queue = await service.saveQueue(admin, {
        deskScopeKey: deskKey,
        mode: "manual",
      });
      expect(queue.id).toBeTruthy();
      expect(queue.deskScopeKey).toBe(deskKey);
      expect(queue.mode).toBe("manual");
      expect(queue.version).toBe(1);

      const listed = await service.listQueues(admin, deskKey);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.id).toBe(queue.id);

      await expectAuthError(
        service.saveQueue(admin, { deskScopeKey: deskKey, mode: "realtime" }),
        422,
        "INVALID_CURATION_MODE",
      );
    });

    it("rejects stale queue versions and duplicate desk/mode pairs", async () => {
      const queue = await service.saveQueue(admin, {
        deskScopeKey: deskKey,
        mode: "automatic",
      });
      const bumped = await service.saveQueue(admin, {
        deskScopeKey: deskKey,
        mode: "automatic",
        expectedVersion: queue.version,
      });
      expect(bumped.version).toBe(queue.version + 1);

      await expectAuthError(
        service.saveQueue(admin, {
          deskScopeKey: deskKey,
          mode: "automatic",
          expectedVersion: queue.version,
        }),
        409,
        "VERSION_CONFLICT",
      );

      const other = await service.saveQueue(admin, {
        deskScopeKey: deskKey,
        mode: "hybrid",
      });
      await expectAuthError(
        service.updateQueue(admin, {
          id: other.id,
          expectedVersion: other.version,
          mode: "automatic",
        }),
        409,
        "DUPLICATE_QUEUE_MODE",
      );
    });

    it("requires an explicit admin grant for reads and writes", async () => {
      await expectAuthError(
        service.saveQueue(staff, {
          deskScopeKey: deskKey,
          mode: "manual",
        }),
        403,
        "ADMIN_REQUIRED",
      );
      await expectAuthError(service.listQueues(owner), 403, "ADMIN_REQUIRED");
    });

    it("updates a queue by id with If-Match versioning", async () => {
      const queue = await service.saveQueue(admin, {
        deskScopeKey: `desk:m07update${randomUUID().slice(0, 8)}`,
        mode: "manual",
      });
      const updated = await service.updateQueue(admin, {
        id: queue.id,
        expectedVersion: queue.version,
      });
      expect(updated.version).toBe(queue.version + 1);
      expect(updated.mode).toBe("manual");

      await expectAuthError(
        service.updateQueue(admin, {
          id: queue.id,
          expectedVersion: queue.version,
        }),
        409,
        "VERSION_CONFLICT",
      );
    });
  });

  describe("PUB-03 navigation entries", () => {
    it("creates internal entries and lists them by kind and parent", async () => {
      const section = await service.createEntry(admin, {
        kind: "section",
        label: "Berita",
        targetPath: "/berita",
        position: 0,
      });
      const link = await service.createEntry(admin, {
        parentId: section.id,
        kind: "link",
        label: "Politik",
        targetPath: "/berita/politik",
        position: 1,
      });
      expect(section.parentId).toBeNull();
      expect(link.parentId).toBe(section.id);

      const sections = await service.listEntries(admin, { kind: "section" });
      expect(sections.some((entry) => entry.id === section.id)).toBe(true);

      const children = await service.listEntries(admin, {
        parentId: section.id,
      });
      expect(children).toHaveLength(1);
      expect(children[0]!.id).toBe(link.id);

      const roots = await service.listEntries(admin, { parentId: null });
      expect(roots.some((entry) => entry.id === section.id)).toBe(true);
      expect(roots.some((entry) => entry.id === link.id)).toBe(false);
    });

    it("updates label, target and position with version bumps", async () => {
      const entry = await service.createEntry(admin, {
        kind: "link",
        label: "Cuaca",
        targetPath: "/cuaca",
        position: 2,
      });
      const updated = await service.updateEntry(admin, entry.id, {
        expectedVersion: entry.version,
        label: "Prakiraan Cuaca",
        targetPath: "/cuaca/prakiraan",
        position: 3,
      });
      expect(updated.label).toBe("Prakiraan Cuaca");
      expect(updated.targetPath).toBe("/cuaca/prakiraan");
      expect(updated.position).toBe(3);
      expect(updated.version).toBe(entry.version + 1);

      await expectAuthError(
        service.updateEntry(admin, entry.id, {
          expectedVersion: entry.version,
          label: "Basi",
        }),
        409,
        "VERSION_CONFLICT",
      );
    });

    it("moves entries and rejects self-parenting", async () => {
      const root = await service.createEntry(admin, {
        kind: "section",
        label: "Olahraga",
        targetPath: "/olahraga",
        position: 0,
      });
      const child = await service.createEntry(admin, {
        kind: "link",
        label: "Sepak Bola",
        targetPath: "/olahraga/sepak-bola",
        position: 1,
      });
      const moved = await service.moveEntry(admin, child.id, {
        expectedVersion: child.version,
        newParentId: root.id,
      });
      expect(moved.parentId).toBe(root.id);
      expect(moved.version).toBe(child.version + 1);

      await expectAuthError(
        service.moveEntry(admin, root.id, {
          expectedVersion: root.version,
          newParentId: root.id,
        }),
        422,
        "INVALID_NAVIGATION_PARENT",
      );

      await expectAuthError(
        service.moveEntry(admin, root.id, {
          expectedVersion: root.version,
          newParentId: randomUUID(),
        }),
        422,
        "INVALID_NAVIGATION_PARENT",
      );
    });

    it("rejects external, protocol and protocol-relative targets", async () => {
      const rejected = [
        "http://evil.example/path",
        "https://evil.example/path",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "mailto:editor@example.test",
        "//host.example/path",
        "berita",
        "Berita",
      ];
      for (const targetPath of rejected) {
        await expectAuthError(
          service.createEntry(admin, {
            kind: "link",
            label: "Tautan",
            targetPath,
          }),
          422,
          "INVALID_NAVIGATION_TARGET",
        );
      }
    });

    it("rejects invalid labels, kinds and parentless redirects", async () => {
      await expectAuthError(
        service.createEntry(admin, {
          kind: "link",
          label: "<b>Berita</b>",
          targetPath: "/berita",
        }),
        422,
        "INVALID_NAVIGATION_LABEL",
      );
      await expectAuthError(
        service.createEntry(admin, {
          kind: "banner",
          label: "Berita",
          targetPath: "/berita",
        }),
        422,
        "INVALID_NAVIGATION_KIND",
      );
      await expectAuthError(
        service.createEntry(admin, {
          kind: "redirect",
          label: "Lama",
          targetPath: "/berita-lama",
        }),
        422,
        "INVALID_NAVIGATION_PARENT",
      );
    });

    it("keeps DELETE revoked from the CMS runtime on 016 tables", async () => {
      const result = await withCoreOwner(async (client) => {
        // Probes run as core_owner: db_migrator itself has no USAGE on
        // private_core, which would mask the has_table_privilege checks.
        return client.query<{
          queue_delete: boolean;
          navigation_delete: boolean;
          navigation_update: boolean;
        }>(
          `SELECT
             has_table_privilege('cms_runtime', 'private_core.curation_queues', 'DELETE') AS queue_delete,
             has_table_privilege('cms_runtime', 'private_core.navigation_entries', 'DELETE') AS navigation_delete,
             has_table_privilege('cms_runtime', 'private_core.navigation_entries', 'UPDATE') AS navigation_update`,
        );
      });
      expect(result.rows[0]!.queue_delete).toBe(false);
      expect(result.rows[0]!.navigation_delete).toBe(false);
      expect(result.rows[0]!.navigation_update).toBe(true);
    });
  });
});
