import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
  verifyArticleRevisionIntegrity,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  approveUnfreeze,
  createWorkflowPublicationService,
  freezeScope,
  getFreezeStatus,
  runDueSchedules,
  type AuthenticatedContext,
  type MediaTaxonomyGate,
  type PublicationGate,
  type PublishIdentity,
  type WorkflowPublicationDeps,
} from "../packages/auth/src/server.js";
import {
  applySchedulesFreezeSql,
  DOC_TEXT,
  idemKey,
  insertApproval,
  insertArticle,
  insertGrant,
  insertSealedRevision,
  insertUser,
  resetWorkflowTables,
  setWorkingRevision,
  withCoreOwner,
} from "./m04-wf-support.js";

/**
 * Lane E — independent concurrency and SEC-16 probes.
 *
 * CONTRACT (docs/development/M04_WF_CONTRACT.md §7):
 *  - SEC-16 detection = stored synthetic_projection.sealed_digest vs the live
 *    manifest at publish AND schedule revalidation; unexpected content change
 *    fails closed, blocks publish and emits redacted audit + outbox evidence.
 *  - freeze-vs-publish and concurrent publication worker-vs-manual are Lane E
 *    race surfaces. A freeze committed before the publication commit must win.
 *  - Distinct runtime identities: cms_runtime for manual publish,
 *    worker_publisher for scheduled execution.
 *
 * Every concurrent promise gets its rejection handler attached immediately.
 * Barriers make each interleaving deterministic; no sleeps.
 */

const BASE = new Date("2026-06-01T10:00:00.000Z");
const POLICY = "m04-approval/1";

let migratorPool: Pool;
let cmsPool: Pool;
let workerPool: Pool;
let cmsDb: CmsDatabase;
let db: CmsDatabase;
let workerDb: CmsDatabase;

let ownerCtx: AuthenticatedContext;
let ownerAdminCtx: AuthenticatedContext;
let admin1Ctx: AuthenticatedContext;
let admin2Ctx: AuthenticatedContext;
let admin1UserId: string;
let admin1GrantId: string;
let admin2UserId: string;
let admin2GrantId: string;
let ownerUserId: string;
let authorUserId: string;

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Attach the rejection handler at creation time. */
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
}

/**
 * Single-shot barrier: the gate call signals `reached` and then blocks until
 * `release`. Each test creates a fresh barrier for each gate.
 */
function gateBarrier(): {
  gate: PublicationGate;
  reached: Promise<void>;
  release: () => void;
} {
  let signal!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    reached,
    release: () => open(),
    gate: {
      async check() {
        signal();
        await opened;
        return { ok: true };
      },
    },
  };
}

function mediaBarrier(): {
  gate: MediaTaxonomyGate;
  reached: Promise<void>;
  release: () => void;
} {
  const base = gateBarrier();
  return {
    reached: base.reached,
    release: base.release,
    gate: async () => {
      const result = await base.gate.check();
      return result.ok
        ? { ok: true as const }
        : { ok: false as const, code: "GATE" };
    },
  };
}

function makeCtx(input: {
  userId: string;
  grantId: string;
  role: "owner" | "admin" | "staff";
  scopeType: "org" | "desk" | "own" | "assigned";
  scopeKey: string;
  accountTier: "owner" | "admin" | "staff";
  email: string;
  name: string;
}): AuthenticatedContext {
  const expires = new Date(BASE.getTime() + 3_600_000);
  return {
    requestId: `req-${randomUUID()}`,
    actor: {
      id: input.userId,
      email: input.email,
      name: input.name,
      status: "active",
      accountTier: input.accountTier,
      switchEligible: input.accountTier === "owner",
      homeGrantId: input.grantId,
      authzEpoch: 1,
      twoFactorEnabled: true,
      version: 1,
    },
    session: {
      id: `session-${randomUUID()}`,
      userId: input.userId,
      activeGrantId: input.grantId,
      authzEpoch: 1,
      expiresAt: expires,
      absoluteExpiresAt: expires,
      lastActivityAt: BASE,
      mfaVerifiedAt: BASE,
      revokedAt: null,
    },
    activeGrant: {
      id: input.grantId,
      userId: input.userId,
      role: input.role,
      scopeType: input.scopeType,
      scopeKey: input.scopeKey,
      revokedAt: null,
    },
    now: BASE,
  };
}

function publishIdentity(): PublishIdentity {
  return {
    userId: admin2UserId,
    grantId: admin2GrantId,
    role: "admin",
    requestId: `publish-${randomUUID()}`,
    now: BASE,
  };
}

const okGate: PublicationGate = {
  async check() {
    return { ok: true };
  },
};

function publicationService(
  overrides: Partial<WorkflowPublicationDeps> = {},
): ReturnType<typeof createWorkflowPublicationService> {
  return createWorkflowPublicationService({
    db,
    async saveRevision() {
      throw new Error("saveRevision is not used by Lane E probes");
    },
    mediaGate: okGate,
    taxonomyGate: okGate,
    ...overrides,
  });
}

async function seedArticle(input: {
  slug: string;
  riskFlags?: string[];
  withApproval?: boolean;
}): Promise<{ articleId: string; revisionId: string; digest: string }> {
  const articleId = await insertArticle(migratorPool, {
    slug: input.slug,
    ownerUserId: authorUserId,
    deskScopeKey: "desk:bangli",
  });
  const revision = await insertSealedRevision(migratorPool, {
    articleId,
    revisionNo: 1,
    text: `${input.slug} synthetic body`,
    creatorUserId: authorUserId,
    ...(input.riskFlags ? { riskFlags: input.riskFlags } : {}),
  });
  await setWorkingRevision(migratorPool, articleId, revision.id);
  if (input.withApproval !== false) {
    await insertApproval(migratorPool, {
      articleId,
      revisionId: revision.id,
      sealedDigest: revision.digest,
      approverUserId: admin1UserId,
      grantId: admin1GrantId,
      stage: "standard",
    });
  }
  return { articleId, revisionId: revision.id, digest: revision.digest };
}

async function insertSecondRevision(articleId: string, baseRevisionId: string) {
  const revision = await insertSealedRevision(migratorPool, {
    articleId,
    revisionNo: 2,
    baseRevisionId,
    text: `second revision ${randomUUID()}`,
    creatorUserId: authorUserId,
  });
  await setWorkingRevision(migratorPool, articleId, revision.id);
  // The contract's UNIQUE(article_id, stage, approver_user_id) means the same
  // Admin cannot fill the same stage on a later revision of one article.
  await insertApproval(migratorPool, {
    articleId,
    revisionId: revision.id,
    sealedDigest: revision.digest,
    approverUserId: admin2UserId,
    grantId: admin2GrantId,
    stage: "standard",
  });
  return revision;
}

async function insertSchedule(input: {
  articleId: string;
  revisionId: string;
  digest: string;
  runAt: Date;
  key: string;
}): Promise<string> {
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.publication_schedules
         (article_id, revision_id, sealed_digest, requester_user_id, grant_id,
          policy_version, run_at, idempotency_key, state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active')
       RETURNING id`,
      [
        input.articleId,
        input.revisionId,
        input.digest,
        admin1UserId,
        admin1GrantId,
        POLICY,
        input.runAt,
        input.key,
      ],
    );
    return result.rows[0]!.id;
  });
}

async function readArticle(articleId: string) {
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{
      publication_state: string;
      published_revision_id: string | null;
      version: string;
    }>(
      `SELECT publication_state, published_revision_id, version::text AS version
         FROM private_core.articles WHERE id = $1`,
      [articleId],
    );
    return result.rows[0]!;
  });
}

async function waitForLeaseOwner(
  scheduleId: string,
  workerIdentity: string,
): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const row = await readSchedule(scheduleId);
    if (row.lease_owner === workerIdentity) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Timed out waiting for ${workerIdentity} to claim schedule ${scheduleId}`,
  );
}

async function readSchedule(scheduleId: string) {
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{
      state: string;
      lease_owner: string | null;
      attempt_count: number;
    }>(
      `SELECT state, lease_owner, attempt_count
         FROM private_core.publication_schedules WHERE id = $1`,
      [scheduleId],
    );
    return result.rows[0]!;
  });
}

async function count(table: string, where: string, params: unknown[]) {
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

/** Controlled synthetic content change: disable the immutability trigger. */
async function tamperRevisionContent(revisionId: string): Promise<void> {
  const client: PoolClient = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    await client.query(
      "ALTER TABLE private_core.article_revisions DISABLE TRIGGER USER",
    );
    try {
      await client.query(
        `UPDATE private_core.article_revisions
            SET content = $2::jsonb
          WHERE id = $1`,
        [
          revisionId,
          JSON.stringify(
            DOC_TEXT(`tampered synthetic content ${randomUUID()}`),
          ),
        ],
      );
    } finally {
      await client.query(
        "ALTER TABLE private_core.article_revisions ENABLE TRIGGER USER",
      );
    }
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

describe("M04 Lane E concurrency + SEC-16 probes", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    const workerUrl = process.env.WORKER_PUBLISHER_DATABASE_URL;
    if (!migratorUrl || !cmsUrl || !workerUrl) {
      throw new Error(
        "Run M04 Lane E probes through scripts/with-local-env.mjs m01-test.",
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
    cmsDb = cms.db;
    db = cms.db;
    const worker = createServerDatabasePool(workerUrl);
    workerPool = worker.pool;
    workerDb = worker.db;

    ownerUserId = await insertUser(migratorPool, {
      name: "Lane E Owner",
      email: "lane.e.owner@infobanglibali.test",
      tier: "owner",
    });
    const ownerGrantId = await insertGrant(migratorPool, {
      userId: ownerUserId,
      role: "owner",
      scopeType: "org",
      scopeKey: "org",
    });
    const ownerAdminGrantId = await insertGrant(migratorPool, {
      userId: ownerUserId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    ownerCtx = makeCtx({
      userId: ownerUserId,
      grantId: ownerGrantId,
      role: "owner",
      scopeType: "org",
      scopeKey: "org",
      accountTier: "owner",
      email: "lane.e.owner@infobanglibali.test",
      name: "Lane E Owner",
    });
    // Same real actor, switched to the Admin grant (SEC-06/D024: one actor).
    ownerAdminCtx = makeCtx({
      userId: ownerUserId,
      grantId: ownerAdminGrantId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
      accountTier: "owner",
      email: "lane.e.owner@infobanglibali.test",
      name: "Lane E Owner",
    });

    admin1UserId = await insertUser(migratorPool, {
      name: "Lane E Admin One",
      email: "lane.e.admin1@infobanglibali.test",
      tier: "admin",
    });
    admin1GrantId = await insertGrant(migratorPool, {
      userId: admin1UserId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    admin1Ctx = makeCtx({
      userId: admin1UserId,
      grantId: admin1GrantId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
      accountTier: "admin",
      email: "lane.e.admin1@infobanglibali.test",
      name: "Lane E Admin One",
    });

    admin2UserId = await insertUser(migratorPool, {
      name: "Lane E Admin Two",
      email: "lane.e.admin2@infobanglibali.test",
      tier: "admin",
    });
    admin2GrantId = await insertGrant(migratorPool, {
      userId: admin2UserId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    admin2Ctx = makeCtx({
      userId: admin2UserId,
      grantId: admin2GrantId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
      accountTier: "admin",
      email: "lane.e.admin2@infobanglibali.test",
      name: "Lane E Admin Two",
    });

    authorUserId = await insertUser(migratorPool, {
      name: "Lane E Author",
      email: "lane.e.author@infobanglibali.test",
      tier: "staff",
    });
    await insertGrant(migratorPool, {
      userId: authorUserId,
      role: "staff",
      scopeType: "own",
      scopeKey: authorUserId,
    });
  }, 180_000);

  beforeEach(async () => {
    // Freeze state is global to the org; each probe starts from a clean epoch.
    await withCoreOwner(migratorPool, async (client) => {
      await client.query(
        "DELETE FROM private_core.emergency_unfreeze_approvals",
      );
      await client.query(
        "DELETE FROM private_core.emergency_controls WHERE scope_key <> 'org'",
      );
      await client.query(
        `UPDATE private_core.emergency_controls
            SET frozen = false, freeze_epoch = 0, frozen_by_user_id = NULL,
                frozen_at = NULL, reason = 'lane-e-reset', updated_at = now()
          WHERE scope_key = 'org'`,
      );
    });
  }, 30_000);

  afterAll(async () => {
    try {
      await resetWorkflowTables(migratorPool).catch(() => undefined);
    } finally {
      await Promise.allSettled([
        migratorPool?.end(),
        cmsPool?.end(),
        workerPool?.end(),
      ]);
    }
  }, 120_000);

  it("SEC-16: manual publish fails closed and emits redacted evidence when the projected revision content changes unexpectedly", async () => {
    const seeded = await seedArticle({ slug: "lane-e-sec16-manual" });
    const svc = publicationService();

    await svc.publishArticle(publishIdentity(), seeded.articleId, {
      expectedVersion: 1,
      revisionId: seeded.revisionId,
      idempotencyKey: idemKey("e", "sec16m", 1),
    });

    const second = await insertSecondRevision(
      seeded.articleId,
      seeded.revisionId,
    );
    await tamperRevisionContent(seeded.revisionId);

    const outcome = await settle(
      svc.publishArticle(publishIdentity(), seeded.articleId, {
        expectedVersion: 2,
        revisionId: second.id,
        idempotencyKey: idemKey("e", "sec16m", 2),
      }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toMatchObject({ code: "PROJECTION_INTEGRITY" });
    }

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
    expect(
      await count(
        "private_core.publication_events",
        "article_id = $1 AND to_state = 'published'",
        [seeded.articleId],
      ),
    ).toBe(1);
  }, 120_000);

  it("SEC-16: scheduled revalidation must apply the same projection integrity gate", async () => {
    const seeded = await seedArticle({ slug: "lane-e-sec16-scheduled" });
    await publicationService().publishArticle(
      publishIdentity(),
      seeded.articleId,
      {
        expectedVersion: 1,
        revisionId: seeded.revisionId,
        idempotencyKey: idemKey("e", "sec16s", 1),
      },
    );
    const second = await insertSecondRevision(
      seeded.articleId,
      seeded.revisionId,
    );
    await tamperRevisionContent(seeded.revisionId);

    const scheduleId = await insertSchedule({
      articleId: seeded.articleId,
      revisionId: second.id,
      digest: second.digest,
      runAt: new Date(BASE.getTime() + 60_000),
      key: "lane-e-sec16-scheduled-key",
    });

    const run = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:lane-e-sec16",
      { mediaTaxonomy: async () => ({ ok: true }) },
    );

    expect(run.blocked).toContainEqual({
      id: scheduleId,
      code: "PROJECTION_INTEGRITY",
    });
    expect((await readSchedule(scheduleId)).state).toBe("blocked");
    const article = await readArticle(seeded.articleId);
    expect(article.published_revision_id).toBe(seeded.revisionId);
  }, 120_000);

  it("freeze-vs-publish: a freeze committed after the eligibility read still blocks publication", async () => {
    const seeded = await seedArticle({ slug: "lane-e-freeze-race" });
    const barrier = gateBarrier();
    const svc = publicationService({ mediaGate: barrier.gate });

    // Start a freeze but keep its row lock/commit ours to control. A correct
    // publication path either blocks on this lock or re-reads before commit.
    const freezeClient = await migratorPool.connect();
    let freezeCommitted = false;
    try {
      await freezeClient.query("BEGIN");
      await freezeClient.query("SET ROLE core_owner");
      await freezeClient.query(
        `UPDATE private_core.emergency_controls
            SET frozen = true,
                freeze_epoch = freeze_epoch + 1,
                frozen_by_user_id = $1,
                frozen_at = now(),
                reason = 'Lane E freeze-vs-publish race',
                updated_at = now()
          WHERE scope_key = 'org'`,
        [ownerUserId],
      );

      const publishOutcome = settle(
        svc.publishArticle(publishIdentity(), seeded.articleId, {
          expectedVersion: 1,
          revisionId: seeded.revisionId,
          idempotencyKey: idemKey("e", "frzrace", 1),
        }),
      );

      // Liveness probe: current buggy code reaches the post-check media gate
      // while the freeze is still uncommitted. Fixed code blocks on the lock.
      const reached = await Promise.race([
        barrier.reached.then(() => true),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 500),
        ),
      ]);

      await freezeClient.query("COMMIT");
      freezeCommitted = true;
      barrier.release();
      const outcome = await publishOutcome;

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(["FROZEN", "FREEZE_ACTIVE"]).toContain(
          (outcome.error as { code?: string }).code,
        );
      }
      // The fix may block at the first lock, at the post-write recheck, or at
      // both; `reached` is diagnostic only.
      expect(typeof reached).toBe("boolean");
      const article = await readArticle(seeded.articleId);
      expect(article.publication_state).toBe("draft");
      expect(article.published_revision_id).toBeNull();
    } finally {
      if (!freezeCommitted) {
        await freezeClient.query("ROLLBACK").catch(() => undefined);
      }
      await freezeClient.query("RESET ROLE").catch(() => undefined);
      freezeClient.release();
    }
  }, 120_000);

  it("desk-scoped freeze blocks manual publish for an article in that desk", async () => {
    const seeded = await seedArticle({ slug: "lane-e-desk-freeze" });
    const deskUserId = await insertUser(migratorPool, {
      name: "Lane E Desk Freezer",
      email: "lane.e.desk.freezer@infobanglibali.test",
      tier: "admin",
    });
    const deskGrantId = await insertGrant(migratorPool, {
      userId: deskUserId,
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:bangli",
    });
    const deskCtx = makeCtx({
      userId: deskUserId,
      grantId: deskGrantId,
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:bangli",
      accountTier: "admin",
      email: "lane.e.desk.freezer@infobanglibali.test",
      name: "Lane E Desk Freezer",
    });

    await freezeScope(cmsDb, deskCtx, {
      scopeKey: "desk:bangli",
      reason: "desk containment",
    });

    const outcome = await settle(
      publicationService().publishArticle(publishIdentity(), seeded.articleId, {
        expectedVersion: 1,
        revisionId: seeded.revisionId,
        idempotencyKey: idemKey("e", "deskfrz", 1),
      }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(["FROZEN", "FREEZE_ACTIVE"]).toContain(
        (outcome.error as { code?: string }).code,
      );
    }
    expect((await readArticle(seeded.articleId)).publication_state).toBe(
      "draft",
    );
  }, 120_000);

  it("concurrent publication worker-vs-manual: exactly one publication, and a worker 'executed' schedule must have published", async () => {
    const seeded = await seedArticle({ slug: "lane-e-worker-vs-manual" });
    const scheduleId = await insertSchedule({
      articleId: seeded.articleId,
      revisionId: seeded.revisionId,
      digest: seeded.digest,
      runAt: new Date(BASE.getTime() + 60_000),
      key: "lane-e-worker-vs-manual-key",
    });

    const workerBarrier = mediaBarrier();
    const workerOutcome = settle(
      runDueSchedules(
        workerDb,
        new Date(BASE.getTime() + 120_000),
        "worker_publisher:lane-e-race",
        { mediaTaxonomy: workerBarrier.gate },
      ),
    );
    await workerBarrier.reached;

    // Manual publisher starts while the worker holds the article row lock and
    // is paused inside its publication transaction; it must serialize behind
    // the worker, then lose on the optimistic version.
    const manualOutcome = settle(
      publicationService().publishArticle(publishIdentity(), seeded.articleId, {
        expectedVersion: 1,
        revisionId: seeded.revisionId,
        idempotencyKey: idemKey("e", "wvsm", "01"),
      }),
    );

    workerBarrier.release();
    const workerResult = await workerOutcome;
    const manualResult = await manualOutcome;

    expect(workerResult.ok).toBe(true);
    if (workerResult.ok) {
      expect(workerResult.value.executed).toContain(scheduleId);
    }
    // SEC-07: the worker's `executed` schedule must correspond to the atomic
    // publication of its exact revision; the manual loser must not duplicate.
    const scheduled = await readSchedule(scheduleId);
    const article = await readArticle(seeded.articleId);
    expect(scheduled.state).toBe("executed");
    expect(article.publication_state).toBe("published");
    expect(article.published_revision_id).toBe(seeded.revisionId);
    expect(Number(article.version)).toBe(2);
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

    expect(manualResult.ok).toBe(false);
    if (!manualResult.ok) {
      expect(manualResult.error).toMatchObject({ code: "VERSION_CONFLICT" });
    }
  }, 120_000);

  it("scheduled execution publishes atomically as worker_publisher (no manual publish)", async () => {
    const seeded = await seedArticle({ slug: "lane-e-scheduled-publish" });
    const scheduleId = await insertSchedule({
      articleId: seeded.articleId,
      revisionId: seeded.revisionId,
      digest: seeded.digest,
      runAt: new Date(BASE.getTime() + 60_000),
      key: "lane-e-scheduled-publish-key",
    });

    const run = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:lane-e-scheduled",
      { mediaTaxonomy: async () => ({ ok: true }) },
    );

    expect(run.executed).toContain(scheduleId);
    const article = await readArticle(seeded.articleId);
    expect(article.publication_state).toBe("published");
    expect(article.published_revision_id).toBe(seeded.revisionId);
    expect(Number(article.version)).toBe(2);
    expect(
      await count(
        "private_core.publication_events",
        "article_id = $1 AND revision_id = $2 AND to_state = 'published'",
        [seeded.articleId, seeded.revisionId],
      ),
    ).toBe(1);
    expect(
      await count(
        "private_core.synthetic_projection",
        "article_id = $1 AND revision_id = $2",
        [seeded.articleId, seeded.revisionId],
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

  it("concurrent lease claim: distinct worker identities cannot both execute one due schedule", async () => {
    const seeded = await seedArticle({ slug: "lane-e-lease-race" });
    const scheduleId = await insertSchedule({
      articleId: seeded.articleId,
      revisionId: seeded.revisionId,
      digest: seeded.digest,
      runAt: new Date(BASE.getTime() + 60_000),
      key: "lane-e-lease-race-key",
    });

    const firstBarrier = mediaBarrier();
    const firstOutcome = settle(
      runDueSchedules(
        workerDb,
        new Date(BASE.getTime() + 120_000),
        "worker_publisher:lane-e-a",
        { mediaTaxonomy: firstBarrier.gate },
      ),
    );
    await firstBarrier.reached;

    // Second identity sees the committed lease and must not claim the row.
    const second = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:lane-e-b",
      { mediaTaxonomy: async () => ({ ok: true }) },
    );
    expect(second.claimed).toBe(0);

    firstBarrier.release();
    const first = await firstOutcome;
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value.executed).toContain(scheduleId);
    }
    const row = await readSchedule(scheduleId);
    expect(row.state).toBe("executed");
    expect(row.attempt_count).toBe(1);
    expect(row.lease_owner).toBeNull();
    expect(
      await count(
        "audit.audit_events",
        "target_id = $1 AND action = 'article.schedule.executed'",
        [scheduleId],
      ),
    ).toBe(1);

    // A lease that expires mid-execution lets another identity complete the
    // row; the stale owner must then skip rather than execute twice.
    const seeded2 = await seedArticle({ slug: "lane-e-lease-expiry" });
    const scheduleId2 = await insertSchedule({
      articleId: seeded2.articleId,
      revisionId: seeded2.revisionId,
      digest: seeded2.digest,
      runAt: new Date(BASE.getTime() + 60_000),
      key: "lane-e-lease-expiry-key",
    });
    const staleBarrier = mediaBarrier();
    const staleOutcome = settle(
      runDueSchedules(
        workerDb,
        new Date(BASE.getTime() + 120_000),
        "worker_publisher:lane-e-stale",
        { mediaTaxonomy: staleBarrier.gate },
      ),
    );
    await staleBarrier.reached;

    // A second identity tries to take the expired lease while the stale
    // execution is still in flight. Fix-agnostic invariant: the pair must
    // serialize cleanly (either the takeover skips or it wins), never abort
    // with a lock-order/retryable failure and never double-publish.
    const takeoverOutcome = settle(
      runDueSchedules(
        workerDb,
        new Date(BASE.getTime() + 240_000),
        "worker_publisher:lane-e-takeover",
        { mediaTaxonomy: async () => ({ ok: true }) },
      ),
    );
    // Force the contested interleaving when the implementation allows a
    // takeover claim; a serializing implementation settles with claimed=0.
    await Promise.race([
      takeoverOutcome.then(() => "settled" as const),
      waitForLeaseOwner(scheduleId2, "worker_publisher:lane-e-takeover"),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("timeout"), 2_000),
      ),
    ]);
    staleBarrier.release();
    const stale = await staleOutcome;
    const takeover = await takeoverOutcome;

    expect(stale.ok).toBe(true);
    expect(takeover.ok).toBe(true);
    if (stale.ok && takeover.ok) {
      const combined = {
        stale: stale.value,
        takeover: takeover.value,
      };
      expect(
        [...stale.value.retried, ...stale.value.failed],
        `stale=${JSON.stringify(combined)}`,
      ).toEqual([]);
      expect(
        [...takeover.value.retried, ...takeover.value.failed],
        `takeover=${JSON.stringify(combined)}`,
      ).toEqual([]);
      if (takeover.value.claimed === 0) {
        expect(stale.value.executed).toContain(scheduleId2);
      } else {
        expect(takeover.value.executed).toContain(scheduleId2);
        expect(stale.value.skipped).toContain(scheduleId2);
      }
    }
    const row2 = await readSchedule(scheduleId2);
    expect(row2.state).toBe("executed");
    expect(row2.lease_owner).toBeNull();
    expect(
      await count(
        "private_core.publication_events",
        "article_id = $1 AND to_state = 'published'",
        [seeded2.articleId],
      ),
    ).toBe(1);
  }, 120_000);

  it("stale-unfreeze: approvals from older epochs and a same-actor role switch cannot release a new freeze", async () => {
    await freezeScope(cmsDb, ownerCtx, { reason: "Lane E epoch one" });
    const ownerEpoch1 = await approveUnfreeze(cmsDb, ownerCtx, {});
    expect(ownerEpoch1.unfrozen).toBe(false);

    // New freeze => new epoch; the pending Owner approval must be stale.
    const secondFreeze = await freezeScope(cmsDb, ownerCtx, {
      reason: "Lane E epoch two",
    });
    expect(secondFreeze.freezeEpoch).toBe(2);

    const ownerEpoch2 = await approveUnfreeze(cmsDb, ownerCtx, {});
    expect(ownerEpoch2).toMatchObject({ unfrozen: false, freezeEpoch: 2 });

    // Same real actor switching to the Admin grant cannot supply the second
    // approval: PK(scope,epoch,user) keeps one decision per actor.
    const switched = await approveUnfreeze(cmsDb, ownerAdminCtx, {});
    expect(switched.unfrozen).toBe(false);
    expect(switched.approvals).toHaveLength(1);
    expect(switched.approvals[0]?.userId).toBe(ownerUserId);

    // The epoch-one Owner approval is never counted for epoch two.
    expect((await getFreezeStatus(cmsDb, "org")).frozen).toBe(true);

    // A distinct live Admin completes the current epoch.
    const completed = await approveUnfreeze(cmsDb, admin1Ctx, {});
    expect(completed.unfrozen).toBe(true);
    const released = await getFreezeStatus(cmsDb, "org");
    expect(released.frozen).toBe(false);
    expect(released.freezeEpoch).toBe(3);

    // Re-freeze and replay-shaped re-approval: consumed epoch-2 approvals are
    // never valid for the new epoch.
    await freezeScope(cmsDb, admin2Ctx, { reason: "Lane E epoch four" });
    const replayOwner = await approveUnfreeze(cmsDb, ownerCtx, {});
    expect(replayOwner.unfrozen).toBe(false);
    expect((await getFreezeStatus(cmsDb, "org")).freezeEpoch).toBe(4);
  }, 120_000);

  it("scoped freeze: a desk Admin cannot freeze the org-wide scope", async () => {
    const deskUserId = await insertUser(migratorPool, {
      name: "Lane E Desk Admin",
      email: "lane.e.desk.admin@infobanglibali.test",
      tier: "admin",
    });
    const deskGrantId = await insertGrant(migratorPool, {
      userId: deskUserId,
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:bangli",
    });
    const deskCtx = makeCtx({
      userId: deskUserId,
      grantId: deskGrantId,
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:bangli",
      accountTier: "admin",
      email: "lane.e.desk.admin@infobanglibali.test",
      name: "Lane E Desk Admin",
    });

    await expect(
      freezeScope(cmsDb, deskCtx, { reason: "desk admin org freeze" }),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED" });
  }, 120_000);
});
