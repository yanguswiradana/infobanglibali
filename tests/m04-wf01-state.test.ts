import { randomUUID } from "node:crypto";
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
  applyM06ClassificationMigration,
  applyM06SealMigration,
  applyM06TaxonomyMigration,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  createM01AuthService,
  createWorkflowReviewsService,
  listLiveAssigneeUserIdsForArticle,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";

const DESK = "desk:berita";

function docText(text: string) {
  return {
    version: 1,
    blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
  };
}

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let authService: M01AuthService;

let adminCtx: AuthenticatedContext;
let authorCtx: AuthenticatedContext;
let otherCtx: AuthenticatedContext;
let adminUserId: string;
let authorUserId: string;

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

async function resetWorkflowTables() {
  await withCoreOwner(async (client) => {
    await client.query(`
      DO $$
      DECLARE
        target text;
      BEGIN
        FOREACH target IN ARRAY ARRAY[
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
  scopeKey: string;
}): Promise<{
  userId: string;
  grantId: string;
  sessionId: string;
  ctx: AuthenticatedContext;
}> {
  return withCoreOwner(async (client) => {
    const user = await client.query(
      `INSERT INTO private_core.users (name, email, status, account_tier, switch_eligible, two_factor_enabled)
       VALUES ($1, $2, 'active', $3, false, true)
       RETURNING id`,
      [input.name, input.email, input.accountTier],
    );
    const userId = user.rows[0].id as string;
    const grant = await client.query(
      `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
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
    const sessionId = session.rows[0].id as string;
    const now = new Date();
    return {
      userId,
      grantId,
      sessionId,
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
          id: sessionId,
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
      },
    };
  });
}

async function articleRow(articleId: string) {
  const result = await cmsPool.query(
    `SELECT id, working_revision_id, version, publication_state, published_revision_id
       FROM private_core.articles WHERE id = $1`,
    [articleId],
  );
  return result.rows[0];
}

async function workflowRow(revisionId: string) {
  const result = await cmsPool.query(
    `SELECT review_state, version, policy_version
       FROM private_core.revision_workflow WHERE revision_id = $1`,
    [revisionId],
  );
  return result.rows[0];
}

async function auditEvents(targetId: string, action: string) {
  const result = await cmsPool.query(
    `SELECT actor_user_id, actor_active_grant_id, outcome, redacted_diff
       FROM audit.audit_events
      WHERE target_id = $1 AND action = $2
      ORDER BY created_at DESC`,
    [targetId, action],
  );
  return result.rows;
}

async function createArticle(ctx: AuthenticatedContext, slug: string) {
  return authService.createArticle(ctx, {
    slug,
    deskScopeKey: DESK,
    title: `Artikel ${slug}`,
  });
}

describe("M04 WF-01 revision workflow state machine", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M04 tests through scripts/with-local-env.mjs m01-test.",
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
    // Full chain for order-independence on a fresh database.
    await applyM04ApprovalMigration(migratorPool);
    await applyM04SchedulesFreezeMigration(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    // Batch 2: the service serializes v3 manifest columns on every
    // revision insert, so 011-014 must precede any service call.
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);
    await resetWorkflowTables();

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;

    authService = createM01AuthService({
      db,
      auth: {} as CmsAuth,
      secret: "m04-wf01-test-secret-value",
      secureCookies: false,
      listAssignmentsForArticle: (articleId) =>
        listLiveAssigneeUserIdsForArticle(db, articleId),
    });

    const admin = await seedUser({
      email: "wf01-admin@infobanglibali.test",
      name: "Admin WF01",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    const author = await seedUser({
      email: "wf01-author@infobanglibali.test",
      name: "Author WF01",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    const other = await seedUser({
      email: "wf01-other@infobanglibali.test",
      name: "Other WF01",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    // Own-scope keys are the actor ids; fix them after the user ids exist.
    await withCoreOwner(async (client) => {
      await client.query(
        "UPDATE private_core.role_grants SET scope_key = $2 WHERE id = $1",
        [author.grantId, author.userId],
      );
      await client.query(
        "UPDATE private_core.role_grants SET scope_key = $2 WHERE id = $1",
        [other.grantId, other.userId],
      );
    });
    adminCtx = admin.ctx;
    authorCtx = author.ctx;
    otherCtx = other.ctx;
    adminUserId = admin.userId;
    authorUserId = author.userId;
  }, 120_000);

  afterAll(async () => {
    try {
      await resetWorkflowTables();
    } catch {
      // Teardown must not mask the real test failure.
    } finally {
      await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
    }
  }, 120_000);

  it("DRAFT -> IN_REVIEW is the only submission transition and records actor/grant/revision/policy", async () => {
    const article = await createArticle(authorCtx, "wf01-submit");
    expect(article.workingRevisionId).toBeTruthy();
    const reviews = createWorkflowReviewsService({ db });

    const submitted = await reviews.submitForReview(authorCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
      note: "Silakan ditinjau.",
    });
    expect(submitted.reviewState).toBe("in_review");
    expect(submitted.workflowVersion).toBe(2);
    expect(submitted.articleVersion).toBe(article.version);

    const row = await workflowRow(article.workingRevisionId!);
    expect(row.review_state).toBe("in_review");
    expect(row.policy_version).toBe("m04-workflow/1");

    const events = await auditEvents(article.id, "article.review.submit");
    expect(events).toHaveLength(1);
    expect(events[0].actor_user_id).toBe(authorUserId);
    expect(events[0].actor_active_grant_id).toBe(authorCtx.activeGrant.id);
    expect(events[0].outcome).toBe("allowed");
    expect(events[0].redacted_diff).toMatchObject({
      revisionId: article.workingRevisionId,
      policyVersion: "m04-workflow/1",
      fromState: "draft",
      toState: "in_review",
    });

    await expect(
      reviews.submitForReview(authorCtx, article.id, {
        expectedVersion: article.version,
        revisionId: article.workingRevisionId!,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REVIEW_TRANSITION", status: 409 });
  });

  it("IN_REVIEW -> CHANGES_REQUESTED requires an admin grant and a reason", async () => {
    const article = await createArticle(authorCtx, "wf01-changes");
    const reviews = createWorkflowReviewsService({ db });
    await reviews.submitForReview(authorCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
    });

    await expect(
      reviews.requestChanges(authorCtx, article.id, {
        expectedVersion: article.version,
        revisionId: article.workingRevisionId!,
        reason: "Staff cannot review.",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", status: 403 });

    await expect(
      reviews.requestChanges(adminCtx, article.id, {
        expectedVersion: article.version,
        revisionId: article.workingRevisionId!,
      }),
    ).rejects.toMatchObject({ code: "REASON_REQUIRED", status: 422 });

    const changed = await reviews.requestChanges(adminCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
      reason: "Perbaiki paragraf pembuka.",
    });
    expect(changed.reviewState).toBe("changes_requested");
    expect(changed.workflowVersion).toBe(3);

    const row = await workflowRow(article.workingRevisionId!);
    expect(row.review_state).toBe("changes_requested");

    const events = await auditEvents(
      article.id,
      "article.review.changes_requested",
    );
    expect(events).toHaveLength(1);
    expect(events[0].actor_user_id).toBe(adminUserId);
    expect(events[0].redacted_diff).toMatchObject({
      revisionId: article.workingRevisionId,
      policyVersion: "m04-workflow/1",
      reason: "Perbaiki paragraf pembuka.",
      fromState: "in_review",
      toState: "changes_requested",
    });
  });

  it("an edit creates a new immutable DRAFT revision and stales the reviewed revision", async () => {
    const article = await createArticle(authorCtx, "wf01-resubmit");
    const reviews = createWorkflowReviewsService({ db });
    const originalRevisionId = article.workingRevisionId!;

    await reviews.submitForReview(authorCtx, article.id, {
      expectedVersion: article.version,
      revisionId: originalRevisionId,
    });
    await reviews.requestChanges(adminCtx, article.id, {
      expectedVersion: article.version,
      revisionId: originalRevisionId,
      reason: "Ganti judul.",
    });

    const before = await articleRow(article.id);
    const beforeVersion = Number(before.version);
    const saved = await authService.saveRevision(authorCtx, article.id, {
      expectedVersion: beforeVersion,
      baseRevisionId: originalRevisionId,
      content: docText("Isi revisi baru."),
      metadata: { title: "Judul revisi baru" },
    });
    expect(saved.noop).toBe(false);
    expect(saved.id).not.toBe(originalRevisionId);
    expect(saved.reviewState).toBe("draft");

    const after = await articleRow(article.id);
    expect(after.working_revision_id).toBe(saved.id);
    expect(Number(after.version)).toBe(beforeVersion + 1);
    expect(after.publication_state).toBe("draft");
    expect(after.published_revision_id).toBeNull();

    const newWorkflow = await workflowRow(saved.id);
    expect(newWorkflow.review_state).toBe("draft");
    const oldWorkflow = await workflowRow(originalRevisionId);
    expect(oldWorkflow.review_state).toBe("changes_requested");

    // A submission against the old exact revision is stale; the new revision
    // is the only valid resubmission target.
    await expect(
      reviews.submitForReview(authorCtx, article.id, {
        expectedVersion: Number(after.version),
        revisionId: originalRevisionId,
      }),
    ).rejects.toMatchObject({ code: "STALE_REVISION", status: 409 });

    const resubmitted = await reviews.submitForReview(authorCtx, article.id, {
      expectedVersion: Number(after.version),
      revisionId: saved.id,
    });
    expect(resubmitted.reviewState).toBe("in_review");
  });

  it("IN_REVIEW -> REJECTED is terminal and records the rejection reason", async () => {
    const article = await createArticle(authorCtx, "wf01-reject");
    const reviews = createWorkflowReviewsService({ db });
    await reviews.submitForReview(authorCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
    });

    const rejected = await reviews.rejectReview(adminCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
      reason: "Topik tidak sesuai.",
    });
    expect(rejected.reviewState).toBe("rejected");

    const events = await auditEvents(article.id, "article.review.rejected");
    expect(events).toHaveLength(1);
    expect(events[0].redacted_diff).toMatchObject({
      reason: "Topik tidak sesuai.",
      toState: "rejected",
    });

    await expect(
      reviews.requestChanges(adminCtx, article.id, {
        expectedVersion: article.version,
        revisionId: article.workingRevisionId!,
        reason: "Tidak bisa setelah ditolak.",
      }),
    ).rejects.toMatchObject({ code: "INVALID_REVIEW_TRANSITION", status: 409 });
  });

  it("rejects stale optimistic article/workflow versions", async () => {
    const article = await createArticle(authorCtx, "wf01-optimistic");
    const reviews = createWorkflowReviewsService({ db });
    await expect(
      reviews.submitForReview(otherCtx, article.id, {
        expectedVersion: article.version,
        revisionId: article.workingRevisionId!,
      }),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED", status: 403 });

    await expect(
      reviews.submitForReview(authorCtx, article.id, {
        expectedVersion: article.version + 5,
        revisionId: article.workingRevisionId!,
      }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT", status: 409 });

    await reviews.submitForReview(authorCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
    });
    await expect(
      reviews.requestChanges(adminCtx, article.id, {
        expectedVersion: article.version,
        revisionId: article.workingRevisionId!,
        reason: "Versi workflow usang.",
        expectedWorkflowVersion: 1,
      }),
    ).rejects.toMatchObject({
      code: "WORKFLOW_VERSION_CONFLICT",
      status: 409,
    });
  });

  it("records feedback without leaving review and exposes the scoped review queue", async () => {
    const article = await createArticle(authorCtx, "wf01-feedback");
    const service = createWorkflowReviewsService({ db });
    await service.submitForReview(authorCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
      note: "Mohon dicek.",
    });

    const feedback = await service.submitFeedback(adminCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
      body: "Catatan: tambahkan sumber.",
    });
    expect(feedback.reviewState).toBe("in_review");

    const reviewRows = await cmsPool.query(
      `SELECT decision, body FROM private_core.reviews
        WHERE article_id = $1 ORDER BY created_at ASC`,
      [article.id],
    );
    expect(reviewRows.rows.map((row) => row.decision)).toEqual([
      "submitted",
      "commented",
    ]);
    expect(reviewRows.rows[1]?.body).toBe("Catatan: tambahkan sumber.");

    const history = await service.listReviews(adminCtx, article.id);
    expect(history.map((item) => item.decision)).toContain("commented");

    const queue = await service.listReviewQueue(adminCtx);
    const queueItem = queue.find((item) => item.articleId === article.id);
    expect(queueItem?.reviewState).toBe("in_review");
    expect(queueItem?.revisionId).toBe(article.workingRevisionId);
  });

  it("keeps revision review state separate from publication state", async () => {
    const article = await createArticle(authorCtx, "wf01-separation");
    const reviews = createWorkflowReviewsService({ db });
    await reviews.submitForReview(authorCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
    });
    await reviews.requestChanges(adminCtx, article.id, {
      expectedVersion: article.version,
      revisionId: article.workingRevisionId!,
      reason: "Revisi.",
    });
    const row = await articleRow(article.id);
    expect(row.publication_state).toBe("draft");
    expect(row.published_revision_id).toBeNull();
    expect((await workflowRow(article.workingRevisionId!)).review_state).toBe(
      "changes_requested",
    );
  });
});
