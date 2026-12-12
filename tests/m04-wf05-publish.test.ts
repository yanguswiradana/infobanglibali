import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  applyM03ArticleMigration,
  applyM03IntegrityMigration,
  applyM04ApprovalMigration,
  applyM04AssignmentsReviewsMigration,
  applyM04PublicationMigration,
  applyM04SealMigration,
  applyM05MediaMigration,
  applyM06ClassificationMigration,
  applyM06SealMigration,
  applyM06TaxonomyMigration,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  createWorkflowPublicationService,
  runDueSchedules,
  verifyArticleRevisionIntegrity,
  type PublicationGate,
  type PublishIdentity,
  type WorkflowPublicationDeps,
} from "../packages/auth/src/server.js";
import {
  applySchedulesFreezeSql,
  idemKey,
  insertApproval,
  insertArticle,
  insertGrant,
  insertSealedRevision,
  insertSession,
  insertUser,
  resetWorkflowTables,
  setOrgFrozen,
  setReviewState,
  setScopeFrozen,
  setWorkingRevision,
  withCoreOwner,
} from "./m04-wf-support.js";

const okGate: PublicationGate = {
  async check() {
    return { ok: true };
  },
};

let migratorPool: Pool;
let cmsPool: Pool;
let workerPool: Pool;
let portalPool: Pool;
let db: CmsDatabase;
let workerDb: CmsDatabase;

let ownerUserId: string;
let admin1UserId: string;
let admin1GrantId: string;
let admin2UserId: string;
let admin2GrantId: string;
let admin1SessionId: string;
let admin2SessionId: string;
let editorUserId: string;

type SeededArticle = {
  articleId: string;
  revisionId: string;
  revisionNo: number;
  digest: string;
  version: number;
};

function identity(
  userId: string,
  grantId: string,
  requestId = `wf05-${randomUUID().slice(0, 8)}`,
): PublishIdentity {
  return {
    userId,
    grantId,
    role: "admin",
    requestId,
    now: new Date(),
    sessionId: userId === admin2UserId ? admin2SessionId : admin1SessionId,
  };
}

function service(
  overrides: Partial<WorkflowPublicationDeps> = {},
  database: CmsDatabase = db,
) {
  return createWorkflowPublicationService({
    db: database,
    async saveRevision() {
      throw new Error("saveRevision is not used by WF-05");
    },
    mediaGate: okGate,
    taxonomyGate: okGate,
    ...overrides,
  });
}

async function seedArticle(input: {
  slug: string;
  riskFlags?: string[];
  embargoAt?: Date;
  withApproval?: boolean;
  approver?: "admin1" | "admin2";
}): Promise<SeededArticle> {
  const articleId = await insertArticle(migratorPool, {
    slug: input.slug,
    ownerUserId: editorUserId,
  });
  const revision = await insertSealedRevision(migratorPool, {
    articleId,
    revisionNo: 1,
    text: `${input.slug} body`,
    creatorUserId: editorUserId,
    ...(input.riskFlags ? { riskFlags: input.riskFlags } : {}),
    ...(input.embargoAt ? { embargoAt: input.embargoAt } : {}),
  });
  await setWorkingRevision(migratorPool, articleId, revision.id);
  if (input.withApproval !== false) {
    const approver =
      input.approver === "admin2"
        ? { userId: admin2UserId, grantId: admin2GrantId }
        : { userId: admin1UserId, grantId: admin1GrantId };
    await insertApproval(migratorPool, {
      articleId,
      revisionId: revision.id,
      sealedDigest: revision.digest,
      approverUserId: approver.userId,
      grantId: approver.grantId,
      stage: "standard",
    });
  }
  return {
    articleId,
    revisionId: revision.id,
    revisionNo: 1,
    digest: revision.digest,
    version: 1,
  };
}

async function readArticle(articleId: string) {
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{
      publication_state: string;
      published_revision_id: string | null;
      working_revision_id: string | null;
      version: string;
    }>(
      `SELECT publication_state, published_revision_id, working_revision_id,
              version::text AS version
         FROM private_core.articles WHERE id = $1`,
      [articleId],
    );
    return result.rows[0]!;
  });
}

async function count(table: string, where = "TRUE", params: unknown[] = []) {
  // cms_runtime holds SELECT on audit.audit_events; core_owner does not hold
  // USAGE on the audit schema.
  if (table.startsWith("audit.")) {
    const result = await cmsPool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${table} WHERE ${where}`,
      params,
    );
    return Number(result.rows[0]!.count);
  }
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${table} WHERE ${where}`,
      params,
    );
    return Number(result.rows[0]!.count);
  });
}

async function expectPgCode(
  run: () => Promise<unknown>,
  code = "42501",
): Promise<void> {
  try {
    await run();
    throw new Error(`Expected PostgreSQL error ${code}`);
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
  }
}

describe("M04 WF-05 transactional publication", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    const workerUrl = process.env.WORKER_PUBLISHER_DATABASE_URL;
    const portalUrl = process.env.PORTAL_READER_DATABASE_URL;
    if (!migratorUrl || !cmsUrl || !workerUrl || !portalUrl) {
      throw new Error(
        "Run M04 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });
    workerPool = new Pool({ connectionString: workerUrl, max: 2 });
    portalPool = new Pool({ connectionString: portalUrl, max: 2 });

    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await applyM04AssignmentsReviewsMigration(migratorPool);
    await applyM04ApprovalMigration(migratorPool);
    await applySchedulesFreezeSql(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    // Batch 2 gates read the v3 manifest columns; 011-013 tables must
    // exist before 014 (seal triggers reference them).
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);

    await resetWorkflowTables(migratorPool);

    const cms = createServerDatabasePool(cmsUrl);
    cmsPool = cms.pool;
    db = cms.db;
    const worker = createServerDatabasePool(workerUrl);
    workerPool = worker.pool;
    workerDb = worker.db;

    ownerUserId = await insertUser(migratorPool, {
      name: "WF Owner",
      email: "wf.owner@infobanglibali.test",
      tier: "owner",
    });
    await insertGrant(migratorPool, {
      userId: ownerUserId,
      role: "owner",
      scopeType: "org",
      scopeKey: "org",
    });
    admin1UserId = await insertUser(migratorPool, {
      name: "WF Admin One",
      email: "wf.admin1@infobanglibali.test",
      tier: "admin",
    });
    admin1GrantId = await insertGrant(migratorPool, {
      userId: admin1UserId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    admin2UserId = await insertUser(migratorPool, {
      name: "WF Admin Two",
      email: "wf.admin2@infobanglibali.test",
      tier: "admin",
    });
    admin2GrantId = await insertGrant(migratorPool, {
      userId: admin2UserId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    admin1SessionId = await insertSession(migratorPool, {
      userId: admin1UserId,
      grantId: admin1GrantId,
    });
    admin2SessionId = await insertSession(migratorPool, {
      userId: admin2UserId,
      grantId: admin2GrantId,
    });
    editorUserId = await insertUser(migratorPool, {
      name: "WF Editor",
      email: "wf.editor@infobanglibali.test",
      tier: "staff",
    });
    await insertGrant(migratorPool, {
      userId: editorUserId,
      role: "staff",
      scopeType: "own",
      scopeKey: editorUserId,
    });
  }, 180_000);

  afterAll(async () => {
    try {
      await resetWorkflowTables(migratorPool).catch(() => undefined);
    } finally {
      await Promise.allSettled([
        migratorPool?.end(),
        cmsPool?.end(),
        workerPool?.end(),
        portalPool?.end(),
      ]);
    }
  }, 120_000);

  it("publishes atomically and replays idempotently without duplicate event or outbox", async () => {
    const seeded = await seedArticle({ slug: "wf05-publish-main" });
    const svc = service();
    const id = identity(admin1UserId, admin1GrantId);
    const key = "wf05-main-key-0001";

    const first = await svc.publishArticle(id, seeded.articleId, {
      expectedVersion: 1,
      revisionId: seeded.revisionId,
      idempotencyKey: key,
    });
    expect(first.replay).toBe(false);
    expect(first.toState).toBe("published");

    const article = await readArticle(seeded.articleId);
    expect(article.publication_state).toBe("published");
    expect(article.published_revision_id).toBe(seeded.revisionId);
    expect(Number(article.version)).toBe(2);

    const projection = await withCoreOwner(migratorPool, async (client) => {
      const result = await client.query<{
        revision_id: string;
        sealed_digest: string;
        payload: { synthetic?: boolean };
      }>(
        `SELECT revision_id, sealed_digest, payload
           FROM private_core.synthetic_projection WHERE article_id = $1`,
        [seeded.articleId],
      );
      return result.rows[0]!;
    });
    expect(projection.revision_id).toBe(seeded.revisionId);
    expect(projection.sealed_digest).toBe(seeded.digest);
    expect(projection.payload.synthetic).toBe(true);

    expect(
      await count("private_core.publication_events", "article_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(1);
    expect(
      await count("private_core.outbox", "aggregate_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(1);

    const audit = await cmsPool
      .query<{
        action: string;
        actor_user_id: string;
        actor_active_grant_id: string;
      }>(
        `SELECT action, actor_user_id, actor_active_grant_id
         FROM audit.audit_events
        WHERE target_id = $1 AND action = 'article.publish'`,
        [seeded.articleId],
      )
      .then((result) => result.rows[0]!);
    expect(audit.actor_user_id).toBe(admin1UserId);
    expect(audit.actor_active_grant_id).toBe(admin1GrantId);

    // Retry uses the ORIGINAL If-Match: replay must win over the version bump.
    const replay = await svc.publishArticle(id, seeded.articleId, {
      expectedVersion: 1,
      revisionId: seeded.revisionId,
      idempotencyKey: key,
    });
    expect(replay.replay).toBe(true);
    expect(replay.eventId).toBe(first.eventId);
    expect(
      await count("private_core.publication_events", "article_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(1);
    expect(
      await count("private_core.outbox", "aggregate_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(1);
    expect(Number((await readArticle(seeded.articleId)).version)).toBe(2);

    await expect(
      svc.publishArticle(id, seeded.articleId, {
        expectedVersion: 1,
        revisionId: randomUUID(),
        idempotencyKey: key,
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    // Stale editor: the publish bumped the optimistic version.
    await expect(
      svc.publishArticle(id, seeded.articleId, {
        expectedVersion: 1,
        revisionId: seeded.revisionId,
        idempotencyKey: idemKey("wf05", "stale", 1),
      }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  }, 120_000);

  it("rolls back projection, pointer, event, outbox, audit and schedule on a late failure", async () => {
    const seeded = await seedArticle({ slug: "wf05-rollback" });
    await withCoreOwner(migratorPool, async (client) => {
      await client.query(
        `INSERT INTO private_core.publication_schedules
           (article_id, revision_id, sealed_digest, requester_user_id, grant_id,
            policy_version, run_at, idempotency_key, state)
         VALUES ($1, $2, $3, $4, $5, 'm04-approval/1', now() + interval '1 hour',
                 '${idemKey("wf05", "schedrb", 1)}', 'active')`,
        [
          seeded.articleId,
          seeded.revisionId,
          seeded.digest,
          admin1UserId,
          admin1GrantId,
        ],
      );
      await client.query(`
        CREATE OR REPLACE FUNCTION private_core.wf05_fail_event()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.idempotency_key = '${idemKey("wf05", "rb", 1)}' THEN
            RAISE EXCEPTION 'forced wf05 failure';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER wf05_fail_event_trg
          BEFORE INSERT ON private_core.publication_events
          FOR EACH ROW EXECUTE FUNCTION private_core.wf05_fail_event();
      `);
    });

    try {
      await expect(
        service().publishArticle(
          identity(admin1UserId, admin1GrantId),
          seeded.articleId,
          {
            expectedVersion: 1,
            revisionId: seeded.revisionId,
            idempotencyKey: idemKey("wf05", "rb", 1),
          },
        ),
      ).rejects.toBeTruthy();
    } finally {
      await withCoreOwner(migratorPool, async (client) => {
        await client.query(
          "DROP TRIGGER IF EXISTS wf05_fail_event_trg ON private_core.publication_events",
        );
        await client.query(
          "DROP FUNCTION IF EXISTS private_core.wf05_fail_event()",
        );
      });
    }

    const article = await readArticle(seeded.articleId);
    expect(article.publication_state).toBe("draft");
    expect(article.published_revision_id).toBeNull();
    expect(Number(article.version)).toBe(1);
    expect(
      await count("private_core.synthetic_projection", "article_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(0);
    expect(
      await count("private_core.publication_events", "article_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(0);
    expect(
      await count("private_core.outbox", "aggregate_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(0);
    expect(
      await count(
        "audit.audit_events",
        "target_id = $1 AND action = 'article.publish'",
        [seeded.articleId],
      ),
    ).toBe(0);
    expect(
      await count(
        "private_core.publication_schedules",
        "article_id = $1 AND state = 'active'",
        [seeded.articleId],
      ),
    ).toBe(1);
  }, 120_000);

  it("honors explicit gates with no production bypass; defaults defer v2 revisions", async () => {
    const seeded = await seedArticle({ slug: "wf05-blockers" });
    const id = identity(admin1UserId, admin1GrantId);
    const blockingGate: PublicationGate = {
      async check() {
        return { ok: false, blockers: ["TEST_BLOCKED"] };
      },
    };

    await expect(
      service({ mediaGate: blockingGate }).publishArticle(
        id,
        seeded.articleId,
        {
          expectedVersion: 1,
          revisionId: seeded.revisionId,
          idempotencyKey: idemKey("wf05", "media", 1),
        },
      ),
    ).rejects.toMatchObject({ code: "MEDIA_BLOCKED" });

    await expect(
      service({ taxonomyGate: blockingGate }).publishArticle(
        id,
        seeded.articleId,
        {
          expectedVersion: 1,
          revisionId: seeded.revisionId,
          idempotencyKey: idemKey("wf05", "tax", 1),
        },
      ),
    ).rejects.toMatchObject({ code: "TAXONOMY_BLOCKED" });

    // Default gates defer legacy v2 revisions to the M04 path instead of
    // blocking: a plain v2 revision with complete approvals publishes.
    // (Built without test adapters so the production defaults run.)
    const realDefaults = createWorkflowPublicationService({
      db,
      async saveRevision() {
        throw new Error("saveRevision is not used by WF-05");
      },
    });
    const published = await realDefaults.publishArticle(id, seeded.articleId, {
      expectedVersion: 1,
      revisionId: seeded.revisionId,
      idempotencyKey: idemKey("wf05", "defer", 1),
    });
    expect(published.toState).toBe("published");
  }, 120_000);

  it("denies incomplete approvals, active embargo and freeze", async () => {
    const incomplete = await seedArticle({
      slug: "wf05-no-approval",
      withApproval: false,
    });
    await expect(
      service().publishArticle(
        identity(admin1UserId, admin1GrantId),
        incomplete.articleId,
        {
          expectedVersion: 1,
          revisionId: incomplete.revisionId,
          idempotencyKey: idemKey("wf05", "noappr", 1),
        },
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_INCOMPLETE" });

    const embargo = await seedArticle({
      slug: "wf05-embargo",
      embargoAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    await expect(
      service().publishArticle(
        identity(admin1UserId, admin1GrantId),
        embargo.articleId,
        {
          expectedVersion: 1,
          revisionId: embargo.revisionId,
          idempotencyKey: idemKey("wf05", "emb", 1),
        },
      ),
    ).rejects.toMatchObject({ code: "EMBARGO_ACTIVE" });

    const frozen = await seedArticle({ slug: "wf05-frozen" });
    await setOrgFrozen(migratorPool, true, ownerUserId);
    try {
      await expect(
        service().publishArticle(
          identity(admin1UserId, admin1GrantId),
          frozen.articleId,
          {
            expectedVersion: 1,
            revisionId: frozen.revisionId,
            idempotencyKey: idemKey("wf05", "frz", 1),
          },
        ),
      ).rejects.toMatchObject({ code: "FREEZE_ACTIVE" });
    } finally {
      await setOrgFrozen(migratorPool, false, null);
    }

    // Desk-scoped freeze alone blocks manual publish; the org scope is open.
    const deskFrozen = await seedArticle({ slug: "wf05-desk-frozen" });
    await setScopeFrozen(migratorPool, "desk:bangli", true, ownerUserId);
    try {
      await expect(
        service().publishArticle(
          identity(admin1UserId, admin1GrantId),
          deskFrozen.articleId,
          {
            expectedVersion: 1,
            revisionId: deskFrozen.revisionId,
            idempotencyKey: idemKey("wf05", "deskfrz", 1),
          },
        ),
      ).rejects.toMatchObject({ code: "FREEZE_ACTIVE" });
    } finally {
      await setScopeFrozen(migratorPool, "desk:bangli", false, null);
    }
  }, 120_000);

  it("fails closed and emits a redacted incident when the synthetic projection is tampered (SEC-16)", async () => {
    const seeded = await seedArticle({ slug: "wf05-integrity" });
    const id = identity(admin1UserId, admin1GrantId);
    await service().publishArticle(id, seeded.articleId, {
      expectedVersion: 1,
      revisionId: seeded.revisionId,
      idempotencyKey: idemKey("wf05", "intpub", 1),
    });

    const revision2 = await insertSealedRevision(migratorPool, {
      articleId: seeded.articleId,
      revisionNo: 2,
      baseRevisionId: seeded.revisionId,
      text: "wf05 integrity second body",
      creatorUserId: editorUserId,
    });
    await setWorkingRevision(migratorPool, seeded.articleId, revision2.id);
    await setReviewState(migratorPool, revision2.id, "in_review");
    await insertApproval(migratorPool, {
      articleId: seeded.articleId,
      revisionId: revision2.id,
      sealedDigest: revision2.digest,
      approverUserId: admin2UserId,
      grantId: admin2GrantId,
      stage: "standard",
    });

    await withCoreOwner(migratorPool, async (client) => {
      await client.query(
        `UPDATE private_core.synthetic_projection
            SET sealed_digest = repeat('a', 64)
          WHERE article_id = $1`,
        [seeded.articleId],
      );
    });

    await expect(
      service().publishArticle(id, seeded.articleId, {
        expectedVersion: 2,
        revisionId: revision2.id,
        idempotencyKey: idemKey("wf05", "intpub", 2),
      }),
    ).rejects.toMatchObject({ code: "PROJECTION_INTEGRITY" });

    const article = await readArticle(seeded.articleId);
    expect(article.publication_state).toBe("published");
    expect(article.published_revision_id).toBe(seeded.revisionId);
    expect(Number(article.version)).toBe(2);

    expect(
      await count(
        "audit.audit_events",
        "target_id = $1 AND action = 'projection.integrity'",
        [seeded.articleId],
      ),
    ).toBe(1);
    expect(
      await count(
        "private_core.outbox",
        "aggregate_id = $1 AND event_type = 'integrity.projection'",
        [seeded.articleId],
      ),
    ).toBe(1);
  }, 120_000);

  it("rejects a manual publish when the cookie session was revoked after route entry", async () => {
    const seeded = await seedArticle({ slug: "wf05-session-revoked" });
    const revokedSessionId = await insertSession(migratorPool, {
      userId: admin1UserId,
      grantId: admin1GrantId,
      revokedAt: new Date(),
    });

    await expect(
      service().publishArticle(
        {
          userId: admin1UserId,
          grantId: admin1GrantId,
          role: "admin",
          requestId: "wf05-session-revoked",
          now: new Date(),
          sessionId: revokedSessionId,
        },
        seeded.articleId,
        {
          expectedVersion: 1,
          revisionId: seeded.revisionId,
          idempotencyKey: idemKey("wf05", "sessrev", 1),
        },
      ),
    ).rejects.toMatchObject({ code: "SESSION_REVOKED" });

    expect(
      await count("private_core.publication_events", "article_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(0);
  }, 120_000);

  it("executes a due schedule through runDueSchedules as worker_publisher", async () => {
    const seeded = await seedArticle({ slug: "wf05-worker-journey" });
    const scheduleId = await withCoreOwner(migratorPool, async (client) => {
      const result = await client.query<{ id: string }>(
        `INSERT INTO private_core.publication_schedules
           (article_id, revision_id, sealed_digest, requester_user_id, grant_id,
            policy_version, run_at, idempotency_key, state)
         VALUES ($1, $2, $3, $4, $5, 'm04-approval/1',
                 now() - interval '1 minute', '${idemKey("wf05", "wsched", 1)}', 'active')
         RETURNING id`,
        [
          seeded.articleId,
          seeded.revisionId,
          seeded.digest,
          admin1UserId,
          admin1GrantId,
        ],
      );
      return result.rows[0]!.id;
    });

    const summary = await runDueSchedules(
      workerDb,
      new Date(),
      "worker_publisher:wf05-test",
      {
        mediaTaxonomy: async () => ({ ok: true }),
      },
    );
    expect(summary.executed).toContain(scheduleId);

    const article = await readArticle(seeded.articleId);
    expect(article.publication_state).toBe("published");
    expect(article.published_revision_id).toBe(seeded.revisionId);
    expect(
      await count("private_core.synthetic_projection", "article_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(1);
    expect(
      await count(
        "private_core.publication_events",
        "article_id = $1 AND to_state = 'published'",
        [seeded.articleId],
      ),
    ).toBe(1);
    expect(
      await count(
        "private_core.outbox",
        "aggregate_id = $1 AND event_type = 'article.published'",
        [seeded.articleId],
      ),
    ).toBe(1);
  }, 120_000);

  it("enforces the per-identity privilege matrix", async () => {
    const seeded = await seedArticle({ slug: "wf05-worker" });
    const id = identity(admin1UserId, admin1GrantId, "wf05-worker-request");
    const result = await service().publishArticle(id, seeded.articleId, {
      expectedVersion: 1,
      revisionId: seeded.revisionId,
      idempotencyKey: idemKey("wf05", "wpub", 1),
    });
    expect(result.toState).toBe("published");
    expect(
      await count("private_core.outbox", "aggregate_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(1);

    // worker_publisher may claim outbox rows but never mutate append-only
    // history or private tables, and may only touch the four article columns.
    await workerPool.query(
      `UPDATE private_core.outbox SET claimed_by = 'wf-worker', claimed_until = now(), attempts = attempts + 1
        WHERE aggregate_id = $1`,
      [seeded.articleId],
    );
    await expectPgCode(() =>
      workerPool.query(
        "UPDATE private_core.publication_events SET sealed_digest = repeat('b',64) WHERE article_id = $1",
        [seeded.articleId],
      ),
    );
    await expectPgCode(() =>
      workerPool.query(
        "DELETE FROM private_core.publication_events WHERE article_id = $1",
        [seeded.articleId],
      ),
    );
    await expectPgCode(() =>
      workerPool.query(
        "INSERT INTO private_core.users (name, email, account_tier) VALUES ('x','x@y.z','staff')",
      ),
    );
    await expectPgCode(() =>
      workerPool.query(
        "UPDATE private_core.articles SET slug = 'wf05-worker-hacked' WHERE id = $1",
        [seeded.articleId],
      ),
    );

    const workerClient = await workerPool.connect();
    try {
      await workerClient.query("BEGIN");
      await workerClient.query(
        "UPDATE private_core.articles SET publication_state = publication_state WHERE id = $1",
        [seeded.articleId],
      );
      await workerClient.query("ROLLBACK");
    } finally {
      workerClient.release();
    }

    // cms_runtime is append-only too.
    await expectPgCode(() =>
      cmsPool.query(
        "UPDATE private_core.publication_events SET sealed_digest = repeat('c',64) WHERE article_id = $1",
        [seeded.articleId],
      ),
    );
    await expectPgCode(() =>
      cmsPool.query(
        "DELETE FROM private_core.withdrawals WHERE article_id = $1",
        [seeded.articleId],
      ),
    );

    // portal_reader gains nothing from 009.
    await expectPgCode(() =>
      portalPool.query("SELECT * FROM private_core.publication_events LIMIT 1"),
    );
    await expectPgCode(() =>
      portalPool.query(
        "SELECT * FROM private_core.synthetic_projection LIMIT 1",
      ),
    );
    await expectPgCode(() =>
      portalPool.query("SELECT * FROM private_core.outbox LIMIT 1"),
    );
  }, 120_000);
});
