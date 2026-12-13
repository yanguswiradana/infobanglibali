import { createHmac, randomBytes } from "node:crypto";
import { Pool } from "pg";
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
  createCmsAuth,
  createM01AuthService,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import {
  POST as createArticleRoute,
  GET as listArticlesRoute,
} from "../apps/cms/src/app/api/v1/articles/route.js";
import { GET as getArticleRoute } from "../apps/cms/src/app/api/v1/articles/[id]/route.js";
import {
  POST as saveRevisionRoute,
  GET as listRevisionsRoute,
} from "../apps/cms/src/app/api/v1/articles/[id]/revisions/route.js";
import { GET as getRevisionRoute } from "../apps/cms/src/app/api/v1/articles/[id]/revisions/[revNo]/route.js";
import { GET as getPreviewRoute } from "../apps/cms/src/app/api/v1/articles/[id]/preview/route.js";
import { GET as diffRoute } from "../apps/cms/src/app/api/v1/articles/[id]/diff/route.js";
import { getCmsRuntime } from "../apps/cms/src/lib/runtime.js";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function generateBase32Secret(byteLength = 20): string {
  const bytes = randomBytes(byteLength);
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(input: string): Buffer {
  const clean = input.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) throw new Error(`Invalid base32 char: ${char}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpCode(
  secretInput: string,
  timestampMs = Date.now(),
): string {
  const key = secretInput.startsWith("base32:")
    ? decodeBase32(secretInput.slice(7))
    : Buffer.from(secretInput, "utf8");
  const counter = Math.floor(timestampMs / 1000 / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
}

function extractCookiePair(
  setCookieHeaders: string[],
  name: string,
): string | null {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(";")[0]?.trim() ?? "";
    if (firstPart.startsWith(`${name}=`)) {
      return firstPart;
    }
  }
  return null;
}

function mergeCookieHeader(existing: string, additions: string[]): string {
  const map = new Map<string, string>();
  for (const chunk of existing.split(";")) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) map.set(trimmed.slice(0, eqIdx), trimmed.slice(eqIdx + 1));
  }
  for (const setCookie of additions) {
    const first = setCookie.split(";")[0]?.trim() ?? "";
    const eqIdx = first.indexOf("=");
    if (eqIdx > 0) map.set(first.slice(0, eqIdx), first.slice(eqIdx + 1));
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

const CMS_ORIGIN = "http://127.0.0.1:3002";

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let auth: CmsAuth;
let authService: M01AuthService;

const testSecret = randomBytes(32).toString("hex");

// The suite signs in every synthetic account; better-auth rate limits
// /sign-in/email to 5/minute, so clear the disposable rate-limit table between
// synthetic logins (test-only setup, never a production behavior).
async function clearAuthRateLimits(): Promise<void> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    await client.query("DELETE FROM private_core.auth_rate_limits");
    await client.query("RESET ROLE");
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function signInWithMfa(
  email: string,
  password: string,
  totpSecret: string,
): Promise<{ cookie: string; userId: string }> {
  await clearAuthRateLimits();
  const signInRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
    }),
  );
  expect(signInRes.status).toBe(200);
  const cookies1 = mergeCookieHeader("", signInRes.headers.getSetCookie());
  const verifyRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: cookies1,
      },
      body: JSON.stringify({
        code: generateTotpCode(totpSecret),
        trustDevice: false,
      }),
    }),
  );
  expect(verifyRes.status).toBe(200);
  const session = extractCookiePair(
    verifyRes.headers.getSetCookie(),
    "better-auth.session_token",
  );
  expect(session).toBeTruthy();
  const me = (await verifyRes.json()) as { user: { id: string } };
  return { cookie: session!, userId: me.user.id };
}

async function signInAndEnableMfa(
  email: string,
  password: string,
): Promise<{ cookie: string; totpSecret: string }> {
  await clearAuthRateLimits();
  const signInRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
    }),
  );
  expect(signInRes.status).toBe(200);
  const preCookie = extractCookiePair(
    signInRes.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  const enableRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/enable`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: preCookie,
      },
      body: JSON.stringify({ password }),
    }),
  );
  expect(enableRes.status).toBe(200);
  const { totpURI } = (await enableRes.json()) as { totpURI: string };
  const totpSecret = `base32:${new URL(totpURI).searchParams.get("secret")}`;
  const verifyRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: preCookie,
      },
      body: JSON.stringify({
        code: generateTotpCode(totpSecret),
        trustDevice: false,
      }),
    }),
  );
  expect(verifyRes.status).toBe(200);
  const cookie = extractCookiePair(
    verifyRes.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  return { cookie, totpSecret };
}

async function sessionContext(cookie: string): Promise<AuthenticatedContext> {
  return authService.requireAuthenticatedSession(
    new Headers({ cookie }),
    `req-${randomBytes(4).toString("hex")}`,
  );
}

type InviteGrant = {
  role: "admin" | "staff";
  scopeType: "org" | "desk" | "own" | "assigned" | "commercial" | "technical";
  scopeKey: string;
};

async function enrollInvitedUser(input: {
  ownerCtx: AuthenticatedContext;
  orgAdminCtx: AuthenticatedContext;
  email: string;
  name: string;
  password: string;
  accountTier: "admin" | "staff";
  grant: InviteGrant;
}): Promise<{ cookie: string; userId: string; ctx: AuthenticatedContext }> {
  const invitation = await authService.createInvitation(input.ownerCtx, {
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
    const confirmed = await authService.confirmAdminInvitation(
      input.orgAdminCtx,
      {
        invitationId: invitation.invitationId,
        proposalHash: invitation.proposalHash,
        decision: "approved",
      },
    );
    if (confirmed.approvalStatus !== "approved") {
      throw new Error("desk admin invitation was not approved");
    }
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
  return { cookie: activated.cookie, userId: accepted.userId, ctx };
}

const docV1 = (text: string) => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

async function resetM03Tables() {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    await client.query(`
      TRUNCATE TABLE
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
      RESTART IDENTITY CASCADE
    `);
    await client.query("RESET ROLE");
    await client.query("SET ROLE audit_owner");
    await client.query("TRUNCATE TABLE audit.audit_events RESTART IDENTITY");
    await client.query("RESET ROLE");
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

let ownerCtx: AuthenticatedContext;
let orgAdminCtx: AuthenticatedContext;
let orgAdminCookie: string;
let deskAdminCookie: string;
let deskAdminCtx: AuthenticatedContext;
let staffOwnCookie: string;
let staffOwnCtx: AuthenticatedContext;
let staffOwnUserId: string;
let staffOtherOwnerCtx: AuthenticatedContext;
let staffOtherOwnerCookie: string;
let staffDeskCtx: AuthenticatedContext;
let staffAssignedCtx: AuthenticatedContext;
let staffAssignedCookie: string;

describe("M03 staff ownership and scope regression matrix", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M03 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    process.env.CMS_AUTH_SECRET = testSecret;

    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    // Wave 1: the service layers assume the full chain (assignments seam,
    // worker grants); apply 006-009 so this suite is order-independent.
    await applyM04AssignmentsReviewsMigration(migratorPool);
    await applyM04ApprovalMigration(migratorPool);
    await applyM04SchedulesFreezeMigration(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    // Batch 2: the service serializes v3 manifest columns on every
    // revision insert, so 011-014 must precede any service call.
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);
    await resetM03Tables();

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

    // Owner + org Admin are provisioned through the M01 ceremonies.
    const ownerSecret = generateBase32Secret();
    const owner = await authService.bootstrapOwner({
      email: "scope-owner@infobanglibali.test",
      name: "Wayan Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["OWNR-SC-1"],
    });
    const orgAdminSecret = generateBase32Secret();
    await authService.provisionFirstAdmin({
      ownerUserId: owner.userId,
      email: "scope-orgadmin@infobanglibali.test",
      name: "Made Org Admin",
      password: "OrgAdminStrongPassword!99",
      totpSecret: orgAdminSecret,
      backupCodes: ["ADMN-SC-1"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    const ownerAuth = await signInWithMfa(
      "scope-owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    ownerCtx = await sessionContext(ownerAuth.cookie);
    const orgAdminAuth = await signInWithMfa(
      "scope-orgadmin@infobanglibali.test",
      "OrgAdminStrongPassword!99",
      orgAdminSecret,
    );
    orgAdminCookie = orgAdminAuth.cookie;
    orgAdminCtx = await sessionContext(orgAdminAuth.cookie);

    // Desk-scoped Admin is approved independently by the org Admin.
    const deskAdmin = await enrollInvitedUser({
      ownerCtx,
      orgAdminCtx,
      email: "scope-deskadmin@infobanglibali.test",
      name: "Nyoman Desk Admin",
      password: "DeskAdminStrongPassword!99",
      accountTier: "admin",
      grant: {
        role: "admin",
        scopeType: "desk",
        scopeKey: "desk:bangli",
      },
    });
    deskAdminCookie = deskAdmin.cookie;
    deskAdminCtx = deskAdmin.ctx;

    const staffOwn = await enrollInvitedUser({
      ownerCtx,
      orgAdminCtx,
      email: "scope-own-staff@infobanglibali.test",
      name: "Ayun Own Staff",
      password: "OwnStaffStrongPassword!99",
      accountTier: "staff",
      grant: { role: "staff", scopeType: "own", scopeKey: "own" },
    });
    staffOwnCookie = staffOwn.cookie;
    staffOwnCtx = staffOwn.ctx;
    staffOwnUserId = staffOwn.userId;

    const staffOtherOwner = await enrollInvitedUser({
      ownerCtx,
      orgAdminCtx,
      email: "scope-other-owner@infobanglibali.test",
      name: "Ketut Other Owner",
      password: "OtherOwnerStrongPassword!99",
      accountTier: "staff",
      grant: { role: "staff", scopeType: "own", scopeKey: "own" },
    });
    staffOtherOwnerCookie = staffOtherOwner.cookie;
    staffOtherOwnerCtx = staffOtherOwner.ctx;

    const staffDesk = await enrollInvitedUser({
      ownerCtx,
      orgAdminCtx,
      email: "scope-desk-staff@infobanglibali.test",
      name: "Gede Desk Staff",
      password: "DeskStaffStrongPassword!99",
      accountTier: "staff",
      grant: {
        role: "staff",
        scopeType: "desk",
        scopeKey: "desk:bangli",
      },
    });
    staffDeskCtx = staffDesk.ctx;

    const staffAssigned = await enrollInvitedUser({
      ownerCtx,
      orgAdminCtx,
      email: "scope-assigned-staff@infobanglibali.test",
      name: "Luh Assigned Staff",
      password: "AssignedStaffStrongPassword!99",
      accountTier: "staff",
      grant: {
        role: "staff",
        scopeType: "assigned",
        scopeKey: "assigned",
      },
    });
    staffAssignedCookie = staffAssigned.cookie;
    staffAssignedCtx = staffAssigned.ctx;
  }, 180_000);

  afterAll(async () => {
    await resetM03Tables().catch(() => undefined);
    try {
      await getCmsRuntime().pool.end();
    } catch {
      // The runtime may never have been initialized if an early test failed.
    }
    await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
  });

  it("allows staff to create, read and edit drafts they own", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "scope-own-create-1",
      deskScopeKey: "desk:gianyar",
      title: "Draft milik staff",
    });
    const meta = await authService.getArticle(staffOwnCtx, created.id);
    expect(meta.ownerUserId).toBe(staffOwnUserId);
    expect(meta.slug).toBe("scope-own-create-1");

    const revision = await authService.getRevision(staffOwnCtx, created.id, 1);
    expect(revision.revisionNo).toBe(1);
    expect(revision.content).toBeDefined();

    const saved = await authService.saveRevision(staffOwnCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Isi yang disunting pemilik."),
      metadata: { title: "Draft milik staff" },
    });
    expect(saved.revisionNo).toBe(2);
    expect(saved.version).toBe(2);

    const history = await authService.listRevisions(staffOwnCtx, created.id, {
      limit: 10,
    });
    expect(history.items.map((item) => item.revisionNo)).toEqual([2, 1]);

    const preview = await authService.getPreview(staffOwnCtx, created.id);
    expect(preview.revisionNo).toBe(2);
    expect(preview.draftState).toBe(true);
  });

  it("denies staff reading or editing a draft owned by another staff member", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "scope-own-cross-owner",
      deskScopeKey: "desk:bangli",
      title: "Milik staff lain",
    });

    await expect(
      authService.getArticle(staffOtherOwnerCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getRevision(staffOtherOwnerCtx, created.id, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.listRevisions(staffOtherOwnerCtx, created.id, { limit: 10 }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getPreview(staffOtherOwnerCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.diffRevisions(staffOtherOwnerCtx, created.id, 1, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(staffOtherOwnerCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Percobaan lintas pemilik."),
        metadata: { title: "Milik staff lain" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    const stillOne = await authService.listRevisions(staffOwnCtx, created.id, {
      limit: 10,
    });
    expect(stillOne.items).toHaveLength(1);
  });

  it("denies desk-scoped staff access to drafts from another desk", async () => {
    const ownDesk = await authService.createArticle(staffOwnCtx, {
      slug: "scope-desk-own-bangli",
      deskScopeKey: "desk:bangli",
      title: "Berita bangli",
    });
    const otherDesk = await authService.createArticle(orgAdminCtx, {
      slug: "scope-desk-other-gianyar",
      deskScopeKey: "desk:gianyar",
      title: "Berita gianyar",
    });

    // M04-00 R0-4: same-desk Staff without creator/contributor/author relation
    // or a live assignment is denied; the desk grant alone is insufficient.
    await expect(
      authService.getArticle(staffDeskCtx, ownDesk.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    // Different desk is denied for read and edit.
    await expect(
      authService.getArticle(staffDeskCtx, otherDesk.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(staffDeskCtx, otherDesk.id, {
        expectedVersion: 1,
        baseRevisionId: otherDesk.workingRevisionId,
        content: docV1("Percobaan lintas desk."),
        metadata: { title: "Berita gianyar" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    // A desk-scoped staff cannot create outside their desk either.
    await expect(
      authService.createArticle(staffDeskCtx, {
        slug: "scope-desk-create-gianyar",
        deskScopeKey: "desk:gianyar",
        title: "Percobaan buat lintas desk",
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
  });

  it("denies staff with an assigned grant until a real assignment exists", async () => {
    const created = await authService.createArticle(orgAdminCtx, {
      slug: "scope-assigned-target",
      deskScopeKey: "desk:bangli",
      title: "Belum ditugaskan",
    });

    await expect(
      authService.createArticle(staffAssignedCtx, {
        slug: "scope-assigned-create",
        deskScopeKey: "desk:bangli",
        title: "Tidak boleh tanpa penugasan",
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getArticle(staffAssignedCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getRevision(staffAssignedCtx, created.id, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(staffAssignedCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Tidak ada penugasan."),
        metadata: { title: "Belum ditugaskan" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    const listed = await authService.listArticles(staffAssignedCtx, {
      limit: 10,
      scope: "own",
    });
    expect(listed.items).toHaveLength(0);
    expect(listed.nextCursor).toBeNull();
  });

  it("limits desk Admins to their desk while org Admins see all desks", async () => {
    const bangli = await authService.createArticle(staffOwnCtx, {
      slug: "scope-admin-bangli",
      deskScopeKey: "desk:bangli",
      title: "Bangli untuk admin",
    });
    const gianyar = await authService.createArticle(orgAdminCtx, {
      slug: "scope-admin-gianyar",
      deskScopeKey: "desk:gianyar",
      title: "Gianyar untuk admin",
    });

    // Desk Admin: in scope read + edit.
    await expect(
      authService.getArticle(deskAdminCtx, bangli.id),
    ).resolves.toMatchObject({ slug: "scope-admin-bangli" });
    const deskSaved = await authService.saveRevision(deskAdminCtx, bangli.id, {
      expectedVersion: 1,
      baseRevisionId: bangli.workingRevisionId,
      content: docV1("Disunting admin desk."),
      metadata: { title: "Bangli untuk admin" },
    });
    expect(deskSaved.version).toBe(2);

    // Desk Admin: out of scope read + edit.
    await expect(
      authService.getArticle(deskAdminCtx, gianyar.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(deskAdminCtx, gianyar.id, {
        expectedVersion: 1,
        baseRevisionId: gianyar.workingRevisionId,
        content: docV1("Percobaan admin desk lain."),
        metadata: { title: "Gianyar untuk admin" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    // Desk Admin list is filtered to the desk.
    const deskList = await authService.listArticles(deskAdminCtx, {
      limit: 50,
      scope: "desk",
    });
    expect(deskList.items.length).toBeGreaterThan(0);
    expect(
      deskList.items.every((item) => item.deskScopeKey === "desk:bangli"),
    ).toBe(true);
    expect(deskList.items.map((item) => item.id)).not.toContain(gianyar.id);

    // Org Admin: read across desks and edit an out-of-desk article.
    await expect(
      authService.getArticle(orgAdminCtx, gianyar.id),
    ).resolves.toMatchObject({ slug: "scope-admin-gianyar" });
    await expect(
      authService.getArticle(orgAdminCtx, bangli.id),
    ).resolves.toMatchObject({ slug: "scope-admin-bangli" });
    const orgSaved = await authService.saveRevision(orgAdminCtx, gianyar.id, {
      expectedVersion: 1,
      baseRevisionId: gianyar.workingRevisionId,
      content: docV1("Disunting admin organisasi."),
      metadata: { title: "Gianyar untuk admin" },
    });
    expect(orgSaved.version).toBe(2);

    const orgList = await authService.listArticles(orgAdminCtx, {
      limit: 50,
      scope: "all",
    });
    const listedIds = orgList.items.map((item) => item.id);
    expect(listedIds).toContain(bangli.id);
    expect(listedIds).toContain(gianyar.id);
  });

  it("gives the Owner metadata oversight only, never draft content", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "scope-owner-oversight",
      deskScopeKey: "desk:bangli",
      title: "Draf untuk pengawasan owner",
    });

    const meta = await authService.getArticle(ownerCtx, created.id);
    expect(meta.slug).toBe("scope-owner-oversight");
    expect(meta).not.toHaveProperty("content");

    const listed = await authService.listArticles(ownerCtx, {
      limit: 50,
      scope: "all",
    });
    expect(listed.items.map((item) => item.id)).toContain(created.id);
    expect(listed.items.every((item) => !("content" in item))).toBe(true);

    await expect(
      authService.getRevision(ownerCtx, created.id, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.listRevisions(ownerCtx, created.id, { limit: 10 }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getPreview(ownerCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.diffRevisions(ownerCtx, created.id, 1, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    // Owner cannot create or edit article content at all.
    await expect(
      authService.createArticle(ownerCtx, {
        slug: "scope-owner-create",
        deskScopeKey: "desk:bangli",
        title: "Tidak boleh",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      authService.saveRevision(ownerCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Owner tidak boleh menulis."),
        metadata: { title: "Draf untuk pengawasan owner" },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("rejects unauthenticated HTTP calls on every article route with 401", async () => {
    const created = await authService.createArticle(orgAdminCtx, {
      slug: "scope-route-anon",
      deskScopeKey: "desk:bangli",
      title: "Rute anonim",
    });
    const id = created.id;
    const params = { params: Promise.resolve({ id }) };
    const revParams = { params: Promise.resolve({ id, revNo: "1" }) };

    const responses = await Promise.all([
      createArticleRoute(
        req("/api/v1/articles", {
          method: "POST",
          body: {
            slug: "scope-anon-create",
            deskScopeKey: "desk:bangli",
            title: "Anon",
          },
        }),
      ),
      listArticlesRoute(req("/api/v1/articles?scope=own")),
      getArticleRoute(req(`/api/v1/articles/${id}`), params),
      saveRevisionRoute(
        req(`/api/v1/articles/${id}/revisions`, {
          method: "POST",
          ifMatch: "1",
          body: {
            expectedVersion: 1,
            baseRevisionId: created.workingRevisionId,
            content: docV1("Anon."),
            metadata: { title: "Anon" },
          },
        }),
        params,
      ),
      listRevisionsRoute(req(`/api/v1/articles/${id}/revisions`), params),
      getRevisionRoute(req(`/api/v1/articles/${id}/revisions/1`), revParams),
      getPreviewRoute(req(`/api/v1/articles/${id}/preview`), params),
      diffRoute(req(`/api/v1/articles/${id}/diff?from=1&to=2`), params),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(401);
    }
  });

  it("rejects malformed identifiers and cursors at the HTTP edge", async () => {
    const created = await authService.createArticle(orgAdminCtx, {
      slug: "scope-route-invalid",
      deskScopeKey: "desk:bangli",
      title: "Rute tidak valid",
    });
    const params = { params: Promise.resolve({ id: "not-a-uuid" }) };
    const invalidId = await getArticleRoute(
      req("/api/v1/articles/not-a-uuid", { cookie: orgAdminCookie }),
      params,
    );
    expect(invalidId.status).toBe(400);

    const invalidRevision = await getRevisionRoute(
      req(`/api/v1/articles/${created.id}/revisions/abc`, {
        cookie: orgAdminCookie,
      }),
      { params: Promise.resolve({ id: created.id, revNo: "abc" }) },
    );
    expect(invalidRevision.status).toBe(400);

    const invalidCursor = await listArticlesRoute(
      req("/api/v1/articles?scope=all&cursor=not-base64", {
        cookie: orgAdminCookie,
      }),
    );
    expect(invalidCursor.status).toBe(422);

    const invalidPreview = await getPreviewRoute(
      req(`/api/v1/articles/${created.id}/preview?revision=0`, {
        cookie: orgAdminCookie,
      }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(invalidPreview.status).toBe(422);
  });

  it("forwards the caller identity so routes deny cross-owner reads", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "scope-route-cross-owner",
      deskScopeKey: "desk:bangli",
      title: "Rute lintas pemilik",
    });
    const res = await getArticleRoute(
      req(`/api/v1/articles/${created.id}`, {
        cookie: staffOtherOwnerCookie,
      }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("SCOPE_DENIED");

    // A desk Admin in scope may read it through the same route.
    const allowed = await getArticleRoute(
      req(`/api/v1/articles/${created.id}`, { cookie: deskAdminCookie }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(allowed.status).toBe(200);
    const allowedBody = (await allowed.json()) as { data: { slug: string } };
    expect(allowedBody.data.slug).toBe("scope-route-cross-owner");

    // Sanity: the staff owner cookie also works through HTTP.
    const ownRes = await getArticleRoute(
      req(`/api/v1/articles/${created.id}`, { cookie: staffOwnCookie }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(ownRes.status).toBe(200);

    // The assigned staff cookie remains denied through HTTP.
    const assignedRes = await getArticleRoute(
      req(`/api/v1/articles/${created.id}`, { cookie: staffAssignedCookie }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(assignedRes.status).toBe(403);
  });

  it("denies a staff member holding only an own grant access to another staff member's desk article", async () => {
    // Staff-A (grant: own) owns a desk:bangli draft.
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "scope-own-grant-vs-desk-article",
      deskScopeKey: "desk:bangli",
      title: "Draf staff A di desk bangli",
    });

    // Staff-B holds only an `own` grant, so owner mismatch denies both read and
    // edit even though the article sits in a normal desk.
    await expect(
      authService.getArticle(staffOtherOwnerCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(staffOtherOwnerCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Percobaan dengan grant own saja."),
        metadata: { title: "Draf staff A di desk bangli" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    // No write slipped through.
    const history = await authService.listRevisions(staffOwnCtx, created.id, {
      limit: 10,
    });
    expect(history.items).toHaveLength(1);
  });

  it("denies a desk:other staff member access to a desk:bangli article from another staff member", async () => {
    // Staff-B holds an explicit `desk:gianyar` grant.
    const otherDeskStaff = await enrollInvitedUser({
      ownerCtx,
      orgAdminCtx,
      email: "scope-other-desk-staff@infobanglibali.test",
      name: "Putu Other Desk Staff",
      password: "OtherDeskStaffStrongPassword!99",
      accountTier: "staff",
      grant: {
        role: "staff",
        scopeType: "desk",
        scopeKey: "desk:gianyar",
      },
    });

    // R0-4 negative control: a matching desk grant alone is not enough. The
    // org-Admin-created article has no creator/contributor/author relation to
    // otherDeskStaff and no assignment, so read must be denied.
    const gianyar = await authService.createArticle(orgAdminCtx, {
      slug: "scope-desk-other-control-gianyar",
      deskScopeKey: "desk:gianyar",
      title: "Berita gianyar kontrol",
    });
    await expect(
      authService.getArticle(otherDeskStaff.ctx, gianyar.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    // Positive control (R0-4 own relation): the same Staff reads an article
    // they created, in the same desk:gianyar scope.
    const owned = await authService.createArticle(otherDeskStaff.ctx, {
      slug: "scope-desk-other-owned-gianyar",
      deskScopeKey: "desk:gianyar",
      title: "Draf milik other desk staff",
    });
    await expect(
      authService.getArticle(otherDeskStaff.ctx, owned.id),
    ).resolves.toMatchObject({ slug: "scope-desk-other-owned-gianyar" });

    // Staff-A owns a desk:bangli draft; the desk:gianyar grant must not reach it.
    const bangli = await authService.createArticle(staffOwnCtx, {
      slug: "scope-desk-other-vs-bangli",
      deskScopeKey: "desk:bangli",
      title: "Draf staff A di desk bangli",
    });
    await expect(
      authService.getArticle(otherDeskStaff.ctx, bangli.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(otherDeskStaff.ctx, bangli.id, {
        expectedVersion: 1,
        baseRevisionId: bangli.workingRevisionId,
        content: docV1("Percobaan lintas desk."),
        metadata: { title: "Draf staff A di desk bangli" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    const history = await authService.listRevisions(staffOwnCtx, bangli.id, {
      limit: 10,
    });
    expect(history.items).toHaveLength(1);
  }, 120_000);

  it("denies a desk:bangli staff member another staff member's same-desk article (R0-4 own-or-assigned)", async () => {
    // M04-00 R0-4 supersedes the M03 same-desk collaboration semantic for
    // Staff: an explicit desk grant does not widen access. Only the owner, a
    // working-revision contributor/author, or a live assignment is allowed.
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "scope-same-desk-collaboration",
      deskScopeKey: "desk:bangli",
      title: "Kolaborasi satu desk",
    });

    await expect(
      authService.getArticle(staffDeskCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(staffDeskCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Percobaan rekan satu desk."),
        metadata: { title: "Kolaborasi satu desk" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getPreview(staffDeskCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.listRevisions(staffDeskCtx, created.id, { limit: 10 }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.diffRevisions(staffDeskCtx, created.id, 1, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    const listed = await authService.listArticles(staffDeskCtx, {
      limit: 50,
      scope: "desk",
    });
    expect(listed.items.map((item) => item.id)).not.toContain(created.id);

    // The owner still reads and edits their own draft.
    await expect(
      authService.getArticle(staffOwnCtx, created.id),
    ).resolves.toMatchObject({ slug: "scope-same-desk-collaboration" });
    const saved = await authService.saveRevision(staffOwnCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Disunting pemilik."),
      metadata: { title: "Kolaborasi satu desk" },
    });
    expect(saved.version).toBe(2);
    expect(saved.revisionNo).toBe(2);
  });
});

function req(
  path: string,
  options: {
    method?: string;
    cookie?: string;
    origin?: string | null;
    ifMatch?: string;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers();
  if (options.cookie) headers.set("cookie", options.cookie);
  if (options.origin !== null)
    headers.set("origin", options.origin ?? CMS_ORIGIN);
  if (options.ifMatch) headers.set("if-match", options.ifMatch);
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
