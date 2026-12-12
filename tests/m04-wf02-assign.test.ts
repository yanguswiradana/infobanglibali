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
  createWorkflowAssignmentsService,
  listLiveAssigneeUserIdsForArticle,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";

const DESK = "desk:berita";
const OTHER_DESK = "desk:lainnya";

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

let orgAdminCtx: AuthenticatedContext;
let deskAdminCtx: AuthenticatedContext;
let otherDeskAdminCtx: AuthenticatedContext;
let ownerCtx: AuthenticatedContext;
let assigneeCtx: AuthenticatedContext;
let otherStaffCtx: AuthenticatedContext;
let deskStaffCtx: AuthenticatedContext;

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
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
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

describe("M04 WF-02 real assignment persistence and scoped access", () => {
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
      secret: "m04-wf02-test-secret-value",
      secureCookies: false,
      listAssignmentsForArticle: (articleId) =>
        listLiveAssigneeUserIdsForArticle(db, articleId),
    });

    const orgAdmin = await seedUser({
      email: "wf02-orgadmin@infobanglibali.test",
      name: "Org Admin WF02",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    const deskAdmin = await seedUser({
      email: "wf02-deskadmin@infobanglibali.test",
      name: "Desk Admin WF02",
      accountTier: "admin",
      role: "admin",
      scopeType: "desk",
      scopeKey: DESK,
    });
    const otherDeskAdmin = await seedUser({
      email: "wf02-otherdesk@infobanglibali.test",
      name: "Other Desk Admin WF02",
      accountTier: "admin",
      role: "admin",
      scopeType: "desk",
      scopeKey: OTHER_DESK,
    });
    const owner = await seedUser({
      email: "wf02-owner@infobanglibali.test",
      name: "Owner Staff WF02",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    const assignee = await seedUser({
      email: "wf02-assignee@infobanglibali.test",
      name: "Assignee WF02",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    const otherStaff = await seedUser({
      email: "wf02-otherstaff@infobanglibali.test",
      name: "Other Staff WF02",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "pending",
    });
    const deskStaff = await seedUser({
      email: "wf02-deskstaff@infobanglibali.test",
      name: "Desk Staff WF02",
      accountTier: "staff",
      role: "staff",
      scopeType: "desk",
      scopeKey: DESK,
    });
    await withCoreOwner(async (client) => {
      for (const seed of [owner, assignee, otherStaff]) {
        await client.query(
          "UPDATE private_core.role_grants SET scope_key = $2 WHERE id = $1",
          [seed.grantId, seed.userId],
        );
      }
    });

    orgAdminCtx = orgAdmin.ctx;
    deskAdminCtx = deskAdmin.ctx;
    otherDeskAdminCtx = otherDeskAdmin.ctx;
    ownerCtx = owner.ctx;
    assigneeCtx = assignee.ctx;
    otherStaffCtx = otherStaff.ctx;
    deskStaffCtx = deskStaff.ctx;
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

  it("persists an admin-scoped assignment with all required fields and audit", async () => {
    const article = await createArticle(ownerCtx, "wf02-assign");
    const service = createWorkflowAssignmentsService({ db });
    const deadline = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);

    await expect(
      service.assign(assigneeCtx, article.id, {
        expectedVersion: article.version,
        assigneeUserId: assigneeCtx.actor.id,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", status: 403 });

    await expect(
      service.assign(otherDeskAdminCtx, article.id, {
        expectedVersion: article.version,
        assigneeUserId: assigneeCtx.actor.id,
      }),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED", status: 403 });

    const assignment = await service.assign(orgAdminCtx, article.id, {
      expectedVersion: article.version,
      assigneeUserId: assigneeCtx.actor.id,
      deadline: deadline.toISOString(),
      priority: "high",
      brief: "Lengkapi wawancara dan foto.",
    });

    expect(assignment.articleId).toBe(article.id);
    expect(assignment.assigneeUserId).toBe(assigneeCtx.actor.id);
    expect(assignment.assignerUserId).toBe(orgAdminCtx.actor.id);
    expect(assignment.deadline).toBe(deadline.toISOString());
    expect(assignment.priority).toBe("high");
    expect(assignment.state).toBe("open");
    expect(assignment.brief).toBe("Lengkapi wawancara dan foto.");
    expect(assignment.version).toBe(1);

    const events = await auditEvents(
      assignment.id,
      "article.assignment.create",
    );
    expect(events).toHaveLength(1);
    expect(events[0].actor_user_id).toBe(orgAdminCtx.actor.id);
    expect(events[0].actor_active_grant_id).toBe(orgAdminCtx.activeGrant.id);
    expect(events[0].redacted_diff).toMatchObject({
      articleId: article.id,
      assigneeUserId: assigneeCtx.actor.id,
      policyVersion: "m04-workflow/1",
      grantId: orgAdminCtx.activeGrant.id,
    });

    const row = await articleRow(article.id);
    expect(row.publication_state).toBe("draft");
    expect(row.published_revision_id).toBeNull();
  });

  it("lists article assignments and the board only within actor scope", async () => {
    const article = await createArticle(ownerCtx, "wf02-board");
    const service = createWorkflowAssignmentsService({ db });
    const deadline = new Date(
      Date.now() + 2 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const assignment = await service.assign(deskAdminCtx, article.id, {
      expectedVersion: article.version,
      assigneeUserId: assigneeCtx.actor.id,
      deadline,
      priority: "urgent",
      brief: "Board scope test.",
    });

    const asAdmin = await service.listAssignmentsForArticle(
      orgAdminCtx,
      article.id,
    );
    expect(asAdmin.map((item) => item.id)).toContain(assignment.id);

    const asAssignee = await service.listAssignmentsForArticle(
      assigneeCtx,
      article.id,
    );
    expect(asAssignee.map((item) => item.id)).toContain(assignment.id);

    await expect(
      service.listAssignmentsForArticle(otherStaffCtx, article.id),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED", status: 403 });

    const liveIds = await listLiveAssigneeUserIdsForArticle(db, article.id);
    expect(liveIds).toContain(assigneeCtx.actor.id);

    const adminBoard = await service.listAssignmentBoard(orgAdminCtx, {
      state: "open",
    });
    expect(adminBoard.map((item) => item.id)).toContain(assignment.id);
    expect(adminBoard[0]?.articleSlug).toBe("wf02-board");

    const deskBoard = await service.listAssignmentBoard(deskAdminCtx, {
      state: "open",
    });
    expect(deskBoard.map((item) => item.id)).toContain(assignment.id);

    const otherDeskBoard = await service.listAssignmentBoard(
      otherDeskAdminCtx,
      { state: "open" },
    );
    expect(otherDeskBoard).toHaveLength(0);

    const staffBoard = await service.listAssignmentBoard(assigneeCtx, {
      state: "open",
    });
    expect(staffBoard.map((item) => item.id)).toContain(assignment.id);

    const otherStaffBoard = await service.listAssignmentBoard(otherStaffCtx, {
      state: "open",
    });
    expect(otherStaffBoard).toHaveLength(0);

    const futureOnly = await service.listAssignmentBoard(orgAdminCtx, {
      state: "open",
      from: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString(),
    });
    expect(futureOnly).toHaveLength(0);
  });

  it("revokes access on removal and writes the required revocation audit", async () => {
    const article = await createArticle(ownerCtx, "wf02-revoke");
    const service = createWorkflowAssignmentsService({ db });
    const assignment = await service.assign(orgAdminCtx, article.id, {
      expectedVersion: article.version,
      assigneeUserId: assigneeCtx.actor.id,
      brief: "Akan dicabut.",
    });

    await expect(
      service.revokeAssignment(orgAdminCtx, assignment.id, {
        expectedVersion: assignment.version + 9,
        reason: "Versi usang.",
      }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT", status: 409 });

    const revoked = await service.revokeAssignment(orgAdminCtx, assignment.id, {
      expectedVersion: assignment.version,
      reason: "Dipindahkan ke penulis lain.",
    });
    expect(revoked.state).toBe("revoked");
    expect(revoked.version).toBe(assignment.version + 1);

    const events = await auditEvents(
      assignment.id,
      "article.assignment.revoke",
    );
    expect(events).toHaveLength(1);
    expect(events[0].actor_user_id).toBe(orgAdminCtx.actor.id);
    expect(events[0].actor_active_grant_id).toBe(orgAdminCtx.activeGrant.id);
    expect(events[0].outcome).toBe("allowed");
    expect(events[0].redacted_diff).toMatchObject({
      reason: "Dipindahkan ke penulis lain.",
      assigneeUserId: assigneeCtx.actor.id,
      policyVersion: "m04-workflow/1",
      grantId: orgAdminCtx.activeGrant.id,
    });

    const liveIds = await listLiveAssigneeUserIdsForArticle(db, article.id);
    expect(liveIds).not.toContain(assigneeCtx.actor.id);

    await expect(
      service.getAssignment(assigneeCtx, assignment.id),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED", status: 403 });

    // The article owner keeps access through the independent owner relation.
    const ownerView = await service.getAssignment(ownerCtx, assignment.id);
    expect(ownerView.state).toBe("revoked");
  });

  it("revalidates the assignee's grant on every access", async () => {
    const article = await createArticle(ownerCtx, "wf02-grant-recheck");
    const service = createWorkflowAssignmentsService({ db });
    await service.assign(orgAdminCtx, article.id, {
      expectedVersion: article.version,
      assigneeUserId: otherStaffCtx.actor.id,
    });

    await withCoreOwner(async (client) => {
      await client.query(
        "UPDATE private_core.role_grants SET revoked_at = now() WHERE id = $1",
        [otherStaffCtx.activeGrant.id],
      );
    });

    await expect(
      service.listAssignmentsForArticle(otherStaffCtx, article.id),
    ).rejects.toMatchObject({ code: "GRANT_REVOKED", status: 403 });

    const liveIds = await listLiveAssigneeUserIdsForArticle(db, article.id);
    expect(liveIds).not.toContain(otherStaffCtx.actor.id);
  });

  it("completes a task without ever publishing the article", async () => {
    const article = await createArticle(ownerCtx, "wf02-complete");
    const service = createWorkflowAssignmentsService({ db });
    const assignment = await service.assign(orgAdminCtx, article.id, {
      expectedVersion: article.version,
      assigneeUserId: assigneeCtx.actor.id,
    });

    const completed = await service.completeAssignment(
      assigneeCtx,
      assignment.id,
      {
        expectedVersion: assignment.version,
        reason: "Tugas selesai.",
      },
    );
    expect(completed.state).toBe("done");

    const events = await auditEvents(
      assignment.id,
      "article.assignment.complete",
    );
    expect(events).toHaveLength(1);

    const row = await articleRow(article.id);
    expect(row.publication_state).toBe("draft");
    expect(row.published_revision_id).toBeNull();
  });

  it("uses the real assignment seam for staff article access and edits", async () => {
    const article = await createArticle(ownerCtx, "wf02-seam");
    const service = createWorkflowAssignmentsService({ db });

    // Desk membership alone is not own-or-assigned access.
    await expect(
      authService.getArticle(deskStaffCtx, article.id),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED", status: 403 });

    await service.assign(orgAdminCtx, article.id, {
      expectedVersion: article.version,
      assigneeUserId: deskStaffCtx.actor.id,
      brief: "Assignment unlocks exact access.",
    });

    const visible = await authService.getArticle(deskStaffCtx, article.id);
    expect(visible.id).toBe(article.id);

    const saved = await authService.saveRevision(deskStaffCtx, article.id, {
      expectedVersion: article.version,
      baseRevisionId: article.workingRevisionId!,
      content: docText("Disunting oleh staf yang ditugaskan."),
      metadata: { title: "Artikel wf02-seam revisi" },
    });
    expect(saved.id).not.toBe(article.workingRevisionId);
    expect(saved.reviewState).toBe("draft");
  });

  it("keeps access for a second live assignment after one is removed", async () => {
    const article = await createArticle(ownerCtx, "wf02-multi");
    const service = createWorkflowAssignmentsService({ db });
    const first = await service.assign(orgAdminCtx, article.id, {
      expectedVersion: article.version,
      assigneeUserId: assigneeCtx.actor.id,
      brief: "First.",
    });
    const second = await service.assign(orgAdminCtx, article.id, {
      expectedVersion: article.version,
      assigneeUserId: ownerCtx.actor.id,
      brief: "Second.",
    });

    await service.revokeAssignment(orgAdminCtx, first.id, {
      expectedVersion: first.version,
      reason: "Hanya satu yang dicabut.",
    });

    const liveIds = await listLiveAssigneeUserIdsForArticle(db, article.id);
    expect(liveIds).not.toContain(assigneeCtx.actor.id);
    expect(liveIds).toContain(ownerCtx.actor.id);
    expect((await service.getAssignment(ownerCtx, second.id)).state).toBe(
      "open",
    );
  });
});
