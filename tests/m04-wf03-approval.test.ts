import { createHmac, randomBytes } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  applyM03ArticleMigration,
  applyM03IntegrityMigration,
  applyM04ApprovalMigration,
  applyM04ApprovalUniquenessMigration,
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
  createCmsAuth,
  createM01AuthService,
  evaluateApprovalState,
  recordArticleApproval,
  requireSealedRevision,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import { deriveApprovalRequirement } from "../packages/auth/src/workflow-approvals.js";
import { POST as recordApprovalRoute } from "../apps/cms/src/app/api/v1/articles/[id]/approvals/route.js";
import { GET as getApprovalsRoute } from "../apps/cms/src/app/api/v1/articles/[id]/approvals/route.js";

const CMS_ORIGIN = "http://127.0.0.1:3002";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function genBase32Secret(bytes = 20): string {
  const raw = randomBytes(bytes);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of raw) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(input: string): Buffer {
  const clean = input.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error(`Invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totp(secretInput: string, timestampMs = Date.now()): string {
  const key = secretInput.startsWith("base32:")
    ? decodeBase32(secretInput.slice(7))
    : Buffer.from(secretInput, "utf8");
  const counter = Math.floor(timestampMs / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = createHmac("sha1", key).update(message).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
}

function cookiePair(setCookies: string[], name: string): string | null {
  for (const header of setCookies) {
    const first = header.split(";")[0]!.trim();
    if (first.startsWith(`${name}=`)) return first;
  }
  return null;
}

function firstCookie(setCookieHeader: string): string {
  return setCookieHeader.split(";")[0]!.trim();
}

function mergeCookies(existing: string, additions: string[]): string {
  const map = new Map<string, string>();
  for (const chunk of `${existing};${additions.join(";")}`.split(";")) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf("=");
    if (index > 0) map.set(trimmed.slice(0, index), trimmed.slice(index + 1));
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

const doc = (text: string) => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let auth: CmsAuth;
let authService: M01AuthService;

const testSecret = randomBytes(32).toString("hex");

let ownerCtx: AuthenticatedContext;
let ownerUserId: string;
let ownerSecret: string;
let ownerCookie: string;
let orgAdminCtx: AuthenticatedContext;
let orgAdminCookie: string;
let admin2Ctx: AuthenticatedContext;
let admin2GrantId: string;
let deskAdminCtx: AuthenticatedContext;
let deskAdminGrantId: string;
let staffCtx: AuthenticatedContext;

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

async function clearAuthRateLimits(): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query("DELETE FROM private_core.auth_rate_limits");
  });
}

async function signInWithMfa(
  email: string,
  password: string,
  secret: string,
): Promise<{ cookie: string; userId: string }> {
  await clearAuthRateLimits();
  const signIn = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
    }),
  );
  expect(signIn.status).toBe(200);
  const partial = mergeCookies("", signIn.headers.getSetCookie());
  const verify = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: partial,
      },
      body: JSON.stringify({ code: totp(secret), trustDevice: false }),
    }),
  );
  expect(verify.status).toBe(200);
  const cookie = cookiePair(
    verify.headers.getSetCookie(),
    "better-auth.session_token",
  );
  expect(cookie).toBeTruthy();
  const me = (await verify.json()) as { user: { id: string } };
  return { cookie: cookie!, userId: me.user.id };
}

async function signInAndEnableMfa(
  email: string,
  password: string,
): Promise<{ cookie: string; secret: string }> {
  await clearAuthRateLimits();
  const signIn = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
    }),
  );
  expect(signIn.status).toBe(200);
  const partial = cookiePair(
    signIn.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  const enable = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/enable`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: partial,
      },
      body: JSON.stringify({ password }),
    }),
  );
  expect(enable.status).toBe(200);
  const { totpURI } = (await enable.json()) as { totpURI: string };
  const secret = `base32:${new URL(totpURI).searchParams.get("secret")}`;
  const verify = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: partial,
      },
      body: JSON.stringify({ code: totp(secret), trustDevice: false }),
    }),
  );
  expect(verify.status).toBe(200);
  const cookie = cookiePair(
    verify.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  return { cookie, secret };
}

async function sessionContext(cookie: string): Promise<AuthenticatedContext> {
  return authService.requireAuthenticatedSession(
    new Headers({ cookie }),
    `req-${randomBytes(4).toString("hex")}`,
  );
}

async function enrollInvitedUser(input: {
  email: string;
  name: string;
  password: string;
  accountTier: "admin" | "staff";
  grant: {
    role: "admin" | "staff";
    scopeType: "org" | "desk" | "own";
    scopeKey: string;
  };
}): Promise<{
  ctx: AuthenticatedContext;
  cookie: string;
  userId: string;
}> {
  const invitation = await authService.createInvitation(ownerCtx, {
    email: input.email,
    name: input.name,
    accountTier: input.accountTier,
    switchEligible: false,
    grants: [input.grant],
    homeGrantIndex: 0,
    expiresInHours: 72,
  });
  let token: string;
  if (invitation.approvalRequired) {
    const confirmed = await authService.confirmAdminInvitation(orgAdminCtx, {
      invitationId: invitation.invitationId,
      proposalHash: invitation.proposalHash,
      decision: "approved",
    });
    if (confirmed.approvalStatus !== "approved")
      throw new Error("admin invitation was not approved");
    token = confirmed.token;
  } else {
    token = invitation.token;
  }
  const accepted = await authService.acceptInvitation({
    token,
    password: input.password,
    requestId: `req-acc-${randomBytes(4).toString("hex")}`,
  });
  const activated = await signInAndEnableMfa(accepted.email, input.password);
  const ctx = await sessionContext(activated.cookie);
  return { ctx, cookie: activated.cookie, userId: accepted.userId };
}

async function grantIdOf(userId: string): Promise<string> {
  return withCoreOwner(async (client) => {
    const result = await client.query<{ id: string }>(
      `SELECT id FROM private_core.role_grants
        WHERE user_id = $1 AND revoked_at IS NULL
        ORDER BY created_at ASC LIMIT 1`,
      [userId],
    );
    return result.rows[0]!.id;
  });
}

async function setGrantRevoked(grantId: string, revoked: boolean) {
  await withCoreOwner(async (client) => {
    await client.query(
      `UPDATE private_core.role_grants
          SET revoked_at = ${revoked ? "now()" : "NULL"}
        WHERE id = $1`,
      [grantId],
    );
  });
}

async function setReviewState(revisionId: string, state: string) {
  await withCoreOwner(async (client) => {
    const result = await client.query(
      `UPDATE private_core.revision_workflow
          SET review_state = $2, updated_at = now()
        WHERE revision_id = $1`,
      [revisionId, state],
    );
    if (result.rowCount !== 1) {
      throw new Error(`revision_workflow row missing for ${revisionId}`);
    }
  });
}

async function createArticleRevision(input: {
  ctx: AuthenticatedContext;
  slug: string;
  deskScopeKey?: string;
  riskFlags?: string[];
  articleType?: string;
}): Promise<{ articleId: string; revisionId: string }> {
  const created = await authService.createArticle(input.ctx, {
    slug: input.slug,
    deskScopeKey: input.deskScopeKey ?? "desk:bangli",
    title: `Artikel ${input.slug}`,
  });
  let revisionId = created.workingRevisionId!;
  if ((input.riskFlags && input.riskFlags.length > 0) || input.articleType) {
    const saved = await authService.saveRevision(input.ctx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: doc(`Isi ${input.slug}`),
      metadata: {
        title: `Artikel ${input.slug}`,
        riskFlags: input.riskFlags ?? [],
        ...(input.articleType ? { articleType: input.articleType } : {}),
      },
    });
    revisionId = saved.id;
  }
  await setReviewState(revisionId, "in_review");
  return { articleId: created.id, revisionId };
}

async function tamperRevision(
  revisionId: string,
  assignments: string,
  values: unknown[],
): Promise<void> {
  await withCoreOwner(async (client) => {
    await client.query(
      "ALTER TABLE private_core.article_revisions DISABLE TRIGGER USER",
    );
    try {
      await client.query(
        `UPDATE private_core.article_revisions SET ${assignments} WHERE id = $${values.length + 1}`,
        [...values, revisionId],
      );
    } finally {
      await client.query(
        "ALTER TABLE private_core.article_revisions ENABLE TRIGGER USER",
      );
    }
  });
}

async function readReviewState(
  revisionId: string,
): Promise<{ state: string; version: number }> {
  return withCoreOwner(async (client) => {
    const result = await client.query<{
      review_state: string;
      version: string;
    }>(
      `SELECT review_state, version::text AS version
         FROM private_core.revision_workflow WHERE revision_id = $1`,
      [revisionId],
    );
    const row = result.rows[0]!;
    return { state: row.review_state, version: Number(row.version) };
  });
}

async function approvalRows(articleId: string) {
  return withCoreOwner(async (client) => {
    const result = await client.query(
      `SELECT id, article_id, revision_id, sealed_digest, policy_version,
              stage, approver_user_id, grant_id, decision, facts_verified
         FROM private_core.approvals
        WHERE article_id = $1 ORDER BY decided_at, id`,
      [articleId],
    );
    return result.rows as Array<Record<string, unknown>>;
  });
}

async function insertStalePolicyApproval(input: {
  articleId: string;
  revisionId: string;
  approverUserId: string;
  grantId: string;
}) {
  const sealed = await requireSealedRevision(db, input.revisionId);
  await withCoreOwner(async (client) => {
    await client.query(
      `INSERT INTO private_core.approvals
        (article_id, revision_id, sealed_digest, policy_version, stage,
         approver_user_id, grant_id, decision, facts_verified)
       VALUES ($1,$2,$3,'m04-approval/0','standard',$4,$5,'approved',false)`,
      [
        input.articleId,
        input.revisionId,
        sealed.digest,
        input.approverUserId,
        input.grantId,
      ],
    );
  });
}

function req(
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
    origin?: string | null;
  } = {},
): Request {
  const headers = new Headers();
  if (options.cookie) headers.set("cookie", options.cookie);
  if (options.origin !== null)
    headers.set("origin", options.origin ?? CMS_ORIGIN);
  if (options.body !== undefined)
    headers.set("content-type", "application/json");
  return new Request(`${CMS_ORIGIN}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  });
}

describe("m04-approval/1 risk policy (unit)", () => {
  it("derives standard, high-risk and breaking stages server-side", () => {
    expect(
      deriveApprovalRequirement({ articleType: "news", riskFlags: [] }),
    ).toMatchObject({
      riskTier: "standard",
      stages: ["standard"],
      permission: "article.approve.standard",
      blocked: false,
    });
    expect(
      deriveApprovalRequirement({
        articleType: "news",
        riskFlags: ["high-risk"],
      }),
    ).toMatchObject({
      riskTier: "high",
      stages: ["high1", "high2"],
      factsVerifiedStages: ["high2"],
      permission: "article.approve.high",
    });
    expect(
      deriveApprovalRequirement({
        articleType: "news",
        riskFlags: ["breaking"],
      }),
    ).toMatchObject({
      riskTier: "breaking",
      stages: ["high1", "breaking2"],
      factsVerifiedStages: ["breaking2"],
    });
  });

  it("fails closed for sponsored content until M10", () => {
    const byFlag = deriveApprovalRequirement({
      articleType: "news",
      riskFlags: ["sponsored"],
    });
    const byType = deriveApprovalRequirement({
      articleType: "sponsored",
      riskFlags: [],
    });
    for (const requirement of [byFlag, byType]) {
      expect(requirement).toMatchObject({
        riskTier: "sponsored",
        blocked: true,
        blockedReason: "SPONSORED_M10",
        stages: [],
      });
    }
  });
});

describe("M04 WF-03 exact-revision approvals (PostgreSQL)", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error("Run through scripts/with-local-env.mjs m01-test.");
    }
    process.env.CMS_AUTH_SECRET = testSecret;
    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await applyM04AssignmentsReviewsMigration(migratorPool);
    await applyM04ApprovalMigration(migratorPool);
    // Full chain for order-independence on a fresh database.
    await applyM04SchedulesFreezeMigration(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    await applyM04ApprovalUniquenessMigration(migratorPool);
    // Batch 2 gates read the v3 manifest columns; 011-013 tables must
    // exist before 014 (seal triggers reference them).
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);

    await withCoreOwner(async (client) => {
      await client.query(
        `TRUNCATE TABLE
          private_core.approvals,
          private_core.revision_authors,
          private_core.revision_contributors,
          private_core.revision_workflow,
          private_core.article_revisions,
          private_core.articles,
          private_core.editorial_profiles,
          private_core.authorization_changes,
          private_core.user_invitations,
          private_core.sessions,
          private_core.auth_two_factors,
          private_core.auth_accounts,
          private_core.auth_verifications,
          private_core.auth_rate_limits,
          private_core.system_initialization_state,
          private_core.role_grants,
          private_core.users
        RESTART IDENTITY CASCADE`,
      );
      await client.query("RESET ROLE");
      await client.query("SET ROLE audit_owner");
      await client.query("TRUNCATE TABLE audit.audit_events RESTART IDENTITY");
      await client.query("RESET ROLE");
    });

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    auth = createCmsAuth({
      db,
      secret: testSecret,
      baseURL: CMS_ORIGIN,
      trustedOrigins: [CMS_ORIGIN],
      secureCookies: false,
      enableNextCookies: false,
      clock: () => new Date(),
    });
    authService = createM01AuthService({
      db,
      auth,
      secret: testSecret,
      secureCookies: false,
    });

    ownerSecret = genBase32Secret();
    const owner = await authService.bootstrapOwner({
      email: "wf03-owner@infobanglibali.test",
      name: "Wayan Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["OWNR-WF3-1"],
    });
    ownerUserId = owner.userId;
    const ownerAuth = await signInWithMfa(
      "wf03-owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    ownerCookie = ownerAuth.cookie;
    ownerCtx = await sessionContext(ownerCookie);

    const adminSecret = genBase32Secret();
    await authService.provisionFirstAdmin({
      ownerUserId,
      email: "wf03-admin1@infobanglibali.test",
      name: "Made Admin One",
      password: "AdminStrongPassword!99",
      totpSecret: adminSecret,
      backupCodes: ["ADM1-WF3-1"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    const adminAuth = await signInWithMfa(
      "wf03-admin1@infobanglibali.test",
      "AdminStrongPassword!99",
      adminSecret,
    );
    orgAdminCookie = adminAuth.cookie;
    orgAdminCtx = await sessionContext(orgAdminCookie);

    const admin2 = await enrollInvitedUser({
      email: "wf03-admin2@infobanglibali.test",
      name: "Nyoman Admin Two",
      password: "AdminTwoStrongPassword!99",
      accountTier: "admin",
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    admin2Ctx = admin2.ctx;
    admin2GrantId = await grantIdOf(admin2.userId);

    const deskAdmin = await enrollInvitedUser({
      email: "wf03-deskadmin@infobanglibali.test",
      name: "Ketut Desk Admin",
      password: "DeskAdminStrongPassword!99",
      accountTier: "admin",
      grant: { role: "admin", scopeType: "desk", scopeKey: "desk:gianyar" },
    });
    deskAdminCtx = deskAdmin.ctx;
    deskAdminGrantId = await grantIdOf(deskAdmin.userId);

    const staff = await enrollInvitedUser({
      email: "wf03-staff@infobanglibali.test",
      name: "Ayun Staff",
      password: "StaffStrongPassword!99",
      accountTier: "staff",
      grant: { role: "staff", scopeType: "own", scopeKey: "own" },
    });
    staffCtx = staff.ctx;

    process.env.CMS_RUNTIME_DATABASE_URL =
      process.env.CMS_RUNTIME_DATABASE_URL ?? cmsUrl;
    process.env.CMS_AUTH_SECRET = testSecret;
    process.env.CMS_BASE_URL = CMS_ORIGIN;
    process.env.CMS_TRUSTED_ORIGINS = CMS_ORIGIN;
  }, 300_000);

  afterAll(async () => {
    await withCoreOwner(async (client) => {
      await client.query(
        `TRUNCATE TABLE
          private_core.approvals,
          private_core.revision_authors,
          private_core.revision_contributors,
          private_core.revision_workflow,
          private_core.article_revisions,
          private_core.articles,
          private_core.editorial_profiles,
          private_core.authorization_changes,
          private_core.user_invitations,
          private_core.sessions,
          private_core.auth_two_factors,
          private_core.auth_accounts,
          private_core.auth_verifications,
          private_core.auth_rate_limits,
          private_core.system_initialization_state,
          private_core.role_grants,
          private_core.users
        RESTART IDENTITY CASCADE`,
      );
    }).catch(() => undefined);
    await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
  });

  it("accepts the positive standard path with one independent Admin", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-standard",
    });
    const sealed = await requireSealedRevision(db, revisionId);
    const result = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId,
      revisionId,
    });
    expect(result.approval).toMatchObject({
      articleId,
      revisionId,
      sealedDigest: sealed.digest,
      policyVersion: "m04-approval/1",
      stage: "standard",
      approverUserId: orgAdminCtx.actor.id,
      decision: "approved",
      factsVerified: false,
    });
    expect(result.stageComplete).toBe(true);
    expect(result.approvalComplete).toBe(true);
    expect(await readReviewState(revisionId)).toMatchObject({
      state: "approved",
    });

    const evaluation = await evaluateApprovalState(db, {
      articleId,
      revisionId,
    });
    expect(evaluation).toMatchObject({
      riskTier: "standard",
      stageComplete: true,
      approvalComplete: true,
      stalePolicy: false,
    });
    expect((await approvalRows(articleId)).length).toBe(1);
  });

  it("accepts high-risk only with two distinct Admins and verified facts", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-high",
      riskFlags: ["high-risk"],
    });

    const first = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId,
      revisionId,
    });
    expect(first.approval.stage).toBe("high1");
    expect(first.stageComplete).toBe(false);
    expect(first.missingStages).toEqual(["high2"]);
    expect((await readReviewState(revisionId)).state).toBe("in_review");

    await expect(
      recordArticleApproval({
        db,
        ctx: admin2Ctx,
        articleId,
        revisionId,
        requestedStage: "high2",
        factsVerified: false,
      }),
    ).rejects.toMatchObject({ code: "FACTS_VERIFIED_REQUIRED", status: 422 });

    const second = await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId,
      revisionId,
      requestedStage: "high2",
      factsVerified: true,
    });
    expect(second.approval.stage).toBe("high2");
    expect(second.approval.factsVerified).toBe(true);
    expect(second.stageComplete).toBe(true);
    expect((await readReviewState(revisionId)).state).toBe("approved");

    const evaluation = await evaluateApprovalState(db, {
      articleId,
      revisionId,
    });
    expect(evaluation.approvalComplete).toBe(true);
    expect(evaluation.recordedStages).toEqual(["high1", "high2"]);
    expect(
      new Set(evaluation.approvals.map((row) => row.approverUserId)).size,
    ).toBe(2);
  });

  it("requires verified minimum facts for the breaking second approval", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-breaking",
      riskFlags: ["breaking"],
    });
    const first = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId,
      revisionId,
    });
    expect(first.approval.stage).toBe("high1");
    await expect(
      recordArticleApproval({
        db,
        ctx: admin2Ctx,
        articleId,
        revisionId,
        factsVerified: false,
      }),
    ).rejects.toMatchObject({ code: "FACTS_VERIFIED_REQUIRED" });
    const second = await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId,
      revisionId,
      factsVerified: true,
    });
    expect(second.approval.stage).toBe("breaking2");
    expect(second.stageComplete).toBe(true);
  });

  it("fails closed for sponsored content until M10", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-sponsored",
      riskFlags: ["sponsored"],
    });
    await expect(
      recordArticleApproval({ db, ctx: orgAdminCtx, articleId, revisionId }),
    ).rejects.toMatchObject({ code: "APPROVAL_BLOCKED", status: 409 });
    const evaluation = await evaluateApprovalState(db, {
      articleId,
      revisionId,
    });
    expect(evaluation.blocked).toBe(true);
    expect(evaluation.approvalComplete).toBe(false);
    expect(await approvalRows(articleId)).toHaveLength(0);
  });

  it("denies self-approval and requires a different Admin for Admin-authored work", async () => {
    const selfAuthored = await createArticleRevision({
      ctx: orgAdminCtx,
      slug: "wf03-self-authored",
    });
    await expect(
      recordArticleApproval({
        db,
        ctx: orgAdminCtx,
        articleId: selfAuthored.articleId,
        revisionId: selfAuthored.revisionId,
      }),
    ).rejects.toMatchObject({
      code: "APPROVAL_INDEPENDENCE_DENIED",
      status: 403,
    });

    const positive = await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: selfAuthored.articleId,
      revisionId: selfAuthored.revisionId,
    });
    expect(positive.stageComplete).toBe(true);
  });

  it("denies approval from an active Owner grant alone", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-owner-grant",
    });
    await expect(
      recordArticleApproval({
        db,
        ctx: ownerCtx,
        articleId,
        revisionId,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", status: 403 });
  });

  it("SEC-06: Owner-via-Staff contribution cannot approve after switching to Admin", async () => {
    const seeded = await withCoreOwner(async (client) => {
      const staffGrant = await client.query<{ id: string }>(
        `INSERT INTO private_core.role_grants
          (user_id, role, scope_type, scope_key, granted_by_user_id)
         VALUES ($1,'staff','own','own',$1) RETURNING id`,
        [ownerUserId],
      );
      const adminGrant = await client.query<{ id: string }>(
        `INSERT INTO private_core.role_grants
          (user_id, role, scope_type, scope_key, granted_by_user_id)
         VALUES ($1,'admin','org','org',$1) RETURNING id`,
        [ownerUserId],
      );
      return {
        staffGrantId: staffGrant.rows[0]!.id,
        adminGrantId: adminGrant.rows[0]!.id,
      };
    });

    const fresh = await signInWithMfa(
      "wf03-owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    const freshOwner = await sessionContext(fresh.cookie);

    const asStaff = await authService.switchActiveRole(freshOwner, {
      grantId: seeded.staffGrantId,
    });
    const staffActor = await sessionContext(
      firstCookie(asStaff.setCookieHeader),
    );
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffActor,
      slug: "wf03-owner-switch",
    });

    const asAdmin = await authService.switchActiveRole(staffActor, {
      grantId: seeded.adminGrantId,
    });
    const adminActor = await sessionContext(
      firstCookie(asAdmin.setCookieHeader),
    );
    await expect(
      recordArticleApproval({
        db,
        ctx: adminActor,
        articleId,
        revisionId,
      }),
    ).rejects.toMatchObject({
      code: "APPROVAL_INDEPENDENCE_DENIED",
      status: 403,
    });
  });

  it("rejects duplicate identity across stages on one revision", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-duplicate",
      riskFlags: ["high-risk"],
    });
    await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId,
      revisionId,
    });
    await expect(
      recordArticleApproval({
        db,
        ctx: orgAdminCtx,
        articleId,
        revisionId,
        requestedStage: "high2",
        factsVerified: true,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REPLAY", status: 409 });
  });

  it("rejects stale revisions and computes supersession on a newer revision", async () => {
    const first = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-stale",
    });
    const article = await authService.getArticle(staffCtx, first.articleId);
    const second = await authService.saveRevision(staffCtx, first.articleId, {
      expectedVersion: article.version,
      baseRevisionId: first.revisionId,
      content: doc("Revisi kedua"),
      metadata: { title: "Artikel wf03-stale v2" },
    });
    await setReviewState(second.id, "in_review");

    await expect(
      recordArticleApproval({
        db,
        ctx: orgAdminCtx,
        articleId: first.articleId,
        revisionId: first.revisionId,
      }),
    ).rejects.toMatchObject({ code: "STALE_REVISION", status: 409 });

    await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: first.articleId,
      revisionId: second.id,
    });
    expect(
      (
        await evaluateApprovalState(db, {
          articleId: first.articleId,
          revisionId: second.id,
        })
      ).approvalComplete,
    ).toBe(true);

    const current = await authService.getArticle(staffCtx, first.articleId);
    const third = await authService.saveRevision(staffCtx, first.articleId, {
      expectedVersion: current.version,
      baseRevisionId: second.id,
      content: doc("Revisi ketiga"),
      metadata: { title: "Artikel wf03-stale v3" },
    });
    await setReviewState(third.id, "in_review");

    const superseded = await evaluateApprovalState(db, {
      articleId: first.articleId,
      revisionId: second.id,
    });
    expect(superseded.isCurrentWorkingRevision).toBe(false);
    expect(superseded.approvalComplete).toBe(false);

    const fresh = await evaluateApprovalState(db, {
      articleId: first.articleId,
      revisionId: third.id,
    });
    expect(fresh.missingStages).toEqual(["standard"]);
    expect(fresh.approvalComplete).toBe(false);
  });

  it("enforces cross-desk scope and permits the matching desk", async () => {
    const bangli = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-cross-desk",
      deskScopeKey: "desk:bangli",
    });
    await expect(
      recordArticleApproval({
        db,
        ctx: deskAdminCtx,
        articleId: bangli.articleId,
        revisionId: bangli.revisionId,
      }),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED", status: 403 });

    const gianyar = await createArticleRevision({
      ctx: orgAdminCtx,
      slug: "wf03-matching-desk",
      deskScopeKey: "desk:gianyar",
    });
    const allowed = await recordArticleApproval({
      db,
      ctx: deskAdminCtx,
      articleId: gianyar.articleId,
      revisionId: gianyar.revisionId,
    });
    expect(allowed.stageComplete).toBe(true);
  });

  it("invalidates approvals when the approver grant is revoked", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-revoked-grant",
    });
    await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId,
      revisionId,
    });
    await setGrantRevoked(admin2GrantId, true);
    try {
      const evaluation = await evaluateApprovalState(db, {
        articleId,
        revisionId,
      });
      expect(evaluation.missingStages).toEqual(["standard"]);
      expect(evaluation.approvalComplete).toBe(false);

      const other = await createArticleRevision({
        ctx: staffCtx,
        slug: "wf03-revoked-active",
      });
      await expect(
        recordArticleApproval({
          db,
          ctx: admin2Ctx,
          articleId: other.articleId,
          revisionId: other.revisionId,
        }),
      ).rejects.toMatchObject({ code: "GRANT_REVOKED", status: 403 });
    } finally {
      await setGrantRevoked(admin2GrantId, false);
    }
  });

  it("rejects client risk downgrade and stage skipping", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-downgrade",
      riskFlags: ["high-risk"],
    });
    const result = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId,
      revisionId,
      claimedRiskTier: "standard",
    });
    expect(result.requirement.riskTier).toBe("high");
    expect(result.approval.stage).toBe("high1");

    const other = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-stage-skip",
      riskFlags: ["high-risk"],
    });
    await expect(
      recordArticleApproval({
        db,
        ctx: admin2Ctx,
        articleId: other.articleId,
        revisionId: other.revisionId,
        requestedStage: "high2",
        factsVerified: true,
      }),
    ).rejects.toMatchObject({ code: "STAGE_MISMATCH", status: 409 });
  });

  it("denies stale policy versions in stored approvals", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-stale-policy",
    });
    await insertStalePolicyApproval({
      articleId,
      revisionId,
      approverUserId: orgAdminCtx.actor.id,
      grantId: orgAdminCtx.activeGrant.id,
    });
    const evaluation = await evaluateApprovalState(db, {
      articleId,
      revisionId,
    });
    expect(evaluation.stalePolicy).toBe(true);
    expect(evaluation.approvalComplete).toBe(false);

    await expect(
      recordArticleApproval({
        db,
        ctx: admin2Ctx,
        articleId,
        revisionId,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_POLICY_STALE", status: 409 });
  });

  it("blocks understaffed high-risk approval with no override", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-understaffed",
      riskFlags: ["high-risk"],
    });
    await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId,
      revisionId,
    });
    await setGrantRevoked(admin2GrantId, true);
    await setGrantRevoked(deskAdminGrantId, true);
    try {
      const evaluation = await evaluateApprovalState(db, {
        articleId,
        revisionId,
      });
      expect(evaluation.missingStages).toEqual(["high2"]);
      expect(evaluation.approvalComplete).toBe(false);
      await expect(
        recordArticleApproval({
          db,
          ctx: orgAdminCtx,
          articleId,
          revisionId,
          requestedStage: "high2",
          factsVerified: true,
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_REPLAY" });
    } finally {
      await setGrantRevoked(admin2GrantId, false);
      await setGrantRevoked(deskAdminGrantId, false);
    }
  });

  it("fails closed on unsealed and tampered revisions", async () => {
    const unsealed = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-unsealed",
    });
    await tamperRevision(
      unsealed.revisionId,
      "integrity_version = 'v1', sealed_at = NULL, sealed_digest = NULL, attribution_manifest = NULL",
      [],
    );
    await expect(
      recordArticleApproval({
        db,
        ctx: orgAdminCtx,
        articleId: unsealed.articleId,
        revisionId: unsealed.revisionId,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_INELIGIBLE", status: 409 });

    const tampered = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-tampered",
    });
    await tamperRevision(tampered.revisionId, "sealed_digest = $1", [
      "e".repeat(64),
    ]);
    await expect(
      requireSealedRevision(db, tampered.revisionId),
    ).rejects.toMatchObject({ code: "APPROVAL_INELIGIBLE" });
  });

  it("keeps approvals append-only for runtime and core roles", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-append-only",
    });
    const recorded = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId,
      revisionId,
    });
    await expect(
      cmsPool.query(
        "UPDATE private_core.approvals SET facts_verified = true WHERE id = $1",
        [recorded.approval.id],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      cmsPool.query("DELETE FROM private_core.approvals WHERE id = $1", [
        recorded.approval.id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withCoreOwner(async (client) => {
        await client.query(
          "UPDATE private_core.approvals SET facts_verified = true WHERE id = $1",
          [recorded.approval.id],
        );
      }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("treats exact replay as idempotent and allows the same Admin on a newer revision", async () => {
    const first = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-replay",
    });
    const original = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId: first.articleId,
      revisionId: first.revisionId,
    });
    const replay = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId: first.articleId,
      revisionId: first.revisionId,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.approval.id).toBe(original.approval.id);
    expect(await approvalRows(first.articleId)).toHaveLength(1);
    const afterReplay = await readReviewState(first.revisionId);
    expect(afterReplay.state).toBe("approved");

    const article = await authService.getArticle(staffCtx, first.articleId);
    const second = await authService.saveRevision(staffCtx, first.articleId, {
      expectedVersion: article.version,
      baseRevisionId: first.revisionId,
      content: doc("Revisi replay"),
      metadata: { title: "Artikel wf03-replay v2" },
    });
    await setReviewState(second.id, "in_review");

    // The old approval is bound to rev1 and does not authorize rev2.
    const beforeSecond = await evaluateApprovalState(db, {
      articleId: first.articleId,
      revisionId: second.id,
    });
    expect(beforeSecond.missingStages).toEqual(["standard"]);
    expect(beforeSecond.approvalComplete).toBe(false);
    expect(beforeSecond.approvals).toHaveLength(0);

    // 010 makes uniqueness revision-scoped, so the same Admin may approve the
    // later eligible revision without the old approval carrying forward.
    const secondApproval = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId: first.articleId,
      revisionId: second.id,
    });
    expect(secondApproval.replayed).toBe(false);
    expect(secondApproval.approval.revisionId).toBe(second.id);
    expect(secondApproval.stageComplete).toBe(true);
    expect(await approvalRows(first.articleId)).toHaveLength(2);

    const superseded = await evaluateApprovalState(db, {
      articleId: first.articleId,
      revisionId: first.revisionId,
    });
    expect(superseded.isCurrentWorkingRevision).toBe(false);
    expect(superseded.approvalComplete).toBe(false);
  });

  it("re-runs high-risk stages per revision while denying duplicate identity within a revision", async () => {
    const first = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-revision-scoped",
      riskFlags: ["high-risk"],
    });
    await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId: first.articleId,
      revisionId: first.revisionId,
    });
    await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: first.articleId,
      revisionId: first.revisionId,
      requestedStage: "high2",
      factsVerified: true,
    });
    expect((await readReviewState(first.revisionId)).state).toBe("approved");

    const article = await authService.getArticle(staffCtx, first.articleId);
    const second = await authService.saveRevision(staffCtx, first.articleId, {
      expectedVersion: article.version,
      baseRevisionId: first.revisionId,
      content: doc("Revisi kedua high-risk"),
      metadata: {
        title: "Artikel wf03-revision-scoped v2",
        riskFlags: ["high-risk"],
      },
    });
    await setReviewState(second.id, "in_review");

    const beforeSecond = await evaluateApprovalState(db, {
      articleId: first.articleId,
      revisionId: second.id,
    });
    expect(beforeSecond.missingStages).toEqual(["high1", "high2"]);
    expect(beforeSecond.approvalComplete).toBe(false);

    // Same Admin (who approved high1 on rev1) may approve high1 on rev2.
    const reopened = await recordArticleApproval({
      db,
      ctx: orgAdminCtx,
      articleId: first.articleId,
      revisionId: second.id,
    });
    expect(reopened.approval.stage).toBe("high1");
    expect(reopened.approval.revisionId).toBe(second.id);
    expect(reopened.stageComplete).toBe(false);

    // But one actor still cannot satisfy two stages on the same revision.
    await expect(
      recordArticleApproval({
        db,
        ctx: orgAdminCtx,
        articleId: first.articleId,
        revisionId: second.id,
        requestedStage: "high2",
        factsVerified: true,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REPLAY", status: 409 });

    const completed = await recordArticleApproval({
      db,
      ctx: admin2Ctx,
      articleId: first.articleId,
      revisionId: second.id,
      requestedStage: "high2",
      factsVerified: true,
    });
    expect(completed.stageComplete).toBe(true);
    const supersededFirst = await evaluateApprovalState(db, {
      articleId: first.articleId,
      revisionId: first.revisionId,
    });
    expect(supersededFirst.approvalComplete).toBe(false);
    expect(await approvalRows(first.articleId)).toHaveLength(4);
  });

  it("handles concurrent duplicate approval attempts safely per revision", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-concurrent-approval",
    });

    const [left, right] = await Promise.all([
      recordArticleApproval({
        db,
        ctx: orgAdminCtx,
        articleId,
        revisionId,
      }),
      recordArticleApproval({
        db,
        ctx: orgAdminCtx,
        articleId,
        revisionId,
      }),
    ]);

    expect(left.approval.id).toBe(right.approval.id);
    expect([left.replayed, right.replayed].filter(Boolean)).toHaveLength(1);
    expect(await approvalRows(articleId)).toHaveLength(1);
    expect(
      (await evaluateApprovalState(db, { articleId, revisionId }))
        .approvalComplete,
    ).toBe(true);
  });

  it("serves approval recording and evaluation through the CMS routes", async () => {
    const { articleId, revisionId } = await createArticleRevision({
      ctx: staffCtx,
      slug: "wf03-route",
    });

    const response = await recordApprovalRoute(
      req(`/api/v1/articles/${articleId}/approvals`, {
        method: "POST",
        cookie: orgAdminCookie,
        body: { revisionId },
      }),
      { params: Promise.resolve({ id: articleId }) },
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      data: { approval: { stage: string; revisionId: string } };
    };
    expect(body.data.approval).toMatchObject({
      stage: "standard",
      revisionId,
    });

    const statusResponse = await getApprovalsRoute(
      req(`/api/v1/articles/${articleId}/approvals`, {
        cookie: orgAdminCookie,
      }),
      { params: Promise.resolve({ id: articleId }) },
    );
    expect(statusResponse.status).toBe(200);
    const statusBody = (await statusResponse.json()) as {
      data: { approvalComplete: boolean };
    };
    expect(statusBody.data.approvalComplete).toBe(true);
  });
});
