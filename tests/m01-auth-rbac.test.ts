import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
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
  createServerDatabasePool,
  roleGrants,
  systemInitializationState,
  users,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  AuthHttpError,
  assertSameOriginAndCsrf,
  createCmsAuth,
  createM01AuthService,
  verifyArticleRevisionIntegrity,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import { POST as acceptInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/accept/route.js";
import { POST as confirmInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/[invitationId]/confirm/route.js";
import { POST as createInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/route.js";
import { GET as getMeRoute } from "../apps/cms/src/app/api/v1/me/route.js";
import { POST as switchRoleRoute } from "../apps/cms/src/app/api/v1/session/active-role/route.js";
import { POST as stepUpRoute } from "../apps/cms/src/app/api/v1/session/step-up/route.js";
import { POST as accountPolicyRoute } from "../apps/cms/src/app/api/v1/users/[id]/account-policy-changes/route.js";
import { POST as approveAuthzRoute } from "../apps/cms/src/app/api/v1/users/[id]/authorization-changes/[changeId]/approve/route.js";
import { PUT as putGrantsRoute } from "../apps/cms/src/app/api/v1/users/[id]/grants/route.js";
import { POST as revokeUserSessionsRoute } from "../apps/cms/src/app/api/v1/users/[id]/sessions/revoke/route.js";
import { GET as listAuditRoute } from "../apps/cms/src/app/api/v1/audit/route.js";
import { withCmsRoute } from "../apps/cms/src/lib/http.js";
import type { CmsRuntime } from "../apps/cms/src/lib/runtime.js";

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
let portalPool: Pool;
let workerPool: Pool;
let auditWriterPool: Pool;
let db: CmsDatabase;
let auth: CmsAuth;
let authService: M01AuthService;
let runtime: CmsRuntime;
let baseTimeMs = Date.now();
let currentTime = new Date(baseTimeMs);
const testSecret = randomBytes(32).toString("hex");

async function signInWithMfa(
  email: string,
  password: string,
  totpSecret: string,
): Promise<{ cookie: string; userId: string }> {
  const signInRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
      },
      body: JSON.stringify({ email, password }),
    }),
  );
  expect(signInRes.status).toBe(200);
  const signInJson = (await signInRes.json()) as {
    twoFactorRedirect?: boolean;
    user?: { id: string };
  };
  expect(signInJson.twoFactorRedirect).toBe(true);

  const setCookies1 = signInRes.headers.getSetCookie();
  const pre2faSession = extractCookiePair(
    setCookies1,
    "better-auth.session_token",
  );
  expect(
    pre2faSession === null || pre2faSession === "better-auth.session_token=",
  ).toBe(true);
  const twoFactorCookieHeader = mergeCookieHeader("", setCookies1);

  const totpCode = generateTotpCode(totpSecret);
  const verifyRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: twoFactorCookieHeader,
      },
      body: JSON.stringify({ code: totpCode, trustDevice: false }),
    }),
  );
  expect(verifyRes.status).toBe(200);
  const verifyJson = (await verifyRes.json()) as { user: { id: string } };
  const setCookies2 = verifyRes.headers.getSetCookie();
  const sessionCookie = extractCookiePair(
    setCookies2,
    "better-auth.session_token",
  );
  expect(sessionCookie).toBeTruthy();
  return { cookie: sessionCookie!, userId: verifyJson.user.id };
}

async function acceptAndEnrollTotp(token: string, password: string) {
  const acc = await authService.acceptInvitation({
    token,
    password,
    requestId: `req-acc-${randomBytes(4).toString("hex")}`,
  });
  const s = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email: acc.email, password }),
    }),
  );
  expect(s.status).toBe(200);
  const preCookie = extractCookiePair(
    s.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  expect(preCookie).toBeTruthy();

  await expect(
    authService.requireAuthenticatedSession(
      new Headers({ cookie: preCookie }),
      "req-pre-mfa",
    ),
  ).rejects.toMatchObject({ status: 403, code: "MFA_REQUIRED" });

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
  const secretParam = new URL(totpURI).searchParams.get("secret")!;
  const totpSecret = `base32:${secretParam}`;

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
  return {
    userId: acc.userId,
    homeGrantId: acc.homeGrantId,
    email: acc.email,
    totpSecret,
    cookie,
  };
}

function makeCmsRequest(
  pathName: string,
  options: {
    method?: string;
    cookie?: string;
    origin?: string | null;
    secFetchSite?: string;
    ifMatch?: string;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers();
  if (options.cookie) headers.set("cookie", options.cookie);
  if (options.origin !== null) {
    headers.set("origin", options.origin ?? CMS_ORIGIN);
  }
  if (options.secFetchSite) headers.set("sec-fetch-site", options.secFetchSite);
  if (options.ifMatch) headers.set("if-match", options.ifMatch);
  if (options.body !== undefined)
    headers.set("content-type", "application/json");
  return new Request(`${CMS_ORIGIN}${pathName}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  });
}

async function resetM01SyntheticTables() {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    await client.query(`
      TRUNCATE TABLE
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

describe("M01-RA Three-Role Single-Owner PostgreSQL integration", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    const portalUrl = process.env.PORTAL_READER_DATABASE_URL;
    const workerUrl = process.env.WORKER_PUBLISHER_DATABASE_URL;
    const auditUrl = process.env.AUDIT_WRITER_DATABASE_URL;
    if (!migratorUrl || !cmsUrl || !portalUrl || !workerUrl || !auditUrl) {
      throw new Error(
        "Run M01 tests through scripts/with-local-env.mjs m01-test.",
      );
    }

    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    portalPool = new Pool({ connectionString: portalUrl, max: 1 });
    workerPool = new Pool({ connectionString: workerUrl, max: 1 });
    auditWriterPool = new Pool({ connectionString: auditUrl, max: 1 });

    await applyM01AuthMigration(migratorPool);
    await applyM01AuthMigration(migratorPool);
    // Full chain for order-independence: later suites grant worker_publisher
    // revalidation reads (008/009); without them this suite's expectations
    // would depend on which suite ran first on the shared disposable DB.
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await applyM04AssignmentsReviewsMigration(migratorPool);
    await applyM04ApprovalMigration(migratorPool);
    await applyM04SchedulesFreezeMigration(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    await resetM01SyntheticTables();

    const poolPair = createServerDatabasePool(cmsUrl);
    db = poolPair.db;
    cmsPool = poolPair.pool;

    auth = createCmsAuth({
      db,
      secret: testSecret,
      baseURL: CMS_ORIGIN,
      trustedOrigins: [CMS_ORIGIN],
      secureCookies: false,
      enableNextCookies: false,
      clock: () => currentTime,
    });
    authService = createM01AuthService({
      db,
      auth,
      secret: testSecret,
      secureCookies: false,
      clock: () => currentTime,
    });
    runtime = {
      db,
      pool: cmsPool,
      auth,
      authService,
      allowedOrigins: [CMS_ORIGIN],
      baseURL: CMS_ORIGIN,
      trustProxyHeaders: false,
    };
  });

  afterAll(async () => {
    await resetM01SyntheticTables().catch(() => undefined);
    await Promise.allSettled([
      migratorPool?.end(),
      cmsPool?.end(),
      portalPool?.end(),
      workerPool?.end(),
      auditWriterPool?.end(),
    ]);
  });

  it("enforces single-Owner bootstrap, first-Admin ceremony, fixed Staff/Admin onboarding, Owner-only role switch, Admin confirmation, and DB isolation", async () => {
    baseTimeMs = Date.now();
    currentTime = new Date(baseTimeMs);

    // 1. Public sign-up is disabled (invitation-only AUTH-01)
    const signUpRes = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: CMS_ORIGIN,
        },
        body: JSON.stringify({
          email: "intruder@example.org",
          name: "Intruder",
          password: "LongSecurePassword!123",
        }),
      }),
    );
    expect(signUpRes.status).toBeGreaterThanOrEqual(400);

    // First-Admin ceremony before Owner fails closed
    await expect(
      authService.provisionFirstAdmin({
        email: "admin1@infobanglibali.test",
        name: "First Admin",
        password: "Admin1StrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["ADMIN1-11111"],
        grant: { role: "admin", scopeType: "org", scopeKey: "org" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "OWNER_BOOTSTRAP_REQUIRED" });

    // 2. Out-of-band bootstrap Owner (strictly single-Owner & one-time)
    const ownerSecret = generateBase32Secret();
    const owner = await authService.bootstrapOwner({
      email: "owner@infobanglibali.test",
      name: "Wayan Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["BACKUP-11111", "BACKUP-22222"],
    });
    expect(owner.userId).toBeTruthy();

    await expect(
      authService.bootstrapOwner({
        email: "owner2@infobanglibali.test",
        name: "Second Owner",
        password: "Owner2StrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["BACKUP-33333"],
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "BOOTSTRAP_ALREADY_INITIALIZED",
    });

    // Controlled first-Admin initial ceremony (one-time out-of-band)
    const admin1Secret = generateBase32Secret();
    const admin1 = await authService.provisionFirstAdmin({
      ownerUserId: owner.userId,
      email: "admin1@infobanglibali.test",
      name: "Made Admin",
      password: "Admin1StrongPassword!99",
      totpSecret: admin1Secret,
      backupCodes: ["ADMIN1-22222"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    expect(admin1.userId).toBeTruthy();

    // Repeat first-Admin ceremony rejected permanently
    await expect(
      authService.provisionFirstAdmin({
        ownerUserId: owner.userId,
        email: "admin2@infobanglibali.test",
        name: "Bypass Admin",
        password: "Admin2StrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["ADMIN2-11111"],
        grant: { role: "admin", scopeType: "org", scopeKey: "org" },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "FIRST_ADMIN_ALREADY_INITIALIZED",
    });

    const [initStateRow] = await db.select().from(systemInitializationState);
    expect(initStateRow?.ownerUserId).toBe(owner.userId);
    expect(initStateRow?.firstAdminUserId).toBe(admin1.userId);

    const ownerAuth = await signInWithMfa(
      "owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    const admin1Auth = await signInWithMfa(
      "admin1@infobanglibali.test",
      "Admin1StrongPassword!99",
      admin1Secret,
    );

    // SEC-04: Forged CSRF / untrusted Origin & cross-site Sec-Fetch-Site must be denied
    expect(() =>
      assertSameOriginAndCsrf(
        makeCmsRequest("/api/v1/users/invitations", {
          method: "POST",
          origin: "https://evil.example",
          body: {},
        }),
        [CMS_ORIGIN],
      ),
    ).toThrowError(AuthHttpError);

    const csrfRes = await withCmsRoute(
      makeCmsRequest("/api/v1/users/invitations", {
        method: "POST",
        cookie: ownerAuth.cookie,
        origin: "https://attacker.invalid",
        body: { email: "x@example.org" },
      }),
      async () => {
        throw new Error("Should not reach route handler");
      },
      runtime,
    );
    expect(csrfRes.status).toBe(403);

    // 3. Owner directly invites fixed Staff (with fresh MFA) -> immediate 201 token
    const staffInv = await authService.createInvitation(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerAuth.cookie }),
        "req-inv-staff",
      ),
      {
        email: "maya.staff@infobanglibali.test",
        name: "Maya Staff",
        accountTier: "staff",
        switchEligible: false,
        grants: [
          { role: "staff", scopeType: "desk", scopeKey: "desk:bangli" },
          { role: "staff", scopeType: "own", scopeKey: "own" },
        ],
        homeGrantIndex: 1,
        expiresInHours: 72,
      },
    );
    expect(staffInv.approvalRequired).toBe(false);
    expect(staffInv.token).toBeTruthy();

    const staff = await acceptAndEnrollTotp(
      staffInv.token!,
      "MayaStaffPass!2026",
    );

    // Replay invitation token fails
    await expect(
      authService.acceptInvitation({
        token: staffInv.token!,
        password: "MayaStaffPass!2026",
        requestId: "req-accept-staff-replay",
      }),
    ).rejects.toThrowError(AuthHttpError);

    const staffCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: staff.cookie }),
      "req-staff-ok",
    );
    expect(staffCtx.activeGrant.role).toBe("staff");

    // SEC-03: Staff accessing another user's draft -> denied without disclosure
    expect(() =>
      authService.authorizeScopedObjectAccess(
        staffCtx,
        "article.read",
        { ownerId: admin1.userId },
        { id: "secret-draft-id", title: "Confidential Draft" },
      ),
    ).toThrowError(AuthHttpError);

    // Fixed Staff denied role switching
    await expect(
      authService.switchActiveRole(staffCtx, {
        grantId: owner.homeGrantId,
      }),
    ).rejects.toMatchObject({ status: 403, code: "SWITCH_NOT_ELIGIBLE" });

    // Fixed Admin denied role switching and denied initiating invitations
    const admin1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: admin1Auth.cookie }),
      "req-admin1-ok",
    );
    await expect(
      authService.switchActiveRole(admin1Ctx, { grantId: owner.homeGrantId }),
    ).rejects.toMatchObject({ status: 403, code: "SWITCH_NOT_ELIGIBLE" });

    await expect(
      authService.createInvitation(admin1Ctx, {
        email: "blocked.by.admin@infobanglibali.test",
        name: "Unauthorized",
        accountTier: "staff",
        switchEligible: false,
        grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      }),
    ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });

    // 4. Owner invites additional Admin -> pending confirmation (no token yet), Admin #1 confirms -> activates token
    const admin2Inv = await authService.createInvitation(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerAuth.cookie }),
        "req-inv-admin2",
      ),
      {
        email: "admin2@infobanglibali.test",
        name: "Kadek Admin",
        accountTier: "admin",
        switchEligible: false,
        grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
        homeGrantIndex: 0,
        expiresInHours: 48,
      },
    );
    expect(admin2Inv.approvalRequired).toBe(true);
    expect("token" in admin2Inv).toBe(false);

    // Owner cannot self-confirm Admin invitation
    await expect(
      authService.confirmAdminInvitation(
        await authService.requireAuthenticatedSession(
          new Headers({ cookie: ownerAuth.cookie }),
          "req-owner-self-confirm",
        ),
        {
          invitationId: admin2Inv.invitationId,
          proposalHash: admin2Inv.proposalHash,
          decision: "approved",
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });

    // Distinct Admin #1 confirms with fresh MFA
    const confirmedAdmin2 = await authService.confirmAdminInvitation(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: admin1Auth.cookie }),
        "req-admin1-confirm-admin2",
      ),
      {
        invitationId: admin2Inv.invitationId,
        proposalHash: admin2Inv.proposalHash,
        decision: "approved",
      },
    );
    expect(confirmedAdmin2.approvalStatus).toBe("approved");
    if (confirmedAdmin2.approvalStatus !== "approved") {
      throw new Error("Expected approved");
    }
    const admin2 = await acceptAndEnrollTotp(
      confirmedAdmin2.token,
      "Admin2StrongPassword!99",
    );
    expect(admin2.userId).toBeTruthy();

    // 5. Explicit out-of-band lower-role grants for Owner -> test role switch + rotation + stale tab + step-up return
    const [ownerStaffGrant] = await db
      .insert(roleGrants)
      .values({
        userId: owner.userId,
        role: "staff",
        scopeType: "own",
        scopeKey: "own",
        grantedByUserId: owner.userId,
      })
      .returning();

    const ownerMe = await authService.getMe(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerAuth.cookie }),
        "req-owner-me",
      ),
    );
    expect(ownerMe.allowedTargetGrants).toHaveLength(2);

    const ownerCookieTab1 = ownerAuth.cookie;
    const switchDown = await authService.switchActiveRole(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerCookieTab1 }),
        "req-owner-switch-down",
      ),
      { grantId: ownerStaffGrant!.id },
    );
    expect(switchDown.activeGrant.role).toBe("staff");
    const ownerAsStaffCookie = switchDown.setCookieHeader.split(";")[0]!;

    // Stale tab rejected (SEC-02)
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerCookieTab1 }),
        "req-stale-tab",
      ),
    ).rejects.toMatchObject({ status: 401, code: "SESSION_REVOKED" });

    // While active as Staff, Owner permissions (users.invite, roles.manage) & Admin permissions (governance.confirm) are denied
    const ownerAsStaffCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: ownerAsStaffCookie }),
      "req-owner-as-staff",
    );
    await expect(
      authService.authorizeCmsOperation(ownerAsStaffCtx, "users.invite"),
    ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });
    await expect(
      authService.authorizeCmsOperation(ownerAsStaffCtx, "governance.confirm"),
    ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });

    // Even if Owner creates a proposal and switches to an explicitly held Admin grant, same actor CANNOT confirm own proposal
    // First refresh MFA and return to Owner
    currentTime = new Date(baseTimeMs + 6 * 60 * 1000);
    await expect(
      authService.switchActiveRole(
        await authService.requireAuthenticatedSession(
          new Headers({ cookie: ownerAsStaffCookie }),
          "req-owner-stale-return",
        ),
        { grantId: owner.homeGrantId },
      ),
    ).rejects.toMatchObject({ status: 403, code: "STEP_UP_REQUIRED" });

    await authService.verifyStepUpMfa(
      new Headers({ cookie: ownerAsStaffCookie }),
      { code: generateTotpCode(ownerSecret) },
      "req-owner-stepup-return",
    );
    const switchUp = await authService.switchActiveRole(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerAsStaffCookie }),
        "req-owner-fresh-return",
      ),
      { grantId: owner.homeGrantId },
    );
    expect(switchUp.activeGrant.role).toBe("owner");
    const ownerCookieFresh = switchUp.setCookieHeader.split(";")[0]!;

    // 6. Promote Staff -> Admin (Owner proposes with fresh MFA -> Distinct Admin confirms -> Staff session invalidated + promoted to Admin)
    await authService.verifyStepUpMfa(
      new Headers({ cookie: ownerCookieFresh }),
      { code: generateTotpCode(ownerSecret) },
      "req-owner-promote-stepup",
    );
    const [staffRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, staff.userId));

    const promoProposal = await authService.proposeOrApplyAccountPolicyChange(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerCookieFresh }),
        "req-owner-promote",
      ),
      {
        targetUserId: staff.userId,
        accountTier: "admin",
        switchEligible: false,
        homeGrantId: null,
        grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
        reason:
          "Promote Maya from Staff to desk Admin with independent Admin confirmation.",
        expectedVersion: staffRow!.version,
      },
    );
    expect(promoProposal.mode).toBe("pending_approval");
    if (promoProposal.mode !== "pending_approval")
      throw new Error("Expected pending_approval");

    // Admin #1 refreshes MFA and confirms promotion
    await authService.verifyStepUpMfa(
      new Headers({ cookie: admin1Auth.cookie }),
      { code: generateTotpCode(admin1Secret) },
      "req-a1-stepup-confirm",
    );
    const approvalResult = await authService.approveAuthorizationChange(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: admin1Auth.cookie }),
        "req-a1-confirm",
      ),
      {
        targetUserId: staff.userId,
        changeId: promoProposal.changeId,
        proposalHash: promoProposal.proposalHash,
        decision: "approved",
      },
    );
    expect(approvalResult.decision).toBe("approved");
    expect(approvalResult.authzEpoch).toBe(2);

    // Replay approval fails
    await expect(
      authService.approveAuthorizationChange(
        await authService.requireAuthenticatedSession(
          new Headers({ cookie: admin1Auth.cookie }),
          "req-a1-replay",
        ),
        {
          targetUserId: staff.userId,
          changeId: promoProposal.changeId,
          proposalHash: promoProposal.proposalHash,
          decision: "approved",
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: "APPROVAL_REPLAY" });

    // Target's prior Staff session was invalidated on epoch bump
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: staff.cookie }),
        "req-staff-revoked",
      ),
    ).rejects.toMatchObject({ status: 401 });

    // Verify promoted user is now admin tier with non-switch-eligible & new active admin grant
    const [promotedRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, staff.userId));
    expect(promotedRow?.accountTier).toBe("admin");
    expect(promotedRow?.switchEligible).toBe(false);
    expect(promotedRow?.status).toBe("active");

    // 7. Owner directly demotes Admin #2 -> Staff and revokes sessions (with fresh MFA)
    const [admin2Row] = await db
      .select()
      .from(users)
      .where(eq(users.id, admin2.userId));
    const demoteRes = await authService.proposeOrApplyAccountPolicyChange(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerCookieFresh }),
        "req-owner-demote",
      ),
      {
        targetUserId: admin2.userId,
        accountTier: "staff",
        switchEligible: false,
        homeGrantId: null,
        grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
        reason: "Demote desk Admin back to fixed Staff.",
        expectedVersion: admin2Row!.version,
      },
    );
    expect(demoteRes.mode).toBe("applied_immediately");

    // Suspend & reactivate: suspending is immediate, reactivating requires Admin confirmation
    const suspendRes = await authService.proposeOrApplyAccountPolicyChange(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerCookieFresh }),
        "req-owner-suspend",
      ),
      {
        targetUserId: admin2.userId,
        accountTier: "staff",
        switchEligible: false,
        homeGrantId: null,
        status: "suspended",
        reason: "Suspend inactive Staff account.",
        expectedVersion: (demoteRes as { version: number }).version,
      },
    );
    expect(suspendRes.mode).toBe("applied_immediately");
    if (suspendRes.mode === "applied_immediately") {
      expect(suspendRes.status).toBe("suspended");
    }

    // Re-login blocked while suspended
    const suspendedLogin = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: CMS_ORIGIN },
        body: JSON.stringify({
          email: admin2.email,
          password: "Admin2StrongPassword!99",
        }),
      }),
    );
    expect(
      extractCookiePair(
        suspendedLogin.headers.getSetCookie(),
        "better-auth.session_token",
      ),
    ).toBeNull();

    // Reactivating suspended account MUST go through pending Admin confirmation (never immediate)
    const reactivateProposal =
      await authService.proposeOrApplyAccountPolicyChange(
        await authService.requireAuthenticatedSession(
          new Headers({ cookie: ownerCookieFresh }),
          "req-owner-reactivate",
        ),
        {
          targetUserId: admin2.userId,
          accountTier: "staff",
          switchEligible: false,
          homeGrantId: null,
          status: "active",
          grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
          reason: "Restore Staff account with independent Admin confirmation.",
          expectedVersion: (suspendRes as { version: number }).version,
        },
      );
    expect(reactivateProposal.mode).toBe("pending_approval");

    // Owner session revocation on Admin #1 works directly with fresh MFA & invalidates Admin #1 cookie
    const [a1RowBeforeRevoke] = await db
      .select()
      .from(users)
      .where(eq(users.id, admin1.userId));
    const revokeRes = await authService.revokeUserSessions(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerCookieFresh }),
        "req-owner-revoke-a1",
      ),
      {
        targetUserId: admin1.userId,
        reason: "Force re-login rotation test.",
        expectedVersion: a1RowBeforeRevoke!.version,
      },
    );
    expect(revokeRes.revokedSessionCount).toBeGreaterThanOrEqual(1);
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: admin1Auth.cookie }),
        "req-a1-post-revoke",
      ),
    ).rejects.toMatchObject({ status: 401 });

    // SEC-01: Step-up brute force locks out after 5 wrong TOTP attempts (429 MFA_LOCKED)
    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(
        authService.verifyStepUpMfa(
          new Headers({ cookie: ownerCookieFresh }),
          { code: "000000" },
          `req-bf-${attempt}`,
        ),
      ).rejects.toMatchObject({ status: 401, code: "INVALID_MFA_CODE" });
    }
    await expect(
      authService.verifyStepUpMfa(
        new Headers({ cookie: ownerCookieFresh }),
        { code: "000000" },
        "req-bf-5",
      ),
    ).rejects.toMatchObject({ status: 429, code: "MFA_LOCKED" });

    // Audit redaction check
    const auditItems = await authService.listAuditEvents(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerCookieFresh }),
        "req-owner-audit",
      ),
      { limit: 30 },
    );
    expect(auditItems.length).toBeGreaterThanOrEqual(5);
    const serializedAudit = JSON.stringify(auditItems);
    expect(serializedAudit).not.toContain("OwnerStrongPassword");
    expect(serializedAudit).not.toContain(ownerSecret);
    expect(serializedAudit).not.toContain(staffInv.token);

    // Idle timeout > 30 min rejected
    currentTime = new Date(baseTimeMs + 40 * 60 * 1000);
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerCookieFresh }),
        "req-idle-expired",
      ),
    ).rejects.toMatchObject({ status: 401, code: "SESSION_IDLE_EXPIRED" });

    // 8. Verify PostgreSQL privilege boundaries on M01-RA tables and functions.
    // worker_publisher intentionally holds SELECT on role_grants + users
    // (008/009: live-grant revalidation and requester/approver identity reads
    // for scheduled execution) but nothing else here.
    for (const sqlText of [
      "SELECT * FROM private_core.role_grants",
      "SELECT * FROM private_core.users",
    ]) {
      await expect(
        workerPool.query(sqlText),
        `worker_publisher revalidation read: ${sqlText}`,
      ).resolves.toBeDefined();
    }
    for (const [label, pool] of [
      ["portal_reader", portalPool],
      ["worker_publisher", workerPool],
    ] as const) {
      for (const sqlText of [
        "SELECT * FROM private_core.users",
        "SELECT * FROM private_core.sessions",
        "SELECT * FROM private_core.auth_two_factors",
        "SELECT * FROM private_core.role_grants",
        "SELECT * FROM private_core.system_initialization_state",
        "SELECT * FROM audit.audit_events",
      ]) {
        if (
          label === "worker_publisher" &&
          (sqlText.includes("role_grants") || sqlText.includes("users"))
        ) {
          continue;
        }
        await expect(
          pool.query(sqlText),
          `${label} should be denied: ${sqlText}`,
        ).rejects.toMatchObject({ code: "42501" });
      }
    }
    await expect(
      cmsPool.query("DELETE FROM private_core.system_initialization_state"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      cmsPool.query("DELETE FROM audit.audit_events"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      cmsPool.query("UPDATE audit.audit_events SET outcome = 'allowed'"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      auditWriterPool.query("SELECT * FROM audit.audit_events"),
    ).rejects.toMatchObject({ code: "42501" });

    // Verify route handlers are imported and referenceable cleanly
    expect(typeof acceptInvitationRoute).toBe("function");
    expect(typeof confirmInvitationRoute).toBe("function");
    expect(typeof createInvitationRoute).toBe("function");
    expect(typeof getMeRoute).toBe("function");
    expect(typeof switchRoleRoute).toBe("function");
    expect(typeof stepUpRoute).toBe("function");
    expect(typeof accountPolicyRoute).toBe("function");
    expect(typeof approveAuthzRoute).toBe("function");
    expect(typeof putGrantsRoute).toBe("function");
    expect(typeof revokeUserSessionsRoute).toBe("function");
    expect(typeof listAuditRoute).toBe("function");
  });
});
