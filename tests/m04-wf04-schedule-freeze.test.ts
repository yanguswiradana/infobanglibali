import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import { idemKey } from "./m04-wf-support.js";
import {
  approveUnfreeze,
  cancelSchedule,
  createSchedule,
  executeLeasedSchedule,
  freezeScope,
  getFreezeStatus,
  isFrozen,
  listSchedules,
  revisionSealDigest,
  runDueSchedules,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type MediaTaxonomyGate,
  type PublicationScheduleDto,
} from "../packages/auth/src/server.js";
import {
  buildRevisionAttributionManifest,
  canonicalSnapshotJson,
} from "../packages/domain/src/articles.js";

/**
 * M04 WF-04 (Lane C) — durable schedules, embargo, lease/retry and the minimal
 * freeze/epoch control. SEC-07 matrix: premature, embargo boundary, frozen,
 * revoked, stale, duplicate, single-worker bounded retry, freeze-race (freeze
 * side only; concurrent publish is Lane E), stale-unfreeze, worker privilege.
 */

let migratorPool: Pool;
let cmsPool: Pool;
let cmsDb: CmsDatabase;
let workerPool: Pool;
let workerDb: CmsDatabase;

const BASE = new Date("2026-06-01T10:00:00.000Z");

interface SeededUser {
  userId: string;
  grantId: string;
  sessionId: string;
  ctx: AuthenticatedContext;
}

let owner: SeededUser;
let adminRequester: SeededUser;
let adminApprover: SeededUser;
let adminSecond: SeededUser;
let author: SeededUser;

function makeCtx(input: {
  userId: string;
  grantId: string;
  role: "owner" | "admin" | "staff";
  scopeType: "org" | "desk" | "own";
  scopeKey: string;
  sessionId: string;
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
      id: input.sessionId,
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

async function sqlAsOwner<T = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    const result = await client.query(text, values);
    return result.rows as T[];
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function sqlAsAudit<T = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE audit_owner");
    const result = await client.query(text, values);
    return result.rows as T[];
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function seedUser(input: {
  email: string;
  name: string;
  accountTier: "owner" | "admin" | "staff";
  role: "owner" | "admin" | "staff";
  scopeType: "org" | "desk" | "own";
  scopeKey: string;
}): Promise<SeededUser> {
  const [user] = await sqlAsOwner<{ id: string }>(
    `INSERT INTO private_core.users
       (name, email, account_tier, status, switch_eligible, authz_epoch, version)
     VALUES ($1, $2, $3, 'active', $4, 1, 1)
     RETURNING id`,
    [input.name, input.email, input.accountTier, input.accountTier === "owner"],
  );
  const [grant] = await sqlAsOwner<{ id: string }>(
    `INSERT INTO private_core.role_grants
       (user_id, role, scope_type, scope_key)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [user!.id, input.role, input.scopeType, input.scopeKey],
  );
  await sqlAsOwner(
    "UPDATE private_core.users SET home_grant_id = $1 WHERE id = $2",
    [grant!.id, user!.id],
  );
  const [session] = await sqlAsOwner<{ id: string }>(
    `INSERT INTO private_core.sessions
       (user_id, token, expires_at, absolute_expires_at, active_grant_id,
        authz_epoch, mfa_verified_at, last_activity_at)
     VALUES ($1, $2, now() + interval '3 hours', now() + interval '3 hours',
             $3, 1, now(), now())
     RETURNING id`,
    [user!.id, `token-${randomUUID()}`, grant!.id],
  );
  return {
    userId: user!.id,
    grantId: grant!.id,
    sessionId: session!.id,
    ctx: makeCtx({
      userId: user!.id,
      grantId: grant!.id,
      role: input.role,
      scopeType: input.scopeType,
      scopeKey: input.scopeKey,
      sessionId: session!.id,
      accountTier: input.accountTier,
      email: input.email,
      name: input.name,
    }),
  };
}

async function resetAll(): Promise<void> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    await client.query(`
      TRUNCATE TABLE
        private_core.publication_schedules,
        private_core.emergency_unfreeze_approvals,
        private_core.emergency_controls,
        private_core.outbox,
        private_core.publication_events,
        private_core.corrections,
        private_core.withdrawals,
        private_core.synthetic_projection,
        private_core.approvals,
        private_core.reviews,
        private_core.assignments,
        private_core.revision_authors,
        private_core.revision_contributors,
        private_core.revision_workflow,
        private_core.article_revisions,
        private_core.articles,
        private_core.editorial_profiles,
        private_core.sessions,
        private_core.auth_two_factors,
        private_core.auth_accounts,
        private_core.auth_verifications,
        private_core.auth_rate_limits,
        private_core.system_initialization_state,
        private_core.role_grants,
        private_core.users
      RESTART IDENTITY CASCADE
    `);
    await client.query(
      `INSERT INTO private_core.emergency_controls
         (scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason)
       VALUES ('org', false, 0, NULL, NULL, 'initialized')
       ON CONFLICT (scope_key) DO UPDATE
         SET frozen = false, freeze_epoch = 0, frozen_by_user_id = NULL,
             frozen_at = NULL, reason = 'initialized'`,
    );
    await client.query("RESET ROLE");
    await client.query("SET ROLE audit_owner");
    await client.query("TRUNCATE TABLE audit.audit_events RESTART IDENTITY");
    await client.query("RESET ROLE");
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

const doc = (text: string) => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

async function seedArticle(input: {
  slug: string;
  author: SeededUser;
  embargoAt?: Date;
  riskFlags?: string[];
  authorizeApprovals?: boolean;
  approvers?: SeededUser[];
}): Promise<{ articleId: string; revisionId: string; digest: string }> {
  const articleType = "news";
  const riskFlags = input.riskFlags ?? [];
  const content = doc(`Synthetic schedule body ${input.slug}`);
  const title = `Schedule ${input.slug}`;
  const summary = "";
  const seoTitle = "";
  const seoDescription = "";
  const embargoAtIso = input.embargoAt ? input.embargoAt.toISOString() : null;
  const contentHash = createHash("sha256")
    .update(
      canonicalSnapshotJson({
        content,
        title,
        summary,
        seoTitle,
        seoDescription,
        articleType,
        riskFlags,
        embargoAt: embargoAtIso,
      }),
    )
    .digest("hex");

  const [profile] = await sqlAsOwner<{ id: string }>(
    `INSERT INTO private_core.editorial_profiles
       (user_id, public_name, slug)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE
       SET public_name = EXCLUDED.public_name, updated_at = now()
     RETURNING id`,
    [
      input.author.userId,
      `Author ${input.author.userId}`,
      `author-${input.author.userId}`,
    ],
  );

  const [article] = await sqlAsOwner<{ id: string }>(
    `INSERT INTO private_core.articles
       (slug, owner_user_id, desk_scope_key, publication_state, version)
     VALUES ($1, $2, 'desk:bangli', 'draft', 1)
     RETURNING id`,
    [input.slug, adminRequester.userId],
  );

  const manifest = buildRevisionAttributionManifest({
    authors: [input.author.userId],
    contributors: [],
  });
  const digest = revisionSealDigest({
    contentHash,
    authors: manifest.authors,
    contributors: manifest.contributors,
    schemaVersion: "cms-blocks/1",
  });

  const [revision] = await sqlAsOwner<{ id: string }>(
    `INSERT INTO private_core.article_revisions
       (article_id, revision_no, schema_version, content, title, summary,
        seo_title, seo_description, article_type, risk_flags, embargo_at,
        content_hash, integrity_version, creator_user_id)
     VALUES
       ($1, 1, 'cms-blocks/1', $2::jsonb, $3, $4, $5, $6, $7, $8::jsonb, $9,
        $10, 'v2', $11)
     RETURNING id`,
    [
      article!.id,
      JSON.stringify(content),
      title,
      summary,
      seoTitle,
      seoDescription,
      articleType,
      JSON.stringify(riskFlags),
      embargoAtIso,
      contentHash,
      input.author.userId,
    ],
  );
  await sqlAsOwner(
    `INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order)
     VALUES ($1, $2, 0)`,
    [revision!.id, profile!.id],
  );
  // M04-00 requires the one-way seal UPDATE, never a sealed INSERT.
  await sqlAsOwner(
    `UPDATE private_core.article_revisions
        SET sealed_at = $1, sealed_digest = $2, attribution_manifest = $3::jsonb
      WHERE id = $4`,
    [BASE, digest, JSON.stringify(manifest), revision!.id],
  );
  await sqlAsOwner(
    "UPDATE private_core.articles SET working_revision_id = $1 WHERE id = $2",
    [revision!.id, article!.id],
  );
  await sqlAsOwner(
    `INSERT INTO private_core.revision_workflow
       (revision_id, review_state, version, policy_version)
     VALUES ($1, 'approved', 1, 'm04-approval/1')`,
    [revision!.id],
  );

  if (input.authorizeApprovals !== false) {
    const approvers =
      input.approvers ??
      (riskFlags.includes("high-risk")
        ? [adminApprover, adminSecond]
        : [adminApprover]);
    for (let index = 0; index < approvers.length; index += 1) {
      const approver = approvers[index]!;
      const high = riskFlags.includes("high-risk");
      await sqlAsOwner(
        `INSERT INTO private_core.approvals
           (article_id, revision_id, sealed_digest, policy_version, stage,
            approver_user_id, grant_id, decision, facts_verified)
         VALUES ($1, $2, $3, 'm04-approval/1', $4, $5, $6, 'approved', $7)`,
        [
          article!.id,
          revision!.id,
          digest,
          high ? (index === 0 ? "high1" : "high2") : "standard",
          approver.userId,
          approver.grantId,
          high && index === 1,
        ],
      );
    }
  }

  return { articleId: article!.id, revisionId: revision!.id, digest };
}

async function insertScheduleRaw(input: {
  articleId: string;
  revisionId: string;
  digest: string;
  runAt: Date;
  requester: SeededUser;
  idempotencyKey?: string;
  policyVersion?: string;
}): Promise<string> {
  const [row] = await sqlAsOwner<{ id: string }>(
    `INSERT INTO private_core.publication_schedules
       (article_id, revision_id, sealed_digest, requester_user_id, grant_id,
        policy_version, run_at, idempotency_key, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active')
     RETURNING id`,
    [
      input.articleId,
      input.revisionId,
      input.digest,
      input.requester.userId,
      input.requester.grantId,
      input.policyVersion ?? "m04-approval/1",
      input.runAt,
      input.idempotencyKey ?? `raw-${randomUUID()}`,
    ],
  );
  return row!.id;
}

async function readSchedule(
  id: string,
): Promise<PublicationScheduleDto & { rawState: string }> {
  const [row] = await sqlAsOwner<Record<string, unknown>>(
    `SELECT id, article_id, revision_id, sealed_digest, requester_user_id,
            grant_id, policy_version, run_at, idempotency_key, state,
            lease_owner, lease_expires_at, attempt_count, last_error, version,
            created_at, updated_at
       FROM private_core.publication_schedules WHERE id = $1`,
    [id],
  );
  return {
    id: row!.id as string,
    articleId: row!.article_id as string,
    revisionId: row!.revision_id as string,
    sealedDigest: row!.sealed_digest as string,
    requesterUserId: row!.requester_user_id as string,
    grantId: row!.grant_id as string,
    policyVersion: row!.policy_version as string,
    runAt: new Date(row!.run_at as string).toISOString(),
    idempotencyKey: row!.idempotency_key as string,
    state: row!.state as PublicationScheduleDto["state"],
    leaseOwner: (row!.lease_owner as string | null) ?? null,
    leaseExpiresAt:
      row!.lease_expires_at === null
        ? null
        : new Date(row!.lease_expires_at as string).toISOString(),
    attemptCount: Number(row!.attempt_count),
    lastError: (row!.last_error as string | null) ?? null,
    version: Number(row!.version),
    createdAt: new Date(row!.created_at as string).toISOString(),
    updatedAt: new Date(row!.updated_at as string).toISOString(),
    rawState: row!.state as string,
  };
}

async function countPublicationEvents(articleId: string): Promise<number> {
  const [row] = await sqlAsOwner<{ count: string | number }>(
    "SELECT count(*) AS count FROM private_core.publication_events WHERE article_id = $1",
    [articleId],
  );
  return Number(row?.count ?? 0);
}

const allowMedia: MediaTaxonomyGate = async () => ({ ok: true });

describe("M04 WF-04 schedules and freeze (PostgreSQL)", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    const workerUrl = process.env.WORKER_PUBLISHER_DATABASE_URL;
    if (!migratorUrl || !cmsUrl || !workerUrl) {
      throw new Error(
        "Run M04 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 3 });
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
    // Batch 2 gates read the v3 manifest columns; 011-013 tables must
    // exist before 014 (seal triggers reference them).
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);

    const cms = createServerDatabasePool(cmsUrl);
    cmsDb = cms.db;
    cmsPool = cms.pool;
    const worker = createServerDatabasePool(workerUrl);
    workerDb = worker.db;
    workerPool = worker.pool;
  });

  beforeEach(async () => {
    await resetAll();
    owner = await seedUser({
      email: "wf04-owner@infobanglibali.test",
      name: "WF04 Owner",
      accountTier: "owner",
      role: "owner",
      scopeType: "org",
      scopeKey: "org",
    });
    adminRequester = await seedUser({
      email: "wf04-requester@infobanglibali.test",
      name: "WF04 Requester",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    adminApprover = await seedUser({
      email: "wf04-approver@infobanglibali.test",
      name: "WF04 Approver",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    adminSecond = await seedUser({
      email: "wf04-second@infobanglibali.test",
      name: "WF04 Second",
      accountTier: "admin",
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:bangli",
    });
    author = await seedUser({
      email: "wf04-author@infobanglibali.test",
      name: "WF04 Author",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "own",
    });
  });

  afterAll(async () => {
    await cmsPool?.end();
    await workerPool?.end();
    await migratorPool?.end();
  });

  it("creates a durable exact-revision schedule, replays idempotently, and rejects a duplicate active schedule", async () => {
    const seeded = await seedArticle({ slug: "wf04-create", author });
    const runAt = new Date(BASE.getTime() + 60_000);
    const first = await createSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      {
        revisionId: seeded.revisionId,
        runAt,
        idempotencyKey: idemKey("wf04", "create", 1),
      },
      { mediaTaxonomy: allowMedia },
    );
    expect(first.replayed).toBe(false);
    expect(first.schedule).toMatchObject({
      articleId: seeded.articleId,
      revisionId: seeded.revisionId,
      sealedDigest: seeded.digest,
      requesterUserId: adminRequester.userId,
      grantId: adminRequester.grantId,
      policyVersion: "m04-approval/1",
      state: "active",
      attemptCount: 0,
    });

    const replay = await createSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      {
        revisionId: seeded.revisionId,
        runAt,
        idempotencyKey: idemKey("wf04", "create", 1),
      },
      { mediaTaxonomy: allowMedia },
    );
    expect(replay.replayed).toBe(true);
    expect(replay.schedule.id).toBe(first.schedule.id);

    await expect(
      createSchedule(
        cmsDb,
        adminRequester.ctx,
        seeded.articleId,
        {
          revisionId: seeded.revisionId,
          runAt,
          idempotencyKey: idemKey("wf04", "create", 2),
        },
        { mediaTaxonomy: allowMedia },
      ),
    ).rejects.toMatchObject({ code: "SCHEDULE_DUPLICATE_ACTIVE" });

    await expect(
      createSchedule(
        cmsDb,
        adminRequester.ctx,
        seeded.articleId,
        {
          revisionId: seeded.revisionId,
          runAt,
          idempotencyKey: idemKey("wf04", "create", 1),
        },
        { mediaTaxonomy: allowMedia },
      ),
    ).resolves.toMatchObject({ replayed: true });

    const listed = await listSchedules(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]!.state).toBe("active");

    const [audit] = await sqlAsAudit<{ action: string }>(
      `SELECT action FROM audit.audit_events
        WHERE action = 'article.schedule.create' ORDER BY id DESC LIMIT 1`,
    );
    expect(audit?.action).toBe("article.schedule.create");
  });

  it("rejects premature run times and any run time before the revision embargo", async () => {
    const seeded = await seedArticle({
      slug: "wf04-embargo-create",
      author,
      embargoAt: new Date(BASE.getTime() + 120_000),
    });
    await expect(
      createSchedule(
        cmsDb,
        adminRequester.ctx,
        seeded.articleId,
        {
          revisionId: seeded.revisionId,
          runAt: new Date(BASE.getTime() - 1_000),
          idempotencyKey: idemKey("wf04", "pre", 1),
        },
        { mediaTaxonomy: allowMedia },
      ),
    ).rejects.toMatchObject({ code: "RUN_TIME_NOT_FUTURE" });

    await expect(
      createSchedule(
        cmsDb,
        adminRequester.ctx,
        seeded.articleId,
        {
          revisionId: seeded.revisionId,
          runAt: new Date(BASE.getTime() + 60_000),
          idempotencyKey: idemKey("wf04", "early", 1),
        },
        { mediaTaxonomy: allowMedia },
      ),
    ).rejects.toMatchObject({ code: "RUN_BEFORE_EMBARGO" });

    // Equality with the embargo is allowed for creation.
    const atEmbargo = await createSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      {
        revisionId: seeded.revisionId,
        runAt: new Date(BASE.getTime() + 120_000),
        idempotencyKey: idemKey("wf04", "embeq", 1),
      },
      { mediaTaxonomy: allowMedia },
    );
    expect(atEmbargo.schedule.state).toBe("active");
  });

  it("denies execution one second before embargo and passes exactly at the embargo boundary", async () => {
    const embargoAt = new Date(BASE.getTime() + 60_000);
    const seeded = await seedArticle({
      slug: "wf04-embargo-exec",
      author,
      embargoAt,
    });
    // Insert directly with run_at before the embargo to exercise the
    // execution-time check (the create path already rejects this shape).
    const scheduleId = await insertScheduleRaw({
      ...seeded,
      runAt: new Date(embargoAt.getTime() - 10_000),
      requester: adminRequester,
      idempotencyKey: idemKey("wf04", "embex", 1),
    });

    const denied = await runDueSchedules(
      workerDb,
      new Date(embargoAt.getTime() - 1_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(denied.blocked).toContainEqual({
      id: scheduleId,
      code: "EMBARGO_NOT_PASSED",
    });
    expect((await readSchedule(scheduleId)).state).toBe("blocked");

    const requeued = await sqlAsOwner(
      `UPDATE private_core.publication_schedules
          SET state = 'active', attempt_count = 0, last_error = NULL
        WHERE id = $1`,
      [scheduleId],
    );
    expect(requeued).toBeDefined();

    const passed = await runDueSchedules(
      workerDb,
      new Date(embargoAt.getTime()),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(passed.executed).toContain(scheduleId);
    expect((await readSchedule(scheduleId)).state).toBe("executed");
  });

  it("blocks execution when the requester grant is revoked or the schedule is bound to a stale policy", async () => {
    const seeded = await seedArticle({ slug: "wf04-revoked", author });
    const runAt = new Date(BASE.getTime() + 60_000);
    const created = await createSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      {
        revisionId: seeded.revisionId,
        runAt,
        idempotencyKey: idemKey("wf04", "rev", 1),
      },
      { mediaTaxonomy: allowMedia },
    );
    await sqlAsOwner(
      `UPDATE private_core.role_grants SET revoked_at = now(), updated_at = now()
        WHERE id = $1`,
      [adminRequester.grantId],
    );
    const result = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(result.blocked).toContainEqual({
      id: created.schedule.id,
      code: "REQUESTER_GRANT_REVOKED",
    });
    expect((await readSchedule(created.schedule.id)).state).toBe("blocked");

    const staleSeed = await seedArticle({
      slug: "wf04-stale-policy",
      author,
      approvers: [adminApprover],
    });
    const staleId = await insertScheduleRaw({
      ...staleSeed,
      runAt: new Date(BASE.getTime() + 60_000),
      requester: adminApprover,
      policyVersion: "m04-approval/0",
      idempotencyKey: idemKey("wf04", "stpol", 1),
    });
    const stale = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(stale.blocked).toContainEqual({ id: staleId, code: "POLICY_STALE" });
  });

  it("blocks execution when an approver grant is revoked and when the sealed digest no longer matches", async () => {
    const revokedSeed = await seedArticle({
      slug: "wf04-approver-revoked",
      author,
    });
    const revokedSchedule = await insertScheduleRaw({
      ...revokedSeed,
      runAt: new Date(BASE.getTime() + 60_000),
      requester: adminRequester,
      idempotencyKey: idemKey("wf04", "apprev", 1),
    });
    await sqlAsOwner(
      `UPDATE private_core.role_grants SET revoked_at = now(), updated_at = now()
        WHERE id = $1`,
      [adminApprover.grantId],
    );
    const revoked = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(revoked.blocked).toContainEqual({
      id: revokedSchedule,
      code: "APPROVAL_INCOMPLETE",
    });

    const staleSeed = await seedArticle({
      slug: "wf04-stale-digest",
      author,
      approvers: [adminSecond],
    });
    const staleSchedule = await insertScheduleRaw({
      ...staleSeed,
      runAt: new Date(BASE.getTime() + 60_000),
      requester: adminRequester,
      idempotencyKey: idemKey("wf04", "stdig", 1),
    });
    // Simulate out-of-band tampering with the sealed digest (the DB
    // immutability trigger blocks ordinary updates).
    const client = await migratorPool.connect();
    try {
      await client.query("SET ROLE core_owner");
      await client.query(
        "ALTER TABLE private_core.article_revisions DISABLE TRIGGER USER",
      );
      try {
        await client.query(
          "UPDATE private_core.article_revisions SET sealed_digest = repeat('0', 64) WHERE id = $1",
          [staleSeed.revisionId],
        );
      } finally {
        await client.query(
          "ALTER TABLE private_core.article_revisions ENABLE TRIGGER USER",
        );
      }
      await client.query("RESET ROLE");
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }
    const stale = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(stale.blocked).toContainEqual({
      id: staleSchedule,
      code: "APPROVAL_INELIGIBLE",
    });
  });

  it("retries a transient worker failure with bounded attempts and then executes", async () => {
    const seeded = await seedArticle({ slug: "wf04-retry", author });
    const created = await createSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      {
        revisionId: seeded.revisionId,
        runAt: new Date(BASE.getTime() + 60_000),
        idempotencyKey: idemKey("wf04", "retry", 1),
      },
      { mediaTaxonomy: allowMedia },
    );

    let failNext = true;
    const flakyGate: MediaTaxonomyGate = async () => {
      if (failNext) {
        failNext = false;
        throw new Error("synthetic transient media adapter failure");
      }
      return { ok: true };
    };

    const first = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: flakyGate },
    );
    expect(first.retried).toContainEqual({
      id: created.schedule.id,
      code: "RETRYABLE_ERROR",
    });
    const afterRetry = await readSchedule(created.schedule.id);
    expect(afterRetry.state).toBe("active");
    expect(afterRetry.attemptCount).toBe(1);
    expect(afterRetry.leaseOwner).toBeNull();

    const second = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 180_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: flakyGate },
    );
    expect(second.executed).toContain(created.schedule.id);
    const final = await readSchedule(created.schedule.id);
    expect(final.state).toBe("executed");
    expect(final.attemptCount).toBe(2);
  });

  it("rolls back a stale leased execution instead of committing a lost lease", async () => {
    const seeded = await seedArticle({ slug: "wf04-lost-lease", author });
    const scheduleId = await insertScheduleRaw({
      ...seeded,
      runAt: new Date(BASE.getTime() + 60_000),
      requester: adminRequester,
      idempotencyKey: idemKey("wf04", "lost", 1),
    });
    await sqlAsOwner(
      `UPDATE private_core.publication_schedules
          SET lease_owner = 'worker_publisher:winner',
              lease_expires_at = $2,
              attempt_count = 1
        WHERE id = $1`,
      [scheduleId, new Date(BASE.getTime() + 300_000)],
    );

    const stale = await executeLeasedSchedule(
      workerDb,
      scheduleId,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:stale",
      { mediaTaxonomy: allowMedia },
    );
    expect(stale).toEqual({ outcome: "skipped" });
    expect(await countPublicationEvents(seeded.articleId)).toBe(0);
    const row = await readSchedule(scheduleId);
    expect(row.state).toBe("active");
    expect(row.leaseOwner).toBe("worker_publisher:winner");

    const [article] = await sqlAsOwner<{
      publication_state: string;
      published_revision_id: string | null;
    }>(
      "SELECT publication_state, published_revision_id FROM private_core.articles WHERE id = $1",
      [seeded.articleId],
    );
    expect(article?.publication_state).toBe("draft");
    expect(article?.published_revision_id).toBeNull();
  });

  it("serializes an expired-lease takeover behind the schedule row lock so exactly one publisher commits", async () => {
    const seeded = await seedArticle({ slug: "wf04-lease-takeover", author });
    const scheduleId = await insertScheduleRaw({
      ...seeded,
      runAt: new Date(BASE.getTime() + 60_000),
      requester: adminRequester,
      idempotencyKey: idemKey("wf04", "take", 1),
    });
    await sqlAsOwner(
      `UPDATE private_core.publication_schedules
          SET lease_owner = 'worker_publisher:exec',
              lease_expires_at = $2,
              attempt_count = 1
        WHERE id = $1`,
      [scheduleId, new Date(BASE.getTime() + 300_000)],
    );

    let releaseGate!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const pauseGate: MediaTaxonomyGate = async () => {
      signalStarted();
      await released;
      return { ok: true };
    };

    const execution = executeLeasedSchedule(
      workerDb,
      scheduleId,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:exec",
      { mediaTaxonomy: pauseGate },
    );
    await started;

    // A second identity attempts an expired-lease takeover while execution
    // holds the row lock. It must block and time out, not steal the lease.
    const thief = await workerPool.connect();
    let takeoverCode: string | undefined;
    try {
      await thief.query("BEGIN");
      await thief.query("SET LOCAL lock_timeout = '250ms'");
      await thief.query(
        `UPDATE private_core.publication_schedules
            SET lease_owner = 'worker_publisher:thief',
                lease_expires_at = now() + interval '5 minutes'
          WHERE id = $1`,
        [scheduleId],
      );
      await thief.query("COMMIT");
      takeoverCode = "committed";
    } catch (error) {
      takeoverCode = (error as { code?: string }).code;
      await thief.query("ROLLBACK").catch(() => undefined);
    } finally {
      thief.release();
    }
    expect(takeoverCode).toBe("55P03");

    releaseGate();
    await expect(execution).resolves.toEqual({ outcome: "executed" });
    expect(await countPublicationEvents(seeded.articleId)).toBe(1);
    const row = await readSchedule(scheduleId);
    expect(row.state).toBe("executed");
    expect(row.leaseOwner).toBeNull();
  });

  it("stops retrying at the attempt limit and marks the schedule failed", async () => {
    const seeded = await seedArticle({ slug: "wf04-max-attempts", author });
    const scheduleId = await insertScheduleRaw({
      ...seeded,
      runAt: new Date(BASE.getTime() + 60_000),
      requester: adminRequester,
      idempotencyKey: idemKey("wf04", "maxatt", 1),
    });
    await sqlAsOwner(
      "UPDATE private_core.publication_schedules SET attempt_count = 4 WHERE id = $1",
      [scheduleId],
    );
    const failing: MediaTaxonomyGate = async () => {
      throw new Error("synthetic persistent adapter failure");
    };
    const result = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: failing },
    );
    expect(result.failed).toContainEqual({
      id: scheduleId,
      code: "RETRYABLE_ERROR",
    });
    const row = await readSchedule(scheduleId);
    expect(row.state).toBe("failed");
    expect(row.attemptCount).toBe(5);
  });

  it("cancels an active schedule with If-Match and never executes it", async () => {
    const seeded = await seedArticle({ slug: "wf04-cancel", author });
    const created = await createSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      {
        revisionId: seeded.revisionId,
        runAt: new Date(BASE.getTime() + 60_000),
        idempotencyKey: idemKey("wf04", "cancel", 1),
      },
      { mediaTaxonomy: allowMedia },
    );
    await expect(
      cancelSchedule(
        cmsDb,
        adminRequester.ctx,
        seeded.articleId,
        created.schedule.id,
        {
          reason: "Superseded by a newer plan",
          expectedVersion: 99,
        },
      ),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const cancelled = await cancelSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      created.schedule.id,
      { reason: "Superseded by a newer plan", expectedVersion: 1 },
    );
    expect(cancelled.state).toBe("cancelled");
    const run = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(run.claimed).toBe(0);
    expect(run.executed).not.toContain(created.schedule.id);
  });

  it("blocks scheduled execution on a stale synthetic projection digest (SEC-16) and audits a redacted integrity event", async () => {
    const seeded = await seedArticle({
      slug: "wf04-projection-integrity",
      author,
    });
    const created = await createSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      {
        revisionId: seeded.revisionId,
        runAt: new Date(BASE.getTime() + 60_000),
        idempotencyKey: idemKey("wf04", "projint", 1),
      },
      { mediaTaxonomy: allowMedia },
    );
    await sqlAsOwner(
      `INSERT INTO private_core.synthetic_projection
         (article_id, revision_id, sealed_digest, payload)
       VALUES ($1, $2, $3, '{}'::jsonb)`,
      [seeded.articleId, seeded.revisionId, "f".repeat(64)],
    );
    const run = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(run.blocked).toContainEqual({
      id: created.schedule.id,
      code: "PROJECTION_INTEGRITY",
    });
    expect((await readSchedule(created.schedule.id)).state).toBe("blocked");

    const [audit] = await sqlAsAudit<{
      action: string;
      outcome: string;
      redacted_diff: Record<string, unknown>;
    }>(
      `SELECT action, outcome, redacted_diff FROM audit.audit_events
        WHERE action = 'projection.integrity' ORDER BY id DESC LIMIT 1`,
    );
    expect(audit).toMatchObject({
      action: "projection.integrity",
      outcome: "error",
    });
    expect(audit?.redacted_diff).toMatchObject({
      code: "PROJECTION_INTEGRITY",
      scheduleId: created.schedule.id,
    });

    const [article] = await sqlAsOwner<{
      publication_state: string;
      published_revision_id: string | null;
    }>(
      "SELECT publication_state, published_revision_id FROM private_core.articles WHERE id = $1",
      [seeded.articleId],
    );
    expect(article?.publication_state).toBe("draft");
    expect(article?.published_revision_id).toBeNull();
  });

  it("freezes immediately, blocks execution, and only unfreezes with independent Owner+Admin approvals for the current epoch", async () => {
    const seeded = await seedArticle({ slug: "wf04-freeze", author });
    const created = await createSchedule(
      cmsDb,
      adminRequester.ctx,
      seeded.articleId,
      {
        revisionId: seeded.revisionId,
        runAt: new Date(BASE.getTime() + 60_000),
        idempotencyKey: idemKey("wf04", "frz", 1),
      },
      { mediaTaxonomy: allowMedia },
    );

    const frozen = await freezeScope(cmsDb, owner.ctx, {
      reason: "Suspected integrity incident",
    });
    expect(frozen).toMatchObject({
      scopeKey: "org",
      frozen: true,
      freezeEpoch: 1,
    });
    expect(await isFrozen(workerDb, ["org"])).toBe(true);

    const run = await runDueSchedules(
      workerDb,
      new Date(BASE.getTime() + 120_000),
      "worker_publisher:wf04",
      { mediaTaxonomy: allowMedia },
    );
    expect(run.blocked).toContainEqual({
      id: created.schedule.id,
      code: "FREEZE_ACTIVE",
    });

    // A repeated freeze is a new epoch, invalidating pending unfreeze approvals.
    const refrozen = await freezeScope(cmsDb, adminRequester.ctx, {
      reason: "Second containment action",
    });
    expect(refrozen.freezeEpoch).toBe(2);

    const partial = await approveUnfreeze(cmsDb, adminApprover.ctx, {});
    expect(partial.unfrozen).toBe(false);
    expect((await getFreezeStatus(cmsDb, "org")).frozen).toBe(true);

    // The same actor cannot satisfy both roles (role switch / replay).
    const sameActor = await approveUnfreeze(cmsDb, adminApprover.ctx, {});
    expect(sameActor.unfrozen).toBe(false);

    const complete = await approveUnfreeze(cmsDb, owner.ctx, {});
    expect(complete.unfrozen).toBe(true);
    expect((await getFreezeStatus(cmsDb, "org")).frozen).toBe(false);
    expect((await getFreezeStatus(cmsDb, "org")).freezeEpoch).toBe(3);
  });

  it("treats a missing org control row as frozen (fail-closed) and lets a scoped Owner/Admin re-freeze to contain", async () => {
    await sqlAsOwner(
      "DELETE FROM private_core.emergency_controls WHERE scope_key = 'org'",
    );
    expect(await isFrozen(workerDb, ["org"])).toBe(true);
    expect(await isFrozen(workerDb, ["not-a-valid-scope"])).toBe(true);

    const seeded = await seedArticle({ slug: "wf04-missing-control", author });
    await expect(
      createSchedule(
        cmsDb,
        adminRequester.ctx,
        seeded.articleId,
        {
          revisionId: seeded.revisionId,
          runAt: new Date(BASE.getTime() + 60_000),
          idempotencyKey: idemKey("wf04", "miss", 1),
        },
        { mediaTaxonomy: allowMedia },
      ),
    ).rejects.toMatchObject({ code: "FREEZE_ACTIVE" });

    const frozen = await freezeScope(cmsDb, owner.ctx, {
      reason: "Recreate after missing control",
    });
    expect(frozen).toMatchObject({
      frozen: true,
      freezeEpoch: 1,
      initialized: true,
    });
  });

  it("denies Staff freeze and cross-desk Admin freeze authority", async () => {
    await expect(
      freezeScope(cmsDb, author.ctx, { reason: "staff cannot freeze" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // Root org containment requires an org-scoped or Owner grant.
    await expect(
      freezeScope(cmsDb, adminSecond.ctx, {
        reason: "desk admin cannot freeze org",
      }),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED" });

    await expect(
      freezeScope(cmsDb, adminSecond.ctx, {
        scopeKey: "desk:other",
        reason: "cross desk",
      }),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED" });

    const desk = await freezeScope(cmsDb, adminSecond.ctx, {
      scopeKey: "desk:bangli",
      reason: "desk containment",
    });
    expect(desk).toMatchObject({
      scopeKey: "desk:bangli",
      frozen: true,
      freezeEpoch: 1,
    });
  });

  it("enforces worker_publisher lease-column-only writes and trigger-maintained updated_at", async () => {
    const seeded = await seedArticle({ slug: "wf04-privileges", author });
    const scheduleId = await insertScheduleRaw({
      ...seeded,
      runAt: new Date(BASE.getTime() + 60_000),
      requester: adminRequester,
      idempotencyKey: idemKey("wf04", "priv", 1),
    });
    const before = await sqlAsOwner<{ updated_at: Date }>(
      "SELECT updated_at FROM private_core.publication_schedules WHERE id = $1",
      [scheduleId],
    );

    const client = await workerPool.connect();
    try {
      await client.query(
        `UPDATE private_core.publication_schedules
            SET state = 'active', lease_owner = 'worker_publisher:test',
                lease_expires_at = now() + interval '1 minute',
                attempt_count = attempt_count + 1, last_error = NULL
          WHERE id = $1`,
        [scheduleId],
      );
      const after = await client.query(
        "SELECT updated_at FROM private_core.publication_schedules WHERE id = $1",
        [scheduleId],
      );
      expect(
        new Date(after.rows[0].updated_at).getTime(),
      ).toBeGreaterThanOrEqual(new Date(before[0]!.updated_at).getTime());

      await expect(
        client.query(
          "UPDATE private_core.publication_schedules SET sealed_digest = repeat('1', 64) WHERE id = $1",
          [scheduleId],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        client.query(
          "INSERT INTO private_core.publication_schedules (article_id, revision_id, sealed_digest, requester_user_id, grant_id, policy_version, run_at, idempotency_key) VALUES ($1,$2,$3,$4,$5,'x',now(),'nope')",
          [
            seeded.articleId,
            seeded.revisionId,
            seeded.digest,
            adminRequester.userId,
            adminRequester.grantId,
          ],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        client.query(
          "DELETE FROM private_core.publication_schedules WHERE id = $1",
          [scheduleId],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      client.release();
    }
  });

  it("lets a fresh desk scope freeze without requiring a pre-created row, and a revoke of a desk grant removes unfreeze authority", async () => {
    const desk = await freezeScope(cmsDb, adminSecond.ctx, {
      scopeKey: "desk:bangli",
      reason: "desk freeze",
    });
    expect(desk.freezeEpoch).toBe(1);
    // org stays clear; only the desk scope blocks.
    expect(await isFrozen(workerDb, ["org"])).toBe(false);
    expect(await isFrozen(workerDb, ["org", "desk:bangli"])).toBe(true);

    const partial = await approveUnfreeze(cmsDb, adminSecond.ctx, {
      scopeKey: "desk:bangli",
    });
    expect(partial.unfrozen).toBe(false);
    await sqlAsOwner(
      `UPDATE private_core.role_grants SET revoked_at = now(), updated_at = now()
        WHERE id = $1`,
      [adminSecond.grantId],
    );
    const result = await approveUnfreeze(cmsDb, owner.ctx, {
      scopeKey: "desk:bangli",
    });
    // Admin approval no longer has a live scoped grant, so quorum is not met.
    expect(result.unfrozen).toBe(false);
    expect((await getFreezeStatus(cmsDb, "desk:bangli")).frozen).toBe(true);
  });
});
