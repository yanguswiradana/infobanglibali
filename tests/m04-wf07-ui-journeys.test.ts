import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
  listLiveAssigneeUserIdsForArticle,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import {
  insertApproval,
  insertGrant,
  insertSealedRevision,
  insertSession,
  insertUser,
  resetWorkflowTables,
  setWorkingRevision,
  withCoreOwner,
} from "./m04-wf-support.js";

import { GET as listArticlesRoute } from "../apps/cms/src/app/api/v1/articles/route.js";
import { GET as getPreviewRoute } from "../apps/cms/src/app/api/v1/articles/[id]/preview/route.js";
import { GET as listRevisionsRoute } from "../apps/cms/src/app/api/v1/articles/[id]/revisions/route.js";
import { GET as getRevisionRoute } from "../apps/cms/src/app/api/v1/articles/[id]/revisions/[revNo]/route.js";
import { GET as diffRoute } from "../apps/cms/src/app/api/v1/articles/[id]/diff/route.js";
import { POST as submitRoute } from "../apps/cms/src/app/api/v1/articles/[id]/submit/route.js";
import {
  GET as listReviewsRoute,
  POST as decideReviewRoute,
} from "../apps/cms/src/app/api/v1/articles/[id]/reviews/route.js";
import {
  GET as getApprovalsRoute,
  POST as recordApprovalRoute,
} from "../apps/cms/src/app/api/v1/articles/[id]/approvals/route.js";
import {
  GET as listArticleAssignmentsRoute,
  POST as assignRoute,
} from "../apps/cms/src/app/api/v1/articles/[id]/assignments/route.js";
import { DELETE as revokeRoute } from "../apps/cms/src/app/api/v1/articles/[id]/assignments/[assignmentId]/route.js";
import { GET as listBoardRoute } from "../apps/cms/src/app/api/v1/assignments/route.js";
import { GET as queueRoute } from "../apps/cms/src/app/api/v1/reviews/queue/route.js";
import {
  GET as listScheduleRoute,
  POST as createScheduleRoute,
} from "../apps/cms/src/app/api/v1/articles/[id]/schedule/route.js";
import { DELETE as cancelScheduleRoute } from "../apps/cms/src/app/api/v1/articles/[id]/schedule/[scheduleId]/route.js";
import {
  GET as freezeStatusRoute,
  POST as freezeRoute,
} from "../apps/cms/src/app/api/v1/system/freeze/route.js";
import { POST as unfreezeRoute } from "../apps/cms/src/app/api/v1/system/freeze/unfreeze/route.js";

const ORIGIN = "http://127.0.0.1:3002";
const DESK = "desk:berita";
const OTHER_DESK = "desk:lainnya";

const hoisted = vi.hoisted(() => ({
  runtime: null as unknown as Record<string, unknown>,
}));

vi.mock("../apps/cms/src/lib/runtime", () => ({
  getCmsRuntime: () => hoisted.runtime,
}));

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let authService: M01AuthService;
const contexts = new Map<string, AuthenticatedContext>();

interface Actor {
  ctx: AuthenticatedContext;
  userId: string;
  grantId: string;
}

let owner: Actor;
let orgAdmin: Actor;
let admin2: Actor;
let deskAdmin: Actor;
let otherDeskAdmin: Actor;
let staff: Actor;
let staff2: Actor;
let staff3: Actor;
let otherStaff: Actor;

async function seedActor(input: {
  email: string;
  name: string;
  tier: "owner" | "admin" | "staff";
  role: "owner" | "admin" | "staff";
  scopeType: "org" | "desk" | "own" | "assigned";
  scopeKey: string;
}): Promise<Actor> {
  const userId = await insertUser(migratorPool, {
    email: input.email,
    name: input.name,
    tier: input.tier,
  });
  const grantId = await insertGrant(migratorPool, {
    userId,
    role: input.role,
    scopeType: input.scopeType,
    scopeKey: input.scopeType === "own" ? userId : input.scopeKey,
  });
  await withCoreOwner(migratorPool, async (client) => {
    await client.query(
      `UPDATE private_core.users
          SET home_grant_id = $2, two_factor_enabled = true,
              switch_eligible = $3
        WHERE id = $1`,
      [userId, grantId, input.tier === "owner"],
    );
  });
  const sessionId = await insertSession(migratorPool, { userId, grantId });
  await withCoreOwner(migratorPool, async (client) => {
    await client.query(
      `UPDATE private_core.sessions
          SET mfa_verified_at = now(), last_activity_at = now()
        WHERE id = $1`,
      [sessionId],
    );
  });

  const now = new Date();
  const ctx: AuthenticatedContext = {
    requestId: `req-${randomUUID()}`,
    actor: {
      id: userId,
      email: input.email,
      name: input.name,
      status: "active",
      accountTier: input.tier,
      switchEligible: input.tier === "owner",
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
      scopeKey: input.scopeType === "own" ? userId : input.scopeKey,
      revokedAt: null,
    },
    now,
  };
  contexts.set(userId, ctx);
  return { ctx, userId, grantId };
}

function request(
  method: string,
  path: string,
  actor: Actor | null,
  body?: unknown,
  headers?: Record<string, string>,
): Request {
  const base: Record<string, string> = {
    ...(headers ?? {}),
  };
  if (actor) base["x-test-actor"] = actor.userId;
  if (method !== "GET") base.origin = ORIGIN;
  if (body !== undefined) base["content-type"] = "application/json";
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: base,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function parse(response: Response | Promise<Response>) {
  const resolved = await response;
  const json = (await resolved.json()) as {
    data?: unknown;
    error?: { code?: string; message?: string };
  };
  return { status: resolved.status, data: json.data, error: json.error };
}

const articleParams = (id: string) => ({ params: Promise.resolve({ id }) });
const revisionParams = (id: string, revNo: string) => ({
  params: Promise.resolve({ id, revNo }),
});
const assignmentParams = (id: string, assignmentId: string) => ({
  params: Promise.resolve({ id, assignmentId }),
});
const scheduleParams = (id: string, scheduleId: string) => ({
  params: Promise.resolve({ id, scheduleId }),
});

interface SeededArticle {
  articleId: string;
  revisionId: string;
  version: number;
  title: string;
}

async function seedArticle(
  creator: Actor,
  slug: string,
  options: {
    deskScopeKey?: string;
    reviewState?: "draft" | "in_review" | "approved";
    riskFlags?: string[];
    text?: string;
  } = {},
): Promise<SeededArticle> {
  const meta = await authService.createArticle(creator.ctx, {
    slug,
    deskScopeKey: options.deskScopeKey ?? DESK,
    title: `Artikel ${slug}`,
  });
  const revision = await insertSealedRevision(migratorPool, {
    articleId: meta.id,
    revisionNo: 2,
    baseRevisionId: meta.workingRevisionId,
    text: options.text ?? `Naskah sintetik untuk ${slug}.`,
    title: `Artikel ${slug}`,
    creatorUserId: creator.userId,
    riskFlags: options.riskFlags ?? [],
    reviewState: options.reviewState ?? "in_review",
  });
  await setWorkingRevision(migratorPool, meta.id, revision.id);
  const refreshed = await authService.getArticle(creator.ctx, meta.id);
  return {
    articleId: meta.id,
    revisionId: revision.id,
    version: refreshed.version,
    title: `Artikel ${slug}`,
  };
}

describe("M04 WF-07 real editorial UI journeys (service + route level)", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error("Run through scripts/with-local-env.mjs m01-test.");
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });
    cmsPool = new Pool({ connectionString: cmsUrl, max: 8 });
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
    await resetWorkflowTables(migratorPool);

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    authService = createM01AuthService({
      db,
      auth: {} as CmsAuth,
      secret: "m04-wf07-ui-secret-value",
      secureCookies: false,
      listAssignmentsForArticle: (articleId) =>
        listLiveAssigneeUserIdsForArticle(db, articleId),
    });

    const fakeAuthService = {
      ...authService,
      requireAuthenticatedSession: async (headers: Headers) => {
        const token = headers.get("x-test-actor");
        const ctx = token ? contexts.get(token) : undefined;
        if (!ctx) {
          throw new Error("Unknown synthetic actor for route journey.");
        }
        return ctx;
      },
    };

    hoisted.runtime = {
      db,
      pool: cmsPool,
      auth: {} as CmsAuth,
      authService: fakeAuthService,
      allowedOrigins: [ORIGIN],
      baseURL: ORIGIN,
      trustProxyHeaders: false,
    };

    owner = await seedActor({
      email: "wf07-owner@infobanglibali.test",
      name: "Owner WF07",
      tier: "owner",
      role: "owner",
      scopeType: "org",
      scopeKey: "org",
    });
    orgAdmin = await seedActor({
      email: "wf07-orgadmin@infobanglibali.test",
      name: "Org Admin WF07",
      tier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    admin2 = await seedActor({
      email: "wf07-admin2@infobanglibali.test",
      name: "Admin Dua WF07",
      tier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    deskAdmin = await seedActor({
      email: "wf07-deskadmin@infobanglibali.test",
      name: "Desk Admin WF07",
      tier: "admin",
      role: "admin",
      scopeType: "desk",
      scopeKey: DESK,
    });
    otherDeskAdmin = await seedActor({
      email: "wf07-otherdesk@infobanglibali.test",
      name: "Admin Desk Lain WF07",
      tier: "admin",
      role: "admin",
      scopeType: "desk",
      scopeKey: OTHER_DESK,
    });
    staff = await seedActor({
      email: "wf07-staff@infobanglibali.test",
      name: "Staf WF07",
      tier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "own",
    });
    staff2 = await seedActor({
      email: "wf07-staff2@infobanglibali.test",
      name: "Staf Dua WF07",
      tier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "own",
    });
    staff3 = await seedActor({
      email: "wf07-staff3@infobanglibali.test",
      name: "Staf Tiga WF07",
      tier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "own",
    });
    otherStaff = await seedActor({
      email: "wf07-otherstaff@infobanglibali.test",
      name: "Staf Desk Lain WF07",
      tier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "own",
    });
  }, 180_000);

  afterAll(async () => {
    try {
      await resetWorkflowTables(migratorPool);
    } catch {
      // Teardown must not mask a real failure.
    } finally {
      await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
    }
  }, 120_000);

  it("staff sees only own/assigned drafts and submits a sealed draft", async () => {
    const seeded = await seedArticle(staff, "wf07-staff-submit", {
      reviewState: "draft",
    });

    const ownList = await parse(
      listArticlesRoute(request("GET", "/api/v1/articles?scope=own", staff)),
    );
    expect(ownList.status).toBe(200);
    const items = (ownList.data as { items: Array<{ id: string }> }).items;
    expect(items.map((item) => item.id)).toContain(seeded.articleId);

    const preview = await parse(
      getPreviewRoute(
        request("GET", `/api/v1/articles/${seeded.articleId}/preview`, staff),
        articleParams(seeded.articleId),
      ),
    );
    expect(preview.status).toBe(200);
    expect((preview.data as { reviewState: string }).reviewState).toBe("draft");

    const submit = await parse(
      submitRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/submit`,
          staff,
          {
            expectedVersion: seeded.version,
            revisionId: seeded.revisionId,
            note: "Siap ditinjau.",
          },
          { "if-match": String(seeded.version) },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(submit.status).toBe(200);
    expect((submit.data as { reviewState: string }).reviewState).toBe(
      "in_review",
    );

    const queue = await parse(
      queueRoute(request("GET", "/api/v1/reviews/queue", orgAdmin)),
    );
    expect(queue.status).toBe(200);
    const queueItems = queue.data as Array<{ articleId: string }>;
    expect(queueItems.map((item) => item.articleId)).toContain(
      seeded.articleId,
    );

    // Staff cannot read the admin review queue (denied state, not a leak).
    const staffQueue = await parse(
      queueRoute(request("GET", "/api/v1/reviews/queue", staff)),
    );
    expect(staffQueue.status).toBe(403);
    expect(staffQueue.data).toBeUndefined();
  });

  it("admin previews/compares exact persisted revisions and sees scoped queue", async () => {
    const seeded = await seedArticle(staff2, "wf07-admin-preview", {
      reviewState: "in_review",
      text: "Revisi pertama untuk perbandingan.",
    });

    const revisions = await parse(
      listRevisionsRoute(
        request(
          "GET",
          `/api/v1/articles/${seeded.articleId}/revisions`,
          deskAdmin,
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(revisions.status).toBe(200);
    const revisionItems = (
      revisions.data as { items: Array<{ revisionNo: number }> }
    ).items;
    expect(revisionItems.map((item) => item.revisionNo)).toEqual([2, 1]);

    const exact = await parse(
      getRevisionRoute(
        request(
          "GET",
          `/api/v1/articles/${seeded.articleId}/revisions/2`,
          deskAdmin,
        ),
        revisionParams(seeded.articleId, "2"),
      ),
    );
    expect(exact.status).toBe(200);
    expect((exact.data as { title: string }).title).toBe(seeded.title);

    const diff = await parse(
      diffRoute(
        request(
          "GET",
          `/api/v1/articles/${seeded.articleId}/diff?from=2&to=2`,
          deskAdmin,
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(diff.status).toBe(200);
    expect((diff.data as { changes: unknown[] }).changes).toEqual([]);

    const deskQueue = await parse(
      queueRoute(request("GET", "/api/v1/reviews/queue", deskAdmin)),
    );
    expect(deskQueue.status).toBe(200);
    expect(
      (deskQueue.data as Array<{ articleId: string }>).map(
        (item) => item.articleId,
      ),
    ).toContain(seeded.articleId);
  });

  it("admin creates and revokes an assignment; staff board reflects live state", async () => {
    const seeded = await seedArticle(staff, "wf07-assign", {
      reviewState: "draft",
    });

    const created = await parse(
      assignRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/assignments`,
          orgAdmin,
          {
            expectedVersion: seeded.version,
            assigneeUserId: staff3.userId,
            priority: "high",
            brief: "Lengkapi liputan.",
            deadline: new Date(Date.now() + 86_400_000).toISOString(),
          },
          { "if-match": String(seeded.version) },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(created.status).toBe(201);
    const assignment = created.data as { id: string; version: number };

    const board = await parse(
      listBoardRoute(request("GET", "/api/v1/assignments?state=open", staff3)),
    );
    expect(board.status).toBe(200);
    expect(
      (board.data as Array<{ id: string }>).map((item) => item.id),
    ).toContain(assignment.id);

    const revoke = await parse(
      revokeRoute(
        request(
          "DELETE",
          `/api/v1/articles/${seeded.articleId}/assignments/${assignment.id}`,
          orgAdmin,
          { expectedVersion: assignment.version, reason: "Dipindahkan." },
          { "if-match": String(assignment.version) },
        ),
        assignmentParams(seeded.articleId, assignment.id),
      ),
    );
    expect(revoke.status).toBe(200);
    expect((revoke.data as { state: string }).state).toBe("revoked");

    const boardAfter = await parse(
      listBoardRoute(request("GET", "/api/v1/assignments?state=open", staff3)),
    );
    expect(
      (boardAfter.data as Array<{ id: string }>).map((item) => item.id),
    ).not.toContain(assignment.id);
  });

  it("independent admin approves the exact revision; stages reflect backend policy", async () => {
    const seeded = await seedArticle(staff2, "wf07-approve-standard", {
      reviewState: "in_review",
    });

    const before = await parse(
      getApprovalsRoute(
        request(
          "GET",
          `/api/v1/articles/${seeded.articleId}/approvals?revisionId=${seeded.revisionId}`,
          orgAdmin,
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(before.status).toBe(200);
    const evaluation = before.data as {
      riskTier: string;
      requiredStages: string[];
      missingStages: string[];
    };
    expect(evaluation.riskTier).toBe("standard");
    expect(evaluation.requiredStages).toEqual(["standard"]);
    expect(evaluation.missingStages).toEqual(["standard"]);

    const approve = await parse(
      recordApprovalRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/approvals`,
          orgAdmin,
          { revisionId: seeded.revisionId, stage: "standard" },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(approve.status).toBe(201);

    const after = await parse(
      getApprovalsRoute(
        request(
          "GET",
          `/api/v1/articles/${seeded.articleId}/approvals?revisionId=${seeded.revisionId}`,
          orgAdmin,
        ),
        articleParams(seeded.articleId),
      ),
    );
    const finalEvaluation = after.data as {
      stageComplete: boolean;
      approvalComplete: boolean;
      reviewState: string;
    };
    expect(finalEvaluation.stageComplete).toBe(true);
    expect(finalEvaluation.approvalComplete).toBe(true);
    expect(finalEvaluation.reviewState).toBe("approved");

    const queue = await parse(
      queueRoute(request("GET", "/api/v1/reviews/queue", orgAdmin)),
    );
    expect(
      (queue.data as Array<{ articleId: string }>).map(
        (item) => item.articleId,
      ),
    ).not.toContain(seeded.articleId);
  });

  it("high-risk needs two distinct approvals and facts verification", async () => {
    const seeded = await seedArticle(staff, "wf07-approve-high", {
      reviewState: "in_review",
      riskFlags: ["high-risk"],
    });

    const first = await parse(
      recordApprovalRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/approvals`,
          orgAdmin,
          { revisionId: seeded.revisionId, stage: "high1" },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(first.status).toBe(201);

    const missingFacts = await parse(
      recordApprovalRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/approvals`,
          admin2,
          { revisionId: seeded.revisionId, stage: "high2" },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(missingFacts.status).toBe(422);
    expect(missingFacts.error?.code).toBe("FACTS_VERIFIED_REQUIRED");

    const second = await parse(
      recordApprovalRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/approvals`,
          admin2,
          {
            revisionId: seeded.revisionId,
            stage: "high2",
            factsVerified: true,
          },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(second.status).toBe(201);
  });

  it("admin requests changes and rejects with recorded reasons", async () => {
    const changes = await seedArticle(staff2, "wf07-changes", {
      reviewState: "in_review",
    });
    const reject = await seedArticle(staff2, "wf07-reject", {
      reviewState: "in_review",
    });

    const changesResponse = await parse(
      decideReviewRoute(
        request(
          "POST",
          `/api/v1/articles/${changes.articleId}/reviews`,
          deskAdmin,
          {
            expectedVersion: changes.version,
            revisionId: changes.revisionId,
            decision: "changes_requested",
            reason: "Urutan prosesi perlu diperbaiki.",
          },
          { "if-match": String(changes.version) },
        ),
        articleParams(changes.articleId),
      ),
    );
    expect(changesResponse.status).toBe(201);
    expect((changesResponse.data as { reviewState: string }).reviewState).toBe(
      "changes_requested",
    );

    const rejectResponse = await parse(
      decideReviewRoute(
        request(
          "POST",
          `/api/v1/articles/${reject.articleId}/reviews`,
          deskAdmin,
          {
            expectedVersion: reject.version,
            revisionId: reject.revisionId,
            decision: "rejected",
            reason: "Tidak memenuhi standar verifikasi.",
          },
          { "if-match": String(reject.version) },
        ),
        articleParams(reject.articleId),
      ),
    );
    expect(rejectResponse.status).toBe(201);
    expect((rejectResponse.data as { reviewState: string }).reviewState).toBe(
      "rejected",
    );

    const feedback = await parse(
      listReviewsRoute(
        request("GET", `/api/v1/articles/${changes.articleId}/reviews`, staff2),
        articleParams(changes.articleId),
      ),
    );
    expect(feedback.status).toBe(200);
    expect(
      (feedback.data as Array<{ decision: string }>).map(
        (item) => item.decision,
      ),
    ).toContain("changes_requested");
  });

  it("schedule screens read durable state and cancel with authz", async () => {
    const seeded = await seedArticle(staff, "wf07-schedule", {
      reviewState: "approved",
    });
    const digest = await withCoreOwner(migratorPool, async (client) => {
      const result = await client.query<{ sealed_digest: string }>(
        `SELECT sealed_digest FROM private_core.article_revisions WHERE id = $1`,
        [seeded.revisionId],
      );
      return result.rows[0]!.sealed_digest;
    });
    await insertApproval(migratorPool, {
      articleId: seeded.articleId,
      revisionId: seeded.revisionId,
      sealedDigest: digest,
      approverUserId: orgAdmin.userId,
      grantId: orgAdmin.grantId,
      stage: "standard",
    });
    const scheduleId = await withCoreOwner(migratorPool, async (client) => {
      const result = await client.query<{ id: string }>(
        `INSERT INTO private_core.publication_schedules
           (article_id, revision_id, sealed_digest, requester_user_id, grant_id,
            policy_version, run_at, idempotency_key, state)
         VALUES ($1, $2, $3, $4, $5, 'm04-approval/1',
                 now() + interval '2 hours', $6, 'active')
         RETURNING id`,
        [
          seeded.articleId,
          seeded.revisionId,
          digest,
          orgAdmin.userId,
          orgAdmin.grantId,
          `wf07-${randomUUID()}`,
        ],
      );
      return result.rows[0]!.id;
    });

    const list = await parse(
      listScheduleRoute(
        request(
          "GET",
          `/api/v1/articles/${seeded.articleId}/schedule`,
          deskAdmin,
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(list.status).toBe(200);
    const row = (
      list.data as Array<{ id: string; state: string; version: number }>
    ).find((item) => item.id === scheduleId);
    expect(row?.state).toBe("active");

    const cancel = await parse(
      cancelScheduleRoute(
        request(
          "DELETE",
          `/api/v1/articles/${seeded.articleId}/schedule/${scheduleId}`,
          deskAdmin,
          { reason: "Jadwal digeser." },
          { "if-match": String(row?.version ?? 0) },
        ),
        scheduleParams(seeded.articleId, scheduleId),
      ),
    );
    expect(cancel.status).toBe(200);
    expect((cancel.data as { state: string }).state).toBe("cancelled");

    // Media/taxonomy remains a hard blocker until M07 when creating a schedule.
    const createBlocked = await parse(
      createScheduleRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/schedule`,
          deskAdmin,
          {
            revisionId: seeded.revisionId,
            runAt: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
          },
          { "idempotency-key": `wf07-${randomUUID()}` },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(createBlocked.status).toBe(409);
    expect(createBlocked.error?.code).toBe("MEDIA_TAXONOMY_BLOCKED");
  });

  it("freeze containment is durable, authz-scoped, and needs independent quorum", async () => {
    const ownerFreeze = await parse(
      freezeRoute(
        request("POST", "/api/v1/system/freeze", owner, {
          scopeKey: "org",
          reason: "Kontainmen darurat uji.",
        }),
      ),
    );
    expect(ownerFreeze.status).toBe(200);
    expect((ownerFreeze.data as { frozen: boolean }).frozen).toBe(true);

    const staffFreeze = await parse(
      freezeRoute(
        request("POST", "/api/v1/system/freeze", staff, {
          scopeKey: "org",
          reason: "Tidak berwenang.",
        }),
      ),
    );
    expect(staffFreeze.status).toBe(403);

    const status = await parse(
      freezeStatusRoute(
        request("GET", "/api/v1/system/freeze?scopeKey=org", deskAdmin),
      ),
    );
    expect(status.status).toBe(200);
    expect((status.data as { frozen: boolean }).frozen).toBe(true);

    const ownerAlone = await parse(
      unfreezeRoute(
        request("POST", "/api/v1/system/freeze/unfreeze", owner, {
          scopeKey: "org",
          note: "Setuju buka.",
        }),
      ),
    );
    expect(ownerAlone.status).toBe(200);
    expect((ownerAlone.data as { unfrozen: boolean }).unfrozen).toBe(false);

    const adminApprove = await parse(
      unfreezeRoute(
        request("POST", "/api/v1/system/freeze/unfreeze", orgAdmin, {
          scopeKey: "org",
          note: "Setuju buka.",
        }),
      ),
    );
    expect(adminApprove.status).toBe(200);
    expect((adminApprove.data as { unfrozen: boolean }).unfrozen).toBe(true);

    const cleared = await parse(
      freezeStatusRoute(
        request("GET", "/api/v1/system/freeze?scopeKey=org", owner),
      ),
    );
    expect((cleared.data as { frozen: boolean }).frozen).toBe(false);
  });

  it("owner governance stays metadata-only and never gains editorial mutation", async () => {
    const seeded = await seedArticle(staff2, "wf07-owner-gov", {
      reviewState: "in_review",
    });

    const ownerList = await parse(
      listArticlesRoute(request("GET", "/api/v1/articles?scope=all", owner)),
    );
    expect(ownerList.status).toBe(200);
    expect(
      (ownerList.data as { items: Array<{ id: string }> }).items.map(
        (item) => item.id,
      ),
    ).toContain(seeded.articleId);

    const ownApprove = await parse(
      recordApprovalRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/approvals`,
          owner,
          { revisionId: seeded.revisionId, stage: "standard" },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(ownApprove.status).toBe(403);

    const ownDecide = await parse(
      decideReviewRoute(
        request(
          "POST",
          `/api/v1/articles/${seeded.articleId}/reviews`,
          owner,
          {
            expectedVersion: seeded.version,
            revisionId: seeded.revisionId,
            decision: "changes_requested",
            reason: "Owner tidak boleh memutuskan.",
          },
          { "if-match": String(seeded.version) },
        ),
        articleParams(seeded.articleId),
      ),
    );
    expect(ownDecide.status).toBe(403);
  });

  it("out-of-scope articles never leak details, even to desk admins", async () => {
    const other = await seedArticle(otherStaff, "wf07-other-desk", {
      deskScopeKey: OTHER_DESK,
      reviewState: "in_review",
    });

    // Article-detail denial is asserted at the service boundary because the
    // route injects the source-built authService into the dist-built route
    // envelope in this harness; the list/queue routes below still exercise the
    // route-level guards directly.
    await expect(
      authService.getArticle(deskAdmin.ctx, other.articleId),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    const scopedList = await parse(
      listArticlesRoute(
        request("GET", "/api/v1/articles?scope=desk", deskAdmin),
      ),
    );
    expect(scopedList.status).toBe(200);
    expect(
      (scopedList.data as { items: Array<{ id: string }> }).items.map(
        (item) => item.id,
      ),
    ).not.toContain(other.articleId);

    const outQueue = await parse(
      queueRoute(request("GET", "/api/v1/reviews/queue", otherDeskAdmin)),
    );
    expect(outQueue.status).toBe(200);
    expect(
      (outQueue.data as Array<{ articleId: string }>).map(
        (item) => item.articleId,
      ),
    ).toContain(other.articleId);

    const deniedQueue = await parse(
      queueRoute(request("GET", "/api/v1/reviews/queue", deskAdmin)),
    );
    expect(
      (deniedQueue.data as Array<{ articleId: string }>).map(
        (item) => item.articleId,
      ),
    ).not.toContain(other.articleId);

    // Sanity: staff cannot reach the other desk article either.
    const staffDenied = await parse(
      listArticleAssignmentsRoute(
        request(
          "GET",
          `/api/v1/articles/${other.articleId}/assignments`,
          staff,
        ),
        articleParams(other.articleId),
      ),
    );
    expect(staffDenied.status).toBe(403);
  });
});
