import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  createServerDatabasePool,
  roleGrants,
  users,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  AuthHttpError,
  assertSameOriginAndCsrf,
  createCmsAuth,
  createM01AuthService,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import { POST as acceptInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/accept/route.js";
import { POST as createInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/route.js";
import { GET as getMeRoute } from "../apps/cms/src/app/api/v1/me/route.js";
import { POST as switchRoleRoute } from "../apps/cms/src/app/api/v1/session/active-role/route.js";
import { POST as stepUpRoute } from "../apps/cms/src/app/api/v1/session/step-up/route.js";
import { POST as accountPolicyRoute } from "../apps/cms/src/app/api/v1/users/[id]/account-policy-changes/route.js";
import { POST as approveAuthzRoute } from "../apps/cms/src/app/api/v1/users/[id]/authorization-changes/[changeId]/approve/route.js";
import { PUT as putGrantsRoute } from "../apps/cms/src/app/api/v1/users/[id]/grants/route.js";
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

describe("M01 Auth/RBAC PostgreSQL integration (AUTH-01–05, SEC-01–04)", () => {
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

    // Apply migration twice to prove idempotency
    await applyM01AuthMigration(migratorPool);
    await applyM01AuthMigration(migratorPool);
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

  it("enforces invitation-only lifecycle, mandatory MFA, step-up, active-role rotation, independent approvals, DAL scope, CSRF, and DB isolation", async () => {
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

    // 2. Out-of-band bootstrap Owner (strictly one-time); Owner 2 is invited and onboarded
    const owner1Secret = generateBase32Secret();
    const owner1 = await authService.bootstrapOwner({
      email: "owner1@infobanglibali.test",
      name: "Wayan Owner",
      password: "Owner1StrongPassword!99",
      totpSecret: owner1Secret,
      backupCodes: ["BACKUP-11111", "BACKUP-22222"],
    });
    expect(owner1.userId).toBeTruthy();

    // Repeat bootstrap with a different email must be rejected
    await expect(
      authService.bootstrapOwner({
        email: "owner2@infobanglibali.test",
        name: "Made Owner",
        password: "Owner2StrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["BACKUP-33333", "BACKUP-44444"],
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "BOOTSTRAP_ALREADY_INITIALIZED",
    });

    const owner1Auth = await signInWithMfa(
      "owner1@infobanglibali.test",
      "Owner1StrongPassword!99",
      owner1Secret,
    );

    // Provision 2nd Owner as test fixture (createInvitation forbids owner tier & switchEligible=true in production)
    const owner2SeedInv = await authService.createInvitation(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: owner1Auth.cookie }),
        "req-inv-owner2",
      ),
      {
        email: "owner2@infobanglibali.test",
        name: "Made Owner",
        accountTier: "admin",
        switchEligible: false,
        grants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
        homeGrantIndex: 0,
        expiresInHours: 72,
      },
    );
    const owner2 = await authService.acceptInvitation({
      token: owner2SeedInv.token,
      password: "Owner2StrongPassword!99",
      requestId: "req-acc-owner2",
    });
    const owner2PreSignIn = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: CMS_ORIGIN },
        body: JSON.stringify({
          email: "owner2@infobanglibali.test",
          password: "Owner2StrongPassword!99",
        }),
      }),
    );
    const owner2PreCookie = extractCookiePair(
      owner2PreSignIn.headers.getSetCookie(),
      "better-auth.session_token",
    )!;
    const owner2Enable = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/two-factor/enable`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: CMS_ORIGIN,
          cookie: owner2PreCookie,
        },
        body: JSON.stringify({ password: "Owner2StrongPassword!99" }),
      }),
    );
    const owner2Secret = `base32:${new URL(((await owner2Enable.json()) as { totpURI: string }).totpURI).searchParams.get("secret")!}`;
    const owner2VerifyEnroll = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: CMS_ORIGIN,
          cookie: owner2PreCookie,
        },
        body: JSON.stringify({
          code: generateTotpCode(owner2Secret, currentTime.getTime()),
          trustDevice: false,
        }),
      }),
    );
    expect(owner2VerifyEnroll.status).toBe(200);
    await db
      .update(users)
      .set({ accountTier: "owner", switchEligible: true })
      .where(eq(users.id, owner2.userId));
    await db
      .update(roleGrants)
      .set({ role: "owner", scopeType: "org", scopeKey: "org" })
      .where(eq(roleGrants.userId, owner2.userId));
    const owner2Cookie = extractCookiePair(
      owner2VerifyEnroll.headers.getSetCookie(),
      "better-auth.session_token",
    )!;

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

    expect(() =>
      assertSameOriginAndCsrf(
        makeCmsRequest("/api/v1/users/invitations", {
          method: "POST",
          secFetchSite: "cross-site",
          body: {},
        }),
        [CMS_ORIGIN],
      ),
    ).toThrowError(AuthHttpError);

    // Also test HTTP route handler wrapper returns 403 CSRF_FORBIDDEN
    const csrfRes = await withCmsRoute(
      makeCmsRequest("/api/v1/users/invitations", {
        method: "POST",
        cookie: owner1Auth.cookie,
        origin: "https://attacker.invalid",
        body: { email: "x@example.org" },
      }),
      async () => {
        throw new Error("Should not reach route handler");
      },
      runtime,
    );
    expect(csrfRes.status).toBe(403);
    expect(
      ((await csrfRes.json()) as { error: { code: string } }).error.code,
    ).toBe("CSRF_FORBIDDEN");

    // 3. Owner 1 invites fixed Reporter + switch-eligible Chief (via route handler logic)
    const reporterInvRes = await withCmsRoute(
      makeCmsRequest("/api/v1/users/invitations", {
        method: "POST",
        cookie: owner1Auth.cookie,
        body: {
          email: "maya.reporter@infobanglibali.test",
          name: "Maya Reporter",
          accountTier: "reporter",
          switchEligible: false,
          grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
          homeGrantIndex: 0,
        },
      }),
      async ({ runtime: rt, requestId, requireAuth }) => {
        const ctx = await requireAuth();
        const inv = await rt.authService.createInvitation(ctx, {
          email: "maya.reporter@infobanglibali.test",
          name: "Maya Reporter",
          accountTier: "reporter",
          switchEligible: false,
          grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
          homeGrantIndex: 0,
          expiresInHours: 72,
        });
        return Response.json(
          { data: inv, meta: { requestId } },
          { status: 201 },
        ) as never;
      },
      runtime,
    );
    expect(reporterInvRes.status).toBe(201);
    const reporterInv = (
      (await reporterInvRes.json()) as {
        data: { token: string; invitationId: string };
      }
    ).data;

    const chiefInv = await authService.createInvitation(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: owner1Auth.cookie }),
        "req-inv-chief",
      ),
      {
        email: "wira.chief@infobanglibali.test",
        name: "Wira Chief",
        accountTier: "chief",
        switchEligible: false,
        grants: [
          { role: "chief", scopeType: "org", scopeKey: "org" },
          { role: "editor", scopeType: "desk", scopeKey: "desk:bangli" },
          { role: "reporter", scopeType: "own", scopeKey: "own" },
        ],
        homeGrantIndex: 0,
        expiresInHours: 72,
      },
    );

    // Accept Reporter invitation (SEC-01: no MFA yet -> blocked on CMS operations!)
    const acceptedReporter = await authService.acceptInvitation({
      token: reporterInv.token,
      password: "MayaReporterPass!2026",
      requestId: "req-accept-rep",
    });

    // Replay invitation token fails
    await expect(
      authService.acceptInvitation({
        token: reporterInv.token,
        password: "MayaReporterPass!2026",
        requestId: "req-accept-rep-2",
      }),
    ).rejects.toThrowError(AuthHttpError);

    // Reporter signs in without MFA enrolled -> Better Auth creates temp session, but CMS guard denies with MFA_REQUIRED
    const preMfaSignIn = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: CMS_ORIGIN },
        body: JSON.stringify({
          email: "maya.reporter@infobanglibali.test",
          password: "MayaReporterPass!2026",
        }),
      }),
    );
    expect(preMfaSignIn.status).toBe(200);
    const preMfaCookie = extractCookiePair(
      preMfaSignIn.headers.getSetCookie(),
      "better-auth.session_token",
    )!;
    expect(preMfaCookie).toBeTruthy();

    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: preMfaCookie }),
        "req-pre-mfa",
      ),
    ).rejects.toMatchObject({ status: 403, code: "MFA_REQUIRED" });

    // Enroll and verify TOTP for Reporter
    const enable2faRes = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/two-factor/enable`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: CMS_ORIGIN,
          cookie: preMfaCookie,
        },
        body: JSON.stringify({ password: "MayaReporterPass!2026" }),
      }),
    );
    expect(enable2faRes.status).toBe(200);
    const { totpURI } = (await enable2faRes.json()) as { totpURI: string };
    const reporterSecretParam = new URL(totpURI).searchParams.get("secret")!;
    expect(reporterSecretParam).toBeTruthy();
    const reporterTotpSecret = `base32:${reporterSecretParam}`;

    const verifyEnableRes = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: CMS_ORIGIN,
          cookie: preMfaCookie,
        },
        body: JSON.stringify({
          code: generateTotpCode(reporterTotpSecret),
          trustDevice: false,
        }),
      }),
    );
    expect(verifyEnableRes.status).toBe(200);
    const reporterCookie = extractCookiePair(
      verifyEnableRes.headers.getSetCookie(),
      "better-auth.session_token",
    )!;
    const reporterCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: reporterCookie }),
      "req-rep-ok",
    );
    expect(reporterCtx.activeGrant.role).toBe("reporter");

    // SEC-03: Reporter accessing other reporter's draft by ID -> denied without disclosure
    expect(() =>
      authService.authorizeScopedObjectAccess(
        reporterCtx,
        "article.read",
        { ownerId: owner2.userId },
        { id: "secret-draft-id", title: "Confidential Draft" },
      ),
    ).toThrowError(AuthHttpError);

    // Fixed Reporter cannot switch roles
    await expect(
      authService.switchActiveRole(reporterCtx, {
        grantId: owner1.homeGrantId,
      }),
    ).rejects.toMatchObject({ status: 403, code: "SWITCH_NOT_ELIGIBLE" });

    // 4. Chief accepts invitation + enrolls 2FA -> dual-Owner promotes switchEligible=true -> tests role switch + rotation + stale tab + step-up
    const acceptedChief = await authService.acceptInvitation({
      token: chiefInv.token,
      password: "WiraChiefPass!2026",
      requestId: "req-accept-chief",
    });
    const chiefPreSignIn = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: CMS_ORIGIN },
        body: JSON.stringify({
          email: "wira.chief@infobanglibali.test",
          password: "WiraChiefPass!2026",
        }),
      }),
    );
    const chiefPreCookie = extractCookiePair(
      chiefPreSignIn.headers.getSetCookie(),
      "better-auth.session_token",
    )!;
    const chiefEnableRes = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/two-factor/enable`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: CMS_ORIGIN,
          cookie: chiefPreCookie,
        },
        body: JSON.stringify({ password: "WiraChiefPass!2026" }),
      }),
    );
    const chiefTotpSecret = `base32:${new URL(((await chiefEnableRes.json()) as { totpURI: string }).totpURI).searchParams.get("secret")!}`;
    const chiefVerifyRes = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: CMS_ORIGIN,
          cookie: chiefPreCookie,
        },
        body: JSON.stringify({
          code: generateTotpCode(chiefTotpSecret),
          trustDevice: false,
        }),
      }),
    );
    expect(chiefVerifyRes.status).toBe(200);
    const chiefSwitchProposal =
      await authService.proposeOrApplyAccountPolicyChange(
        await authService.requireAuthenticatedSession(
          new Headers({ cookie: owner1Auth.cookie }),
          "req-o1-chief-switch",
        ),
        {
          targetUserId: acceptedChief.userId,
          accountTier: "chief",
          switchEligible: true,
          homeGrantId: acceptedChief.homeGrantId,
          reason: "Enable dual-Owner approved role switching for Chief.",
          expectedVersion: 1,
        },
      );
    if (chiefSwitchProposal.mode !== "pending_approval") {
      throw new Error("Expected pending_approval for switch eligibility.");
    }
    await authService.approveAuthorizationChange(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: owner2Cookie }),
        "req-o2-chief-switch",
      ),
      {
        targetUserId: acceptedChief.userId,
        changeId: chiefSwitchProposal.changeId,
        proposalHash: chiefSwitchProposal.proposalHash,
        decision: "approved",
      },
    );
    const chiefAuthSession = await signInWithMfa(
      "wira.chief@infobanglibali.test",
      "WiraChiefPass!2026",
      chiefTotpSecret,
    );
    const chiefCookieTab1 = chiefAuthSession.cookie;

    const chiefCtx1 = await authService.requireAuthenticatedSession(
      new Headers({ cookie: chiefCookieTab1 }),
      "req-chief-me",
    );
    const chiefMe = await authService.getMe(chiefCtx1);
    expect(chiefMe.allowedTargetGrants).toHaveLength(3);
    const reporterGrantForChief = chiefMe.allowedTargetGrants.find(
      (g) => g.role === "reporter",
    )!;
    const chiefGrantForChief = chiefMe.allowedTargetGrants.find(
      (g) => g.role === "chief",
    )!;

    // Switch Chief -> Reporter (rotates session; old cookie revoked)
    const switchDown = await authService.switchActiveRole(chiefCtx1, {
      grantId: reporterGrantForChief.id,
    });
    expect(switchDown.activeGrant.role).toBe("reporter");
    const chiefReporterCookie = switchDown.setCookieHeader.split(";")[0]!;

    // Stale tab cookie rejected (SEC-02)
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: chiefCookieTab1 }),
        "req-stale-tab",
      ),
    ).rejects.toMatchObject({ status: 401, code: "SESSION_REVOKED" });

    // While active as Reporter, high-risk approval is denied (no permission union)
    const chiefAsRepCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: chiefReporterCookie }),
      "req-chief-as-rep",
    );
    await expect(
      authService.authorizeCmsOperation(chiefAsRepCtx, "article.approve.high"),
    ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });

    // Advance time 6 minutes (step-up expires, idle timeout 30m still ok)
    currentTime = new Date(baseTimeMs + 6 * 60 * 1000);
    const chiefAsRepStaleStepUp = await authService.requireAuthenticatedSession(
      new Headers({ cookie: chiefReporterCookie }),
      "req-chief-stale-mfa",
    );
    await expect(
      authService.switchActiveRole(chiefAsRepStaleStepUp, {
        grantId: chiefGrantForChief.id,
      }),
    ).rejects.toMatchObject({ status: 403, code: "STEP_UP_REQUIRED" });

    // Fresh step-up verification restores elevation capability
    await authService.verifyStepUpMfa(
      new Headers({ cookie: chiefReporterCookie }),
      { code: generateTotpCode(chiefTotpSecret) },
      "req-step-up",
    );
    const chiefAsRepFreshCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: chiefReporterCookie }),
      "req-chief-fresh",
    );
    const switchUp = await authService.switchActiveRole(chiefAsRepFreshCtx, {
      grantId: chiefGrantForChief.id,
    });
    expect(switchUp.activeGrant.role).toBe("chief");

    // 5. Account policy proposal + independent Owner approval + replay denial + epoch bump
    // Refresh owner1 step-up verification
    await authService.verifyStepUpMfa(
      new Headers({ cookie: owner1Auth.cookie }),
      { code: generateTotpCode(owner1Secret) },
      "req-o1-refresh-stepup",
    );
    const owner1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner1Auth.cookie }),
      "req-o1-ctx",
    );

    const [repRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, acceptedReporter.userId));

    const policyProposal = await authService.proposeOrApplyAccountPolicyChange(
      owner1Ctx,
      {
        targetUserId: acceptedReporter.userId,
        accountTier: "chief",
        switchEligible: true,
        homeGrantId: acceptedReporter.homeGrantId,
        reason:
          "Promote Maya to chief tier pending independent Owner approval.",
        expectedVersion: repRow!.version,
      },
    );
    expect(policyProposal.mode).toBe("pending_approval");
    if (policyProposal.mode !== "pending_approval")
      throw new Error("Expected pending");

    // Owner 1 cannot approve their own proposal
    await expect(
      authService.approveAuthorizationChange(owner1Ctx, {
        targetUserId: acceptedReporter.userId,
        changeId: policyProposal.changeId,
        proposalHash: policyProposal.proposalHash,
        decision: "approved",
      }),
    ).rejects.toMatchObject({ status: 403, code: "SELF_ACTION_DENIED" });

    // Owner 2 completes step-up MFA and approves independently
    await authService.verifyStepUpMfa(
      new Headers({ cookie: owner2Cookie }),
      { code: generateTotpCode(owner2Secret) },
      "req-o2-stepup",
    );
    const owner2Auth = { cookie: owner2Cookie, userId: owner2.userId };
    const owner2Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner2Auth.cookie }),
      "req-o2-ctx",
    );

    const approvalResult = await authService.approveAuthorizationChange(
      owner2Ctx,
      {
        targetUserId: acceptedReporter.userId,
        changeId: policyProposal.changeId,
        proposalHash: policyProposal.proposalHash,
        decision: "approved",
      },
    );
    expect(approvalResult.decision).toBe("approved");
    expect(approvalResult.authzEpoch).toBe(2);

    // Replay approval fails (409 APPROVAL_REPLAY)
    await expect(
      authService.approveAuthorizationChange(owner2Ctx, {
        targetUserId: acceptedReporter.userId,
        changeId: policyProposal.changeId,
        proposalHash: policyProposal.proposalHash,
        decision: "approved",
      }),
    ).rejects.toMatchObject({ status: 409, code: "APPROVAL_REPLAY" });

    // Target's existing session was invalidated on epoch bump
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: reporterCookie }),
        "req-rep-revoked",
      ),
    ).rejects.toMatchObject({ status: 401 });

    // SEC-01: Step-up brute force locks out after 5 wrong TOTP attempts (429 MFA_LOCKED)
    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(
        authService.verifyStepUpMfa(
          new Headers({ cookie: owner2Auth.cookie }),
          { code: "000000" },
          `req-bf-${attempt}`,
        ),
      ).rejects.toMatchObject({ status: 401, code: "INVALID_MFA_CODE" });
    }
    await expect(
      authService.verifyStepUpMfa(
        new Headers({ cookie: owner2Auth.cookie }),
        { code: "000000" },
        "req-bf-5",
      ),
    ).rejects.toMatchObject({ status: 429, code: "MFA_LOCKED" });

    // Audit endpoint works & contains zero secrets
    const auditItems = await authService.listAuditEvents(owner1Ctx, {
      limit: 20,
    });
    expect(auditItems.length).toBeGreaterThanOrEqual(5);
    const serializedAudit = JSON.stringify(auditItems);
    expect(serializedAudit).not.toContain("Owner1StrongPassword");
    expect(serializedAudit).not.toContain(owner1Secret);
    expect(serializedAudit).not.toContain(reporterInv.token);

    // Idle timeout > 30 min rejected
    currentTime = new Date(baseTimeMs + 40 * 60 * 1000);
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: owner1Auth.cookie }),
        "req-idle-expired",
      ),
    ).rejects.toMatchObject({ status: 401, code: "SESSION_IDLE_EXPIRED" });

    // 6. Verify PostgreSQL privilege boundaries on M01 tables
    for (const [label, pool] of [
      ["portal_reader", portalPool],
      ["worker_publisher", workerPool],
    ] as const) {
      for (const sqlText of [
        "SELECT * FROM private_core.users",
        "SELECT * FROM private_core.sessions",
        "SELECT * FROM private_core.auth_two_factors",
        "SELECT * FROM private_core.role_grants",
        "SELECT * FROM audit.audit_events",
      ]) {
        await expect(
          pool.query(sqlText),
          `${label} should be denied: ${sqlText}`,
        ).rejects.toMatchObject({ code: "42501" });
      }
    }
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
    expect(typeof createInvitationRoute).toBe("function");
    expect(typeof getMeRoute).toBe("function");
    expect(typeof switchRoleRoute).toBe("function");
    expect(typeof stepUpRoute).toBe("function");
    expect(typeof accountPolicyRoute).toBe("function");
    expect(typeof approveAuthzRoute).toBe("function");
    expect(typeof putGrantsRoute).toBe("function");
    expect(typeof listAuditRoute).toBe("function");
  });

  it("enforces delegated Admin grant limits, immediate grant reduction/suspension, version conflicts, and scoped audit reads", async () => {
    await resetM01SyntheticTables();
    baseTimeMs = Date.now();
    currentTime = new Date(baseTimeMs);

    const owner1Secret = generateBase32Secret();
    await authService.bootstrapOwner({
      email: "owner1b@infobanglibali.test",
      name: "Owner One",
      password: "Owner1StrongPassword!99",
      totpSecret: owner1Secret,
      backupCodes: ["B1-11111"],
    });

    const owner1Auth = await signInWithMfa(
      "owner1b@infobanglibali.test",
      "Owner1StrongPassword!99",
      owner1Secret,
    );
    const owner1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner1Auth.cookie }),
      "req-o1b",
    );

    // Owner invites delegated desk Admin (desk:bangli) and fixed desk Editor (desk:bangli)
    const adminInv = await authService.createInvitation(owner1Ctx, {
      email: "admin.bangli@infobanglibali.test",
      name: "Desk Admin",
      accountTier: "admin",
      switchEligible: false,
      grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
      homeGrantIndex: 0,
      expiresInHours: 24,
    });
    const editorInv = await authService.createInvitation(owner1Ctx, {
      email: "editor.bangli@infobanglibali.test",
      name: "Desk Editor",
      accountTier: "editor",
      switchEligible: false,
      grants: [{ role: "editor", scopeType: "desk", scopeKey: "desk:bangli" }],
      homeGrantIndex: 0,
      expiresInHours: 24,
    });

    const adminAcc = await authService.acceptInvitation({
      token: adminInv.token,
      password: "AdminBangliPass!2026",
      requestId: "req-acc-adm",
    });
    const editorAcc = await authService.acceptInvitation({
      token: editorInv.token,
      password: "EditorBangliPass!2026",
      requestId: "req-acc-ed",
    });

    // Enable MFA on Admin & Editor
    const enroll = async (email: string, password: string) => {
      const s = await auth.handler(
        new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: CMS_ORIGIN },
          body: JSON.stringify({ email, password }),
        }),
      );
      const c = extractCookiePair(
        s.headers.getSetCookie(),
        "better-auth.session_token",
      )!;
      const e = await auth.handler(
        new Request(`${CMS_ORIGIN}/api/auth/two-factor/enable`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: CMS_ORIGIN,
            cookie: c,
          },
          body: JSON.stringify({ password }),
        }),
      );
      const sec = `base32:${new URL(((await e.json()) as { totpURI: string }).totpURI).searchParams.get("secret")!}`;
      const v = await auth.handler(
        new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: CMS_ORIGIN,
            cookie: c,
          },
          body: JSON.stringify({
            code: generateTotpCode(sec),
            trustDevice: false,
          }),
        }),
      );
      return extractCookiePair(
        v.headers.getSetCookie(),
        "better-auth.session_token",
      )!;
    };

    const adminCookie = await enroll(
      "admin.bangli@infobanglibali.test",
      "AdminBangliPass!2026",
    );
    const editorCookie = await enroll(
      "editor.bangli@infobanglibali.test",
      "EditorBangliPass!2026",
    );

    const adminCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: adminCookie }),
      "req-adm-ctx",
    );

    // Admin cannot invite switch-eligible or upper-tier accounts
    await expect(
      authService.createInvitation(adminCtx, {
        email: "bad.chief@infobanglibali.test",
        name: "Bad Chief",
        accountTier: "chief",
        switchEligible: true,
        grants: [{ role: "chief", scopeType: "org", scopeKey: "org" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      }),
    ).rejects.toMatchObject({ status: 403, code: "DELEGATION_DENIED" });

    // Stale If-Match version returns 409 VERSION_CONFLICT
    await expect(
      authService.proposeOrApplyGrantChange(adminCtx, {
        targetUserId: editorAcc.userId,
        grants: [],
        reason: "Stale version test",
        expectedVersion: 999,
      }),
    ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });

    // Admin cannot grant Editor a cross-desk scope (desk:kintamani)
    await expect(
      authService.proposeOrApplyGrantChange(adminCtx, {
        targetUserId: editorAcc.userId,
        grants: [
          { role: "editor", scopeType: "desk", scopeKey: "desk:bangli" },
          { role: "editor", scopeType: "desk", scopeKey: "desk:kintamani" },
        ],
        reason: "Out of scope attempt",
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ status: 403, code: "DELEGATION_DENIED" });

    // Admin CAN immediately revoke Editor's only grant -> suspends Editor & revokes Editor session
    const reduceRes = await authService.proposeOrApplyGrantChange(adminCtx, {
      targetUserId: editorAcc.userId,
      grants: [],
      reason: "Suspend inactive desk editor account",
      expectedVersion: 1,
    });
    expect(reduceRes.mode).toBe("applied_immediately");
    if (reduceRes.mode === "applied_immediately") {
      expect(reduceRes.status).toBe("suspended");
      expect(reduceRes.authzEpoch).toBe(2);
    }

    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: editorCookie }),
        "req-ed-revoked",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACCOUNT_INACTIVE" });

    // Re-login attempt while suspended is also blocked by Better Auth session hook
    const suspendedLoginRes = await auth.handler(
      new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: CMS_ORIGIN },
        body: JSON.stringify({
          email: "editor.bangli@infobanglibali.test",
          password: "EditorBangliPass!2026",
        }),
      }),
    );
    expect(
      extractCookiePair(
        suspendedLoginRes.headers.getSetCookie(),
        "better-auth.session_token",
      ),
    ).toBeNull();

    // Reporter-scoped audit check: invite & verify own-only audit visibility for Reporter
    const repInv = await authService.createInvitation(owner1Ctx, {
      email: "rep.audit@infobanglibali.test",
      name: "Rep Audit",
      accountTier: "reporter",
      switchEligible: false,
      grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
      homeGrantIndex: 0,
      expiresInHours: 24,
    });
    const repAcc = await authService.acceptInvitation({
      token: repInv.token,
      password: "RepAuditPass!2026",
      requestId: "req-acc-repa",
    });
    const repCookie = await enroll(
      "rep.audit@infobanglibali.test",
      "RepAuditPass!2026",
    );
    const repCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: repCookie }),
      "req-repa-ctx",
    );
    const repAudit = await authService.listAuditEvents(repCtx, { limit: 50 });
    expect(repAudit.length).toBeGreaterThanOrEqual(1);
    expect(repAudit.every((ev) => ev.actorUserId === repAcc.userId)).toBe(true);
    expect(adminAcc.userId).toBeTruthy();
  });
});
