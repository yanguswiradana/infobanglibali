import { createHmac, randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  auditEvents,
  authTwoFactors,
  authorizationChanges,
  createServerDatabasePool,
  roleGrants,
  sessions,
  userInvitations,
  users,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  BETTER_AUTH_ALLOWED_ENDPOINTS,
  BETTER_AUTH_DISABLED_PATHS,
  createCmsAuth,
  createM01AuthService,
  resolveTrustedClientIp,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import { SESSION_ABSOLUTE_LIFETIME_MS } from "../packages/domain/src/authz.js";
import {
  createCmsRuntimeFromEnv,
  type CmsRuntime,
} from "../apps/cms/src/lib/runtime.js";
import { withCmsRoute } from "../apps/cms/src/lib/http.js";
import {
  GET as betterAuthGetRoute,
  POST as betterAuthPostRoute,
} from "../apps/cms/src/app/api/auth/[...all]/route.js";
import { GET as getMeRoute } from "../apps/cms/src/app/api/v1/me/route.js";
import { POST as switchRoleRoute } from "../apps/cms/src/app/api/v1/session/active-role/route.js";
import { POST as stepUpRoute } from "../apps/cms/src/app/api/v1/session/step-up/route.js";
import { POST as acceptInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/accept/route.js";
import { POST as confirmInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/[invitationId]/confirm/route.js";
import { POST as createInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/route.js";
import { POST as accountPolicyRoute } from "../apps/cms/src/app/api/v1/users/[id]/account-policy-changes/route.js";
import { POST as approveAuthzRoute } from "../apps/cms/src/app/api/v1/users/[id]/authorization-changes/[changeId]/approve/route.js";
import { PUT as putGrantsRoute } from "../apps/cms/src/app/api/v1/users/[id]/grants/route.js";
import { POST as revokeUserSessionsRoute } from "../apps/cms/src/app/api/v1/users/[id]/sessions/revoke/route.js";
import { GET as listAuditRoute } from "../apps/cms/src/app/api/v1/audit/route.js";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const CMS_ORIGIN = "http://127.0.0.1:3002";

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

function makeCmsRequest(
  pathname: string,
  options: {
    method?: string;
    cookie?: string;
    origin?: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  } = {},
): Request {
  const headers = new Headers(options.extraHeaders);
  if (options.cookie) headers.set("cookie", options.cookie);
  if ((options.method ?? "GET") !== "GET") {
    headers.set("origin", options.origin ?? CMS_ORIGIN);
  }
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  return new Request(`${CMS_ORIGIN}${pathname}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  });
}

let migratorPool: Pool;
let cmsPool: Pool;
let cmsConn2Pool: Pool;
let db: CmsDatabase;
let auth: CmsAuth;
let authService: M01AuthService;
let runtime: CmsRuntime;
let currentTime = new Date();
const testSecret = randomBytes(32).toString("hex");

async function resetM01SyntheticTables() {
  await migratorPool.query(`
    SET ROLE core_owner;
    TRUNCATE TABLE
      private_core.authorization_changes,
      private_core.user_invitations,
      private_core.auth_rate_limits,
      private_core.auth_two_factors,
      private_core.auth_verifications,
      private_core.auth_accounts,
      private_core.sessions,
      private_core.system_initialization_state,
      private_core.role_grants,
      private_core.users
    CASCADE;
    RESET ROLE;
    SET ROLE audit_owner;
    TRUNCATE TABLE audit.audit_events;
    RESET ROLE;
  `);
}

async function signInWithMfa(
  email: string,
  password: string,
  totpSecret: string,
  options: { rememberMe?: boolean } = {},
) {
  const signInRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({
        email,
        password,
        ...(options.rememberMe !== undefined
          ? { rememberMe: options.rememberMe }
          : {}),
      }),
    }),
  );
  expect(signInRes.status).toBe(200);
  const twoFactorCookie = extractCookiePair(
    signInRes.headers.getSetCookie(),
    "better-auth.two_factor",
  );
  expect(twoFactorCookie).toBeTruthy();

  const verifyRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: twoFactorCookie!,
      },
      body: JSON.stringify({
        code: generateTotpCode(totpSecret),
        trustDevice: false,
      }),
    }),
  );
  expect(verifyRes.status).toBe(200);
  const setCookies = verifyRes.headers.getSetCookie();
  const sessionCookie = extractCookiePair(
    setCookies,
    "better-auth.session_token",
  );
  expect(sessionCookie).toBeTruthy();
  const payload = (await verifyRes.json()) as { user: { id: string } };
  return { cookie: sessionCookie!, userId: payload.user.id, setCookies };
}

async function inviteAndEnrollUser(params: {
  inviterCookie: string;
  confirmingAdminCookie?: string;
  email: string;
  name: string;
  password: string;
  accountTier: "admin" | "staff";
  grants: Array<{
    role: "admin" | "staff";
    scopeType: "org" | "desk" | "own" | "commercial" | "assigned";
    scopeKey: string;
  }>;
  homeGrantIndex?: number;
}) {
  const inviterCtx = await authService.requireAuthenticatedSession(
    new Headers({ cookie: params.inviterCookie }),
    `req-inv-${params.email}`,
  );
  const inv = await authService.createInvitation(inviterCtx, {
    email: params.email,
    name: params.name,
    accountTier: params.accountTier,
    switchEligible: false,
    grants: params.grants,
    homeGrantIndex: params.homeGrantIndex ?? 0,
    expiresInHours: 48,
  });

  let activationToken = inv.token;
  if (inv.approvalRequired) {
    if (!params.confirmingAdminCookie) {
      throw new Error("Admin invitation requires confirmingAdminCookie.");
    }
    const adminCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: params.confirmingAdminCookie }),
      `req-confirm-${params.email}`,
    );
    const confirmed = await authService.confirmAdminInvitation(adminCtx, {
      invitationId: inv.invitationId,
      proposalHash: inv.proposalHash,
      decision: "approved",
    });
    if (confirmed.approvalStatus !== "approved") {
      throw new Error("Expected approved Admin invitation.");
    }
    activationToken = confirmed.token;
  }

  const acc = await authService.acceptInvitation({
    token: activationToken!,
    password: params.password,
    requestId: `req-acc-${params.email}`,
  });

  await cmsPool.query("DELETE FROM private_core.auth_rate_limits");

  const signInRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email: params.email, password: params.password }),
    }),
  );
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
      body: JSON.stringify({ password: params.password }),
    }),
  );
  const enableJson = (await enableRes.json()) as {
    totpURI: string;
    backupCodes: string[];
  };
  const secret = `base32:${new URL(enableJson.totpURI).searchParams.get("secret")!}`;
  const verifyRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: preCookie,
      },
      body: JSON.stringify({
        code: generateTotpCode(secret),
        trustDevice: false,
      }),
    }),
  );
  expect(verifyRes.status).toBe(200);
  const finalCookie = extractCookiePair(
    verifyRes.headers.getSetCookie(),
    "better-auth.session_token",
  )!;

  return {
    userId: acc.userId,
    homeGrantId: acc.homeGrantId,
    cookie: finalCookie,
    totpSecret: secret,
    backupCodes: enableJson.backupCodes,
    preCookie,
  };
}

async function setupOwnerAndFirstAdmin(
  prefix: string,
  adminScope: { scopeType: "org" | "desk"; scopeKey: string } = {
    scopeType: "org",
    scopeKey: "org",
  },
) {
  const ownerSecret = generateBase32Secret();
  const owner = await authService.bootstrapOwner({
    email: `owner.${prefix}@infobanglibali.test`,
    name: `Owner ${prefix}`,
    password: "OwnerStrongPassword!99",
    totpSecret: ownerSecret,
    backupCodes: [
      `${prefix.toUpperCase()}-11111`,
      `${prefix.toUpperCase()}-22222`,
    ],
  });
  const ownerAuth = await signInWithMfa(
    `owner.${prefix}@infobanglibali.test`,
    "OwnerStrongPassword!99",
    ownerSecret,
  );
  const adminSecret = generateBase32Secret();
  const admin = await authService.provisionFirstAdmin({
    ownerUserId: owner.userId,
    email: `admin.${prefix}@infobanglibali.test`,
    name: `Admin ${prefix}`,
    password: "AdminStrongPassword!99",
    totpSecret: adminSecret,
    backupCodes: [
      `${prefix.toUpperCase()}-33333`,
      `${prefix.toUpperCase()}-44444`,
    ],
    grant: { role: "admin", ...adminScope },
  });
  const adminAuth = await signInWithMfa(
    `admin.${prefix}@infobanglibali.test`,
    "AdminStrongPassword!99",
    adminSecret,
  );
  return {
    owner: { ...owner, secret: ownerSecret, cookie: ownerAuth.cookie },
    firstAdmin: { ...admin, secret: adminSecret, cookie: adminAuth.cookie },
  };
}

describe("M01 security audit verification & regression suite", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error("Run M01 tests via scripts/with-local-env.mjs m01-test.");
    }

    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    await applyM01AuthMigration(migratorPool);

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    cmsConn2Pool = new Pool({ connectionString: cmsUrl, max: 4 });

    currentTime = new Date();
    auth = createCmsAuth({
      db,
      secret: testSecret,
      baseURL: CMS_ORIGIN,
      trustedOrigins: [CMS_ORIGIN],
      secureCookies: false,
      enableNextCookies: false,
      trustProxyHeaders: false,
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

  beforeEach(async () => {
    currentTime = new Date();
    await resetM01SyntheticTables();
  });

  afterAll(async () => {
    await resetM01SyntheticTables().catch(() => undefined);
    await Promise.allSettled([
      migratorPool?.end(),
      cmsPool?.end(),
      cmsConn2Pool?.end(),
    ]);
  });

  it("M01-R01: enforces immutable 12h absolute session lifetime across continuous activity, rememberMe=false, getSession refresh, and role switches", async () => {
    const startMs = Date.now();
    currentTime = new Date(startMs);
    const ownerSecret = generateBase32Secret();
    const owner = await authService.bootstrapOwner({
      email: "owner.r01@infobanglibali.test",
      name: "Owner R01",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["R01-AAAAA", "R01-BBBBB"],
    });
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

    const ownerAuth = await signInWithMfa(
      "owner.r01@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );

    // rememberMe: false MUST NOT extend lifetime to 24h; anchored to 12h
    const shortRememberAuth = await signInWithMfa(
      "owner.r01@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
      { rememberMe: false },
    );
    const [initialRow] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, owner.userId))
      .orderBy(desc(sessions.createdAt))
      .limit(1);

    const expectedAnchorMs = startMs + SESSION_ABSOLUTE_LIFETIME_MS;
    expect(
      Math.abs(initialRow!.absoluteExpiresAt.getTime() - expectedAnchorMs),
    ).toBeLessThan(2000);
    expect(initialRow!.expiresAt.getTime()).toBe(
      initialRow!.absoluteExpiresAt.getTime(),
    );

    // Continuous activity past updateAge (300s) and approaching 12h must never slide expiresAt or absoluteExpiresAt
    currentTime = new Date(startMs + 25 * 60 * 1000);
    const baGetBefore = await auth.handler(
      makeCmsRequest("/api/auth/get-session", {
        cookie: shortRememberAuth.cookie,
      }),
    );
    expect(baGetBefore.status).toBe(200);
    expect(baGetBefore.headers.getSetCookie()).toHaveLength(0);

    const meRes = await withCmsRoute(
      makeCmsRequest("/api/v1/me", { cookie: shortRememberAuth.cookie }),
      ({ runtime: rt, requestId, requireAuth }) =>
        requireAuth().then(
          async (ctx) =>
            Response.json({
              data: await rt.authService.getMe(ctx),
              meta: { requestId },
            }) as never,
        ),
      runtime,
    );
    expect(meRes.status).toBe(200);

    const [afterActivityRow] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, initialRow!.id));
    expect(afterActivityRow!.absoluteExpiresAt.getTime()).toBe(
      initialRow!.absoluteExpiresAt.getTime(),
    );
    expect(afterActivityRow!.expiresAt.getTime()).toBe(
      initialRow!.absoluteExpiresAt.getTime(),
    );
    expect(afterActivityRow!.lastActivityAt.getTime()).toBe(
      currentTime.getTime(),
    );

    // Idle > 30m check on separate owner session
    currentTime = new Date(startMs + 11 * 60 * 60 * 1000 + 55 * 60 * 1000);
    const baIdle = await auth.handler(
      makeCmsRequest("/api/auth/get-session", { cookie: ownerAuth.cookie }),
    );
    expect(await baIdle.json()).toBeNull();
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerAuth.cookie }),
        "req-r01-idle",
      ),
    ).rejects.toMatchObject({ status: 401, code: "SESSION_IDLE_EXPIRED" });

    // Keep session active near 11h55m, then switch role -> rotated session retains immutable anchor and clamped cookie Max-Age
    await db
      .update(sessions)
      .set({ lastActivityAt: new Date(currentTime.getTime() - 5 * 60 * 1000) })
      .where(eq(sessions.id, initialRow!.id));
    const ownerCtxNearExpiry = await authService.requireAuthenticatedSession(
      new Headers({ cookie: shortRememberAuth.cookie }),
      "req-r01-switch",
    );
    const rotated = await authService.switchActiveRole(ownerCtxNearExpiry, {
      grantId: ownerStaffGrant!.id,
    });
    const maxAgeMatch = /Max-Age=(\d+)/.exec(rotated.setCookieHeader);
    expect(Number(maxAgeMatch?.[1])).toBeLessThanOrEqual(305);
    const rotatedCookie = rotated.setCookieHeader.split(";")[0]!;

    const [rotatedRow] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, rotated.newSessionId));
    expect(rotatedRow!.absoluteExpiresAt.getTime()).toBe(
      initialRow!.absoluteExpiresAt.getTime(),
    );
    expect(rotatedRow!.expiresAt.getTime()).toBe(
      initialRow!.absoluteExpiresAt.getTime(),
    );

    // At 12h + 1s, EVEN WITH activity 6 minutes prior, session MUST fail with SESSION_EXPIRED
    currentTime = new Date(initialRow!.absoluteExpiresAt.getTime() + 1000);
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: rotatedCookie }),
        "req-r01-abs-expired",
      ),
    ).rejects.toMatchObject({ status: 401, code: "SESSION_EXPIRED" });

    const baGetExpired = await auth.handler(
      makeCmsRequest("/api/auth/get-session", { cookie: rotatedCookie }),
    );
    expect(await baGetExpired.json()).toBeNull();
    expect(owner.userId).toBeTruthy();
  });

  it("M01-R02: blocks trustDevice/disable/OTP MFA bypasses, preserves null/expired mfaVerifiedAt across session recreation, and enforces 5m step-up expiry", async () => {
    const startMs = Date.now();
    currentTime = new Date(startMs);
    const ownerSecret = generateBase32Secret();
    await authService.bootstrapOwner({
      email: "owner.r02@infobanglibali.test",
      name: "Owner R02",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["R02-11111", "R02-22222"],
    });
    const ownerAuth = await signInWithMfa(
      "owner.r02@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );

    // Invite staff without yet enabling MFA -> login works ONLY for MFA enrollment, never for /api/v1/*
    const staffInv = await authService.createInvitation(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerAuth.cookie }),
        "req-r02-inv",
      ),
      {
        email: "staff.r02@infobanglibali.test",
        name: "Staff R02",
        accountTier: "staff",
        switchEligible: false,
        grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      },
    );
    await authService.acceptInvitation({
      token: staffInv.token!,
      password: "StaffStrongPassword!99",
      requestId: "req-r02-acc",
    });

    const preEnrollSignIn = await auth.handler(
      makeCmsRequest("/api/auth/sign-in/email", {
        method: "POST",
        body: {
          email: "staff.r02@infobanglibali.test",
          password: "StaffStrongPassword!99",
        },
      }),
    );
    const preCookie = extractCookiePair(
      preEnrollSignIn.headers.getSetCookie(),
      "better-auth.session_token",
    )!;
    const [preSession] = await db
      .select()
      .from(sessions)
      .orderBy(desc(sessions.createdAt))
      .limit(1);
    expect(preSession!.mfaVerifiedAt).toBeNull();

    // Pre-MFA session cannot access CMS APIs
    await expect(
      authService.requireAuthenticatedSession(
        new Headers({ cookie: preCookie }),
        "req-r02-nomfa",
      ),
    ).rejects.toMatchObject({ status: 403, code: "MFA_REQUIRED" });

    // Owner cannot disable mandatory MFA, cannot use OTP method, cannot set trustDevice=true
    const disableRes = await auth.handler(
      makeCmsRequest("/api/auth/two-factor/disable", {
        method: "POST",
        cookie: ownerAuth.cookie,
        body: { password: "OwnerStrongPassword!99" },
      }),
    );
    expect(disableRes.status).toBe(404);

    const otpEnableRes = await auth.handler(
      makeCmsRequest("/api/auth/two-factor/enable", {
        method: "POST",
        cookie: preCookie,
        body: { password: "StaffStrongPassword!99", method: "otp" },
      }),
    );
    expect(otpEnableRes.status).toBe(403);

    const [ownerStaffGrant] = await db
      .insert(roleGrants)
      .values({
        userId: ownerAuth.userId,
        role: "staff",
        scopeType: "own",
        scopeKey: "own",
        grantedByUserId: ownerAuth.userId,
      })
      .returning();
    const [ownerMainGrant] = await db
      .select()
      .from(roleGrants)
      .where(
        and(
          eq(roleGrants.userId, ownerAuth.userId),
          eq(roleGrants.role, "owner"),
        ),
      );

    // trustDevice=true MUST be rejected during 2FA sign-in verification
    const signIn2 = await auth.handler(
      makeCmsRequest("/api/auth/sign-in/email", {
        method: "POST",
        body: {
          email: "owner.r02@infobanglibali.test",
          password: "OwnerStrongPassword!99",
        },
      }),
    );
    const twoFactorCookie = extractCookiePair(
      signIn2.headers.getSetCookie(),
      "better-auth.two_factor",
    )!;
    const trustRes = await auth.handler(
      makeCmsRequest("/api/auth/two-factor/verify-totp", {
        method: "POST",
        cookie: twoFactorCookie,
        body: {
          code: generateTotpCode(ownerSecret),
          trustDevice: true,
        },
      }),
    );
    expect(trustRes.status).toBe(403);
    expect(
      extractCookiePair(
        trustRes.headers.getSetCookie(),
        "better-auth.trust_device",
      ),
    ).toBeNull();

    // Direct HTTP call to /api/auth/two-factor/verify-totp when already 2FA-enabled MUST be rejected
    const directBaVerify = await auth.handler(
      makeCmsRequest("/api/auth/two-factor/verify-totp", {
        method: "POST",
        cookie: ownerAuth.cookie,
        body: {
          code: generateTotpCode(ownerSecret),
          trustDevice: false,
        },
      }),
    );
    expect(directBaVerify.status).toBe(403);

    // Expired step-up after 5m1s is NOT restored by session refresh or downward switchActiveRole
    currentTime = new Date(startMs + 5 * 60 * 1000 + 2000);
    const staleOwnerCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: ownerAuth.cookie }),
      "req-r02-stale",
    );
    const switchedDown = await authService.switchActiveRole(staleOwnerCtx, {
      grantId: ownerStaffGrant!.id,
    });
    const asStaffCookie = switchedDown.setCookieHeader.split(";")[0]!;
    const staffCtxStillStale = await authService.requireAuthenticatedSession(
      new Headers({ cookie: asStaffCookie }),
      "req-r02-staff-stale",
    );
    expect(staffCtxStillStale.session.mfaVerifiedAt?.getTime()).toBeLessThan(
      currentTime.getTime() - 5 * 60 * 1000,
    );
    await expect(
      authService.switchActiveRole(staffCtxStillStale, {
        grantId: ownerMainGrant!.id,
      }),
    ).rejects.toMatchObject({ status: 403, code: "STEP_UP_REQUIRED" });

    // Backup code establishes fresh step-up, cannot be replayed
    const backupStepUp = await authService.verifyStepUpMfa(
      new Headers({ cookie: asStaffCookie }),
      { backupCode: "R02-11111" },
      "req-r02-backup",
    );
    expect(backupStepUp.stepUpFresh).toBe(true);
    await expect(
      authService.verifyStepUpMfa(
        new Headers({ cookie: asStaffCookie }),
        { backupCode: "R02-11111" },
        "req-r02-backup-replay",
      ),
    ).rejects.toMatchObject({ status: 401, code: "INVALID_MFA_CODE" });
  });

  it("M01-R03: revalidates actor, session, and grant inside transactions and avoids deadlocks under concurrent mutations", async () => {
    const { owner, firstAdmin } = await setupOwnerAndFirstAdmin("r03");
    const staff = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      email: "staff.r03@infobanglibali.test",
      name: "Staff R03",
      password: "StaffStrongPassword!99",
      accountTier: "staff",
      grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
    });

    // Capture ownerCtx BEFORE epoch change
    const ownerCtxStaleRace = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner.cookie }),
      "req-r03-stale-ctx",
    );

    // Lock owner user row on separate DB connection, queue createInvitation, commit epoch bump, then observe denial
    const conn = await cmsConn2Pool.connect();
    try {
      await conn.query("BEGIN");
      await conn.query(
        "SELECT id FROM private_core.users WHERE id = $1 FOR UPDATE",
        [owner.userId],
      );

      const pendingMutation = authService.createInvitation(ownerCtxStaleRace, {
        email: "blocked.r03@infobanglibali.test",
        name: "Should Fail",
        accountTier: "staff",
        switchEligible: false,
        grants: [{ role: "staff", scopeType: "desk", scopeKey: "desk:bangli" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      await conn.query(
        "UPDATE private_core.users SET authz_epoch = authz_epoch + 1 WHERE id = $1",
        [owner.userId],
      );
      await conn.query("COMMIT");

      await expect(pendingMutation).rejects.toMatchObject({
        status: 401,
        code: "STALE_EPOCH",
      });
      const invs = await db
        .select()
        .from(userInvitations)
        .where(eq(userInvitations.email, "blocked.r03@infobanglibali.test"));
      expect(invs).toHaveLength(0);
    } finally {
      conn.release();
    }

    // Re-sign in Owner so epoch is fresh, then run deadlock-free concurrent grant reduction + Admin approval
    const ownerFreshAuth = await signInWithMfa(
      "owner.r03@infobanglibali.test",
      "OwnerStrongPassword!99",
      owner.secret,
    );
    const o1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: ownerFreshAuth.cookie }),
      "req-r03-o1",
    );
    const a1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: firstAdmin.cookie }),
      "req-r03-a1",
    );
    const proposal = await authService.proposeOrApplyAccountPolicyChange(
      o1Ctx,
      {
        targetUserId: staff.userId,
        accountTier: "admin",
        switchEligible: false,
        homeGrantId: null,
        grants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
        reason: "Concurrent race check",
        expectedVersion: 1,
      },
    );
    if (proposal.mode !== "pending_approval")
      throw new Error("Expected pending");

    const results = await Promise.allSettled([
      authService.proposeOrApplyGrantChange(o1Ctx, {
        targetUserId: staff.userId,
        grants: [],
        reason: "Concurrent reduction race",
        expectedVersion: 1,
      }),
      authService.approveAuthorizationChange(a1Ctx, {
        targetUserId: staff.userId,
        changeId: proposal.changeId,
        proposalHash: proposal.proposalHash,
        decision: "approved",
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === "rejected") {
      expect(rejected[0].reason).toMatchObject({ status: 409 });
    }
  });

  it("M01-R04 & M01-R05: enforces atomic MFA lockout, concurrent single-use backup codes, infra error distinction, and durable denied audits", async () => {
    const startMs = Date.now();
    currentTime = new Date(startMs);
    const ownerSecret = generateBase32Secret();
    await authService.bootstrapOwner({
      email: "owner.r04@infobanglibali.test",
      name: "Owner R04",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["CONCUR-1111", "CONCUR-2222"],
    });
    const ownerAuth = await signInWithMfa(
      "owner.r04@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );

    // 5 concurrent wrong MFA attempts -> zero lost increments, atomic lockout at 5
    const concurrentFails = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((i) =>
        authService.verifyStepUpMfa(
          new Headers({ cookie: ownerAuth.cookie }),
          { code: "000000" },
          `req-r04-conc-${i}`,
        ),
      ),
    );
    expect(concurrentFails.every((r) => r.status === "rejected")).toBe(true);

    const [tfAfterConc] = await db
      .select()
      .from(authTwoFactors)
      .where(eq(authTwoFactors.userId, ownerAuth.userId));
    expect(tfAfterConc!.failedVerificationCount).toBe(5);
    expect(tfAfterConc!.lockedUntil).not.toBeNull();

    // Valid TOTP rejected while locked
    await expect(
      authService.verifyStepUpMfa(
        new Headers({ cookie: ownerAuth.cookie }),
        { code: generateTotpCode(ownerSecret, startMs) },
        "req-r04-while-locked",
      ),
    ).rejects.toMatchObject({ status: 429, code: "MFA_LOCKED" });

    // Lockout expires after 16m; infra error must NOT increment counter or return INVALID_MFA_CODE
    currentTime = new Date(startMs + 16 * 60 * 1000);
    const brokenAuth = {
      ...auth,
      api: {
        ...auth.api,
        verifyTOTP: async () => {
          throw new Error("Simulated KMS / DB timeout");
        },
      },
    } as unknown as CmsAuth;
    const serviceWithInfraFailure = createM01AuthService({
      db,
      auth: brokenAuth,
      secret: testSecret,
      secureCookies: false,
      clock: () => currentTime,
    });
    await expect(
      serviceWithInfraFailure.verifyStepUpMfa(
        new Headers({ cookie: ownerAuth.cookie }),
        { code: "123456" },
        "req-r04-infra",
      ),
    ).rejects.toMatchObject({ status: 503, code: "MFA_UNAVAILABLE" });

    // Lockout was lazily cleared, and infra error kept failedVerificationCount at 0
    const [tfAfterInfra] = await db
      .select()
      .from(authTwoFactors)
      .where(eq(authTwoFactors.userId, ownerAuth.userId));
    expect(tfAfterInfra!.failedVerificationCount).toBe(0);

    // Concurrent single-use backup code: at most 1 succeeds
    const backupRace = await Promise.allSettled([
      authService.verifyStepUpMfa(
        new Headers({ cookie: ownerAuth.cookie }),
        { backupCode: "CONCUR-1111" },
        "req-r04-bk-1",
      ),
      authService.verifyStepUpMfa(
        new Headers({ cookie: ownerAuth.cookie }),
        { backupCode: "CONCUR-1111" },
        "req-r04-bk-2",
      ),
    ]);
    expect(backupRace.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(backupRace.filter((r) => r.status === "rejected")).toHaveLength(1);

    // M01-R05: Durable denied audits on rolled-back/rejected role switch & self-approval
    const staffUser = await inviteAndEnrollUser({
      inviterCookie: ownerAuth.cookie,
      email: "staff.r05@infobanglibali.test",
      name: "Staff R05",
      password: "StaffStrongPassword!99",
      accountTier: "staff",
      grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
    });
    const staffCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: staffUser.cookie }),
      "req-r05-staff",
    );
    await expect(
      authService.switchActiveRole(staffCtx, {
        grantId: staffUser.homeGrantId,
      }),
    ).rejects.toMatchObject({ status: 403, code: "SWITCH_NOT_ELIGIBLE" });

    const [switchDenyAudit] = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.traceId, "req-r05-staff"),
          eq(auditEvents.outcome, "denied"),
        ),
      );
    expect(switchDenyAudit).toBeDefined();
    expect(switchDenyAudit!.action).toBe("session.active_role.switch");

    // Audit unavailability rolls back allowed business tx & fails closed
    const failingAuditDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return async () => {
            throw new Error("Audit DB down");
          };
        }
        if (prop === "transaction") {
          return async (fn: (tx: unknown) => Promise<unknown>) =>
            target.transaction(async (tx) => {
              const txProxy = new Proxy(tx, {
                get(tTarget, tProp, tReceiver) {
                  if (tProp === "execute") {
                    return async () => {
                      throw new Error("Audit DB down inside tx");
                    };
                  }
                  return Reflect.get(tTarget, tProp, tReceiver);
                },
              });
              return fn(txProxy);
            });
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as CmsDatabase;

    const failAuditService = createM01AuthService({
      db: failingAuditDb,
      auth,
      secret: testSecret,
      secureCookies: false,
      clock: () => currentTime,
    });
    const oCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: ownerAuth.cookie }),
      "req-r05-auditfail",
    );
    await expect(
      failAuditService.createInvitation(oCtx, {
        email: "unwritten.r05@infobanglibali.test",
        name: "Unwritten",
        accountTier: "staff",
        switchEligible: false,
        grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      }),
    ).rejects.toMatchObject({ status: 503, code: "AUDIT_UNAVAILABLE" });
    const leakedInv = await db
      .select()
      .from(userInvitations)
      .where(eq(userInvitations.email, "unwritten.r05@infobanglibali.test"));
    expect(leakedInv).toHaveLength(0);
  });

  it("M01-R06: enforces one-time concurrent-safe owner bootstrap and input validation", async () => {
    await expect(
      authService.bootstrapOwner({
        email: "bad-email",
        name: "X",
        password: "short",
        totpSecret: "short",
        backupCodes: [],
      }),
    ).rejects.toMatchObject({ status: 422, code: "VALIDATION_ERROR" });

    const race = await Promise.allSettled([
      authService.bootstrapOwner({
        email: "boot1@infobanglibali.test",
        name: "Boot One",
        password: "Boot1StrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["BOOT-11111"],
        requestId: "req-boot-1",
      }),
      authService.bootstrapOwner({
        email: "boot2@infobanglibali.test",
        name: "Boot Two",
        password: "Boot2StrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["BOOT-22222"],
        requestId: "req-boot-2",
      }),
    ]);

    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = race.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === "rejected") {
      expect(rejected[0].reason).toMatchObject({
        status: 409,
        code: "BOOTSTRAP_ALREADY_INITIALIZED",
      });
    }
    const owners = await db.select().from(users);
    expect(owners).toHaveLength(1);
  });

  it("M01-R07: rejects insecure production runtime configs, weak secrets, wildcard origins, and untrusted proxy headers while preserving loopback dev", () => {
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL!;
    const strongSecret = randomBytes(32).toString("hex");

    // Prod without CMS_BASE_URL rejected
    expect(() =>
      createCmsRuntimeFromEnv({
        NODE_ENV: "production",
        CMS_RUNTIME_DATABASE_URL: cmsUrl,
        CMS_AUTH_SECRET: strongSecret,
      } as NodeJS.ProcessEnv),
    ).toThrowError(/CMS_BASE_URL must be explicitly configured/);

    // Prod with http:// rejected
    expect(() =>
      createCmsRuntimeFromEnv({
        NODE_ENV: "production",
        CMS_RUNTIME_DATABASE_URL: cmsUrl,
        CMS_AUTH_SECRET: strongSecret,
        CMS_BASE_URL: "http://cms.infobanglibali.com",
      } as NodeJS.ProcessEnv),
    ).toThrowError(/must use HTTPS in production/);

    // Weak secret rejected
    expect(() =>
      createCmsRuntimeFromEnv({
        NODE_ENV: "development",
        CMS_RUNTIME_DATABASE_URL: cmsUrl,
        CMS_AUTH_SECRET: "secret",
        CMS_BASE_URL: "http://127.0.0.1:3002",
      } as NodeJS.ProcessEnv),
    ).toThrowError(/high-entropy characters/);

    // Wildcard or non-loopback HTTP trusted origin rejected
    expect(() =>
      createCmsRuntimeFromEnv({
        NODE_ENV: "production",
        CMS_RUNTIME_DATABASE_URL: cmsUrl,
        CMS_AUTH_SECRET: strongSecret,
        CMS_BASE_URL: "https://cms.infobanglibali.com",
        CMS_TRUSTED_ORIGINS: "https://*.infobanglibali.com",
      } as NodeJS.ProcessEnv),
    ).toThrowError(/without wildcards/);

    // Untrusted x-forwarded-for ignored by default
    const spoofedHeaders = new Headers({ "x-forwarded-for": "203.0.113.99" });
    expect(resolveTrustedClientIp(spoofedHeaders, false)).toBeNull();
    expect(resolveTrustedClientIp(spoofedHeaders, true)).toBe("203.0.113.99");

    // Valid production runtime succeeds with proxy trust disabled by default
    const prodRuntime = createCmsRuntimeFromEnv({
      NODE_ENV: "production",
      CMS_RUNTIME_DATABASE_URL: cmsUrl,
      CMS_AUTH_SECRET: strongSecret,
      CMS_BASE_URL: "https://cms.infobanglibali.com",
      CMS_TRUSTED_ORIGINS: "https://cms.infobanglibali.com",
    } as NodeJS.ProcessEnv);
    expect(prodRuntime.trustProxyHeaders).toBe(false);
    expect(prodRuntime.baseURL).toBe("https://cms.infobanglibali.com");
    void prodRuntime.pool.end();
  });

  it("Section 4: prevents delegated Admin from wiping Owner/cross-desk grants, scopes Staff/Admin audit reads, rejects legacy roles, and exercises HTTP route handlers", async () => {
    const { owner, firstAdmin } = await setupOwnerAndFirstAdmin("sec4", {
      scopeType: "org",
      scopeKey: "org",
    });
    const adminBangli = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      confirmingAdminCookie: firstAdmin.cookie,
      email: "admin.bangli.sec4@infobanglibali.test",
      name: "Admin Bangli Sec4",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
    });
    const staffKintamani = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      email: "staff.kintamani.sec4@infobanglibali.test",
      name: "Staff Kintamani",
      password: "StaffStrongPassword!99",
      accountTier: "staff",
      grants: [
        { role: "staff", scopeType: "desk", scopeKey: "desk:kintamani" },
      ],
    });
    const adminOrg = { cookie: firstAdmin.cookie, userId: firstAdmin.userId };

    const prevEnv: Record<string, string | undefined> = {
      CMS_RUNTIME_DATABASE_URL: process.env.CMS_RUNTIME_DATABASE_URL,
      CMS_AUTH_SECRET: process.env.CMS_AUTH_SECRET,
      CMS_BASE_URL: process.env.CMS_BASE_URL,
      CMS_TRUSTED_ORIGINS: process.env.CMS_TRUSTED_ORIGINS,
    };
    process.env.CMS_AUTH_SECRET = testSecret;
    process.env.CMS_BASE_URL = CMS_ORIGIN;
    process.env.CMS_TRUSTED_ORIGINS = CMS_ORIGIN;
    try {
      // Desk Admin CANNOT wipe Owner's grants (empty array via real route handler -> lacks roles.manage)
      const wipeOwnerRes = await putGrantsRoute(
        makeCmsRequest(`/api/v1/users/${owner.userId}/grants`, {
          method: "PUT",
          cookie: adminBangli.cookie,
          body: { grants: [], reason: "Attempted owner suspension" },
          extraHeaders: { "if-match": "1" },
        }),
        { params: Promise.resolve({ id: owner.userId }) },
      );
      expect(wipeOwnerRes.status).toBe(403);
      expect(wipeOwnerRes.headers.get("cache-control")).toBe(
        "private, no-store",
      );

      // Desk Admin (desk:bangli) CANNOT modify Staff in desk:kintamani
      const adminCtx = await authService.requireAuthenticatedSession(
        new Headers({ cookie: adminBangli.cookie }),
        "req-sec4-admin-ctx",
      );
      await expect(
        authService.proposeOrApplyGrantChange(adminCtx, {
          targetUserId: staffKintamani.userId,
          grants: [],
          reason: "Attempt unauthorized revoke",
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });

      // Owner still active
      const [ownerStillActive] = await db
        .select()
        .from(users)
        .where(eq(users.id, owner.userId));
      expect(ownerStillActive!.status).toBe("active");

      // Staff audit.read returns ONLY Staff's own events
      const staffCtx = await authService.requireAuthenticatedSession(
        new Headers({ cookie: staffKintamani.cookie }),
        "req-sec4-st-audit",
      );
      const staffAudit = await authService.listAuditEvents(staffCtx, {
        limit: 100,
      });
      expect(staffAudit.length).toBeGreaterThanOrEqual(1);
      expect(
        staffAudit.every((ev) => ev.actorUserId === staffKintamani.userId),
      ).toBe(true);

      // Org Admin audit.read does not expose non-editorial Owner bootstrap/governance events
      const adminOrgCtx = await authService.requireAuthenticatedSession(
        new Headers({ cookie: adminOrg.cookie }),
        "req-sec4-ao-audit",
      );
      const adminOrgAudit = await authService.listAuditEvents(adminOrgCtx, {
        limit: 100,
      });
      expect(
        adminOrgAudit.some((ev) => ev.action === "user.bootstrap_owner"),
      ).toBe(false);

      // Exercise real Next.js catch-all & v1 route handlers over HTTP with security headers check
      const baOk = await betterAuthGetRoute(makeCmsRequest("/api/auth/ok"));
      expect(baOk.headers.get("cache-control")).toBe("private, no-store");
      expect(baOk.headers.get("x-content-type-options")).toBe("nosniff");

      const baDisableForbidden = await betterAuthPostRoute(
        makeCmsRequest("/api/auth/two-factor/disable", {
          method: "POST",
          cookie: owner.cookie,
          body: { password: "OwnerStrongPassword!99" },
        }),
      );
      expect(baDisableForbidden.status).toBe(404);

      const legacyRoleRes = await createInvitationRoute(
        makeCmsRequest("/api/v1/users/invitations", {
          method: "POST",
          cookie: owner.cookie,
          body: {
            email: "legacy.role@infobanglibali.test",
            name: "Legacy Role",
            accountTier: "chief",
            switchEligible: false,
            grants: [{ role: "chief", scopeType: "org", scopeKey: "org" }],
          },
        }),
      );
      expect(legacyRoleRes.status).toBe(422);

      // Mass-assignment unknown field rejected with 422 on createInvitation
      const massAssignRes = await createInvitationRoute(
        makeCmsRequest("/api/v1/users/invitations", {
          method: "POST",
          cookie: owner.cookie,
          body: {
            email: "mass@infobanglibali.test",
            name: "Mass",
            accountTier: "staff",
            switchEligible: false,
            grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
            isSuperAdmin: true,
          },
        }),
      );
      expect(massAssignRes.status).toBe(422);

      // Missing If-Match header rejected with 400
      const missingIfMatchRes = await putGrantsRoute(
        makeCmsRequest(`/api/v1/users/${staffKintamani.userId}/grants`, {
          method: "PUT",
          cookie: owner.cookie,
          body: { grants: [], reason: "Missing If-Match" },
        }),
        { params: Promise.resolve({ id: staffKintamani.userId }) },
      );
      expect(missingIfMatchRes.status).toBe(400);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }

    // Silence unused route reference warnings while asserting imports
    expect(typeof getMeRoute).toBe("function");
    expect(typeof switchRoleRoute).toBe("function");
    expect(typeof stepUpRoute).toBe("function");
    expect(typeof listAuditRoute).toBe("function");
    expect(authorizationChanges).toBeDefined();
    expect(mergeCookieHeader("", [])).toBe("");
  });

  it("M01-F01: evaluates fresh post-lock time for session, step-up, proposal expiry, role switching, and monotonic lastActivityAt", async () => {
    const t0 = Date.now();
    currentTime = new Date(t0);
    const { owner, firstAdmin } = await setupOwnerAndFirstAdmin("f01");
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
    const [ownerMainGrant] = await db
      .select()
      .from(roleGrants)
      .where(
        and(eq(roleGrants.userId, owner.userId), eq(roleGrants.role, "owner")),
      );
    const staff = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      email: "staff.f01@infobanglibali.test",
      name: "Staff F01",
      password: "StaffStrongPassword!99",
      accountTier: "staff",
      grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
    });

    // 1. Monotonic lastActivityAt: slower earlier request must never rewind newer lastActivityAt
    currentTime = new Date(t0 + 20_000);
    const newerCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner.cookie }),
      "req-f01-newer",
    );
    expect(newerCtx.session.lastActivityAt.getTime()).toBe(t0 + 20_000);

    currentTime = new Date(t0 + 5_000);
    const olderCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner.cookie }),
      "req-f01-older",
    );
    expect(olderCtx.session.lastActivityAt.getTime()).toBe(t0 + 20_000);

    const [persistedSess] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, newerCtx.session.id));
    expect(persistedSess!.lastActivityAt.getTime()).toBe(t0 + 20_000);

    // 2. Step-up expiration while waiting for lock on users row
    currentTime = new Date(t0 + 4 * 60 * 1000 + 50_000);
    const ownerPreWaitCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner.cookie }),
      "req-f01-stepup-prelock",
    );
    const lockConn = await cmsConn2Pool.connect();
    try {
      await lockConn.query("BEGIN");
      await lockConn.query(
        "SELECT id FROM private_core.users WHERE id = $1 FOR UPDATE",
        [owner.userId],
      );

      const waitingInv = authService.createInvitation(ownerPreWaitCtx, {
        email: "locked.stepup@infobanglibali.test",
        name: "Locked",
        accountTier: "staff",
        switchEligible: false,
        grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      });
      const stepUpWaitingProposal =
        authService.proposeOrApplyAccountPolicyChange(ownerPreWaitCtx, {
          targetUserId: staff.userId,
          accountTier: "admin",
          switchEligible: false,
          homeGrantId: null,
          grants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
          reason: "Step-up lock race",
          expectedVersion: 1,
        });
      await new Promise((r) => setTimeout(r, 30));

      currentTime = new Date(t0 + 5 * 60 * 1000 + 2000);
      await lockConn.query("COMMIT");

      // Attach rejection handlers synchronously: both mutations settle
      // rejected within microtasks of each other after COMMIT, so awaiting
      // them sequentially can leave the second rejection unhandled and fail
      // the run even though both assertions would pass.
      const [invResult, proposalResult] = await Promise.allSettled([
        waitingInv,
        stepUpWaitingProposal,
      ]);
      expect(invResult.status).toBe("rejected");
      expect(proposalResult.status).toBe("rejected");
      expect(invResult).toMatchObject({
        status: "rejected",
        reason: { status: 403, code: "STEP_UP_REQUIRED" },
      });
      expect(proposalResult).toMatchObject({
        status: "rejected",
        reason: { status: 403, code: "STEP_UP_REQUIRED" },
      });
    } finally {
      lockConn.release();
    }

    // 3. Proposal expiration while waiting for authorization_changes row lock
    currentTime = new Date(t0 + 5 * 60 * 1000 + 10_000);
    await authService.verifyStepUpMfa(
      new Headers({ cookie: owner.cookie }),
      { code: generateTotpCode(owner.secret) },
      "req-f01-o1-step",
    );
    const o1FreshCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner.cookie }),
      "req-f01-o1-prop",
    );
    const proposal = await authService.proposeOrApplyAccountPolicyChange(
      o1FreshCtx,
      {
        targetUserId: staff.userId,
        accountTier: "admin",
        switchEligible: false,
        homeGrantId: null,
        grants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
        reason: "Proposal lock expiration test",
        expectedVersion: 1,
      },
    );
    if (proposal.mode !== "pending_approval")
      throw new Error("Expected pending");

    await authService.verifyStepUpMfa(
      new Headers({ cookie: firstAdmin.cookie }),
      { code: generateTotpCode(firstAdmin.secret) },
      "req-f01-a1-step",
    );
    const a1FreshCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: firstAdmin.cookie }),
      "req-f01-a1-app",
    );

    const propLockConn = await cmsConn2Pool.connect();
    try {
      await propLockConn.query("BEGIN");
      await propLockConn.query(
        "SELECT id FROM private_core.authorization_changes WHERE id = $1 FOR UPDATE",
        [proposal.changeId],
      );
      const pendingApprove = authService.approveAuthorizationChange(
        a1FreshCtx,
        {
          targetUserId: staff.userId,
          changeId: proposal.changeId,
          proposalHash: proposal.proposalHash,
          decision: "approved",
        },
      );
      await new Promise((r) => setTimeout(r, 30));
      await propLockConn.query(
        "UPDATE private_core.authorization_changes SET expires_at = $1 WHERE id = $2",
        [new Date(currentTime.getTime() + 1000), proposal.changeId],
      );
      currentTime = new Date(currentTime.getTime() + 2000);
      await propLockConn.query("COMMIT");

      await expect(pendingApprove).rejects.toMatchObject({
        status: 409,
        code: "PROPOSAL_EXPIRED",
      });
      const [expiredRow] = await db
        .select()
        .from(authorizationChanges)
        .where(eq(authorizationChanges.id, proposal.changeId));
      expect(expiredRow!.decision).toBe("expired");
    } finally {
      propLockConn.release();
    }

    // 4. Role switch near expiry + absolute session expiration while waiting for lock
    const ownerSignInMs = currentTime.getTime();
    const ownerFresh = await signInWithMfa(
      "owner.f01@infobanglibali.test",
      "OwnerStrongPassword!99",
      owner.secret,
    );

    currentTime = new Date(ownerSignInMs + SESSION_ABSOLUTE_LIFETIME_MS - 1500);
    await db
      .update(sessions)
      .set({ lastActivityAt: new Date(currentTime.getTime() - 1000) })
      .where(eq(sessions.userId, owner.userId));
    const nearExpiryCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: ownerFresh.cookie }),
      "req-f01-near-expiry",
    );
    const clampedSwitch = await authService.switchActiveRole(nearExpiryCtx, {
      grantId: ownerStaffGrant!.id,
    });
    expect(clampedSwitch.setCookieHeader).toContain("Max-Age=1");
    const switchedCookie = clampedSwitch.setCookieHeader.split(";")[0]!;

    currentTime = new Date(ownerSignInMs + SESSION_ABSOLUTE_LIFETIME_MS - 500);
    const almostExpiredCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: switchedCookie }),
      "req-f01-lock-expiry",
    );
    const switchLockConn = await cmsConn2Pool.connect();
    try {
      await switchLockConn.query("BEGIN");
      await switchLockConn.query(
        "SELECT id FROM private_core.users WHERE id = $1 FOR UPDATE",
        [owner.userId],
      );
      const pendingSwitch = authService.switchActiveRole(almostExpiredCtx, {
        grantId: ownerMainGrant!.id,
      });
      await new Promise((r) => setTimeout(r, 30));
      currentTime = new Date(
        ownerSignInMs + SESSION_ABSOLUTE_LIFETIME_MS + 1000,
      );
      await switchLockConn.query("COMMIT");

      await expect(pendingSwitch).rejects.toMatchObject({
        status: 401,
        code: "SESSION_EXPIRED",
      });
    } finally {
      switchLockConn.release();
    }
  });

  it("M01-F02: blocks Owner and switch-eligible bypasses via invitations while preserving one-time bootstrap", async () => {
    currentTime = new Date();
    const ownerSecret = generateBase32Secret();
    await authService.bootstrapOwner({
      email: "owner1.f02@infobanglibali.test",
      name: "Owner1 F02",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["F02-11111"],
    });

    await expect(
      authService.bootstrapOwner({
        email: "second.owner.f02@infobanglibali.test",
        name: "Rogue Owner",
        password: "OwnerStrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["F02-22222"],
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "BOOTSTRAP_ALREADY_INITIALIZED",
    });

    const ownerAuth = await signInWithMfa(
      "owner1.f02@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    const ownerCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: ownerAuth.cookie }),
      "req-f02-ctx",
    );

    // 1. Inviting accountTier=owner blocked even by active Owner
    await expect(
      authService.createInvitation(ownerCtx, {
        email: "sneaky.owner@infobanglibali.test",
        name: "Sneaky Owner",
        accountTier: "owner",
        switchEligible: false,
        grants: [{ role: "owner", scopeType: "org", scopeKey: "org" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      }),
    ).rejects.toMatchObject({ status: 403, code: "DELEGATION_DENIED" });

    // 2. Inviting switchEligible=true blocked
    await expect(
      authService.createInvitation(ownerCtx, {
        email: "sneaky.admin@infobanglibali.test",
        name: "Sneaky Admin",
        accountTier: "admin",
        switchEligible: true,
        grants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      }),
    ).rejects.toMatchObject({ status: 403, code: "APPROVAL_REQUIRED" });

    // 3. PostgreSQL CHECK constraint itself prevents inserting owner or switchEligible=true invitations
    await expect(
      cmsPool.query(
        `INSERT INTO private_core.user_invitations
         (email, name, token_hash, invited_by_user_id, account_tier, switch_eligible, proposed_grants, home_grant_index, proposal_hash, expires_at)
         VALUES ($1, $2, $3, $4, 'owner', false, '[{"role":"owner","scopeType":"org","scopeKey":"org"}]'::jsonb, 0, $5, now() + interval '1 hour')`,
        [
          "forged.owner@infobanglibali.test",
          "Forged Owner",
          createHmac("sha256", "k").update("dummy-forged-1").digest("hex"),
          ownerAuth.userId,
          createHmac("sha256", "k").update("dummy-hash-1").digest("hex"),
        ],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 4. Unapproved Admin invitation cannot be accepted
    const pendingAdminInv = await authService.createInvitation(ownerCtx, {
      email: "unapproved.admin@infobanglibali.test",
      name: "Unapproved Admin",
      accountTier: "admin",
      switchEligible: false,
      grants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
      homeGrantIndex: 0,
      expiresInHours: 24,
    });
    expect(pendingAdminInv.approvalRequired).toBe(true);

    // Verify revoked invitation via direct valid staff invite + DB revoke
    const validInv = await authService.createInvitation(ownerCtx, {
      email: "revoked.f02@infobanglibali.test",
      name: "Revoked Inv",
      accountTier: "staff",
      switchEligible: false,
      grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
      homeGrantIndex: 0,
      expiresInHours: 24,
    });
    await db
      .update(userInvitations)
      .set({ revokedAt: currentTime })
      .where(eq(userInvitations.id, validInv.invitationId));
    await expect(
      authService.acceptInvitation({
        token: validInv.token!,
        password: "StrongPassword!99",
        requestId: "req-f02-revoked-acc",
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_INVITATION" });

    // Verify audit events recorded denials durably
    const deniedAudits = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, "user.invitation.create"),
          eq(auditEvents.outcome, "denied"),
        ),
      );
    expect(deniedAudits.length).toBeGreaterThanOrEqual(2);
  });

  it("M01-F03: enforces desk/tier authority, staleness, and self-action checks on authorization change rejection", async () => {
    currentTime = new Date();
    const { owner, firstAdmin } = await setupOwnerAndFirstAdmin("f03", {
      scopeType: "org",
      scopeKey: "org",
    });

    const adminBangli = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      confirmingAdminCookie: firstAdmin.cookie,
      email: "admin.bangli.f03@infobanglibali.test",
      name: "Admin Bangli",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
    });
    const adminKintamani = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      confirmingAdminCookie: firstAdmin.cookie,
      email: "admin.kintamani.f03@infobanglibali.test",
      name: "Admin Kintamani",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      grants: [
        { role: "admin", scopeType: "desk", scopeKey: "desk:kintamani" },
      ],
    });
    const staffBangli = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      email: "staff.bangli.f03@infobanglibali.test",
      name: "Staff Bangli",
      password: "StaffStrongPassword!99",
      accountTier: "staff",
      grants: [{ role: "staff", scopeType: "desk", scopeKey: "desk:bangli" }],
    });

    const o1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner.cookie }),
      "req-f03-o1",
    );
    const orgAdminCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: firstAdmin.cookie }),
      "req-f03-org-admin",
    );
    const abCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: adminBangli.cookie }),
      "req-f03-ab",
    );
    const akCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: adminKintamani.cookie }),
      "req-f03-ak",
    );

    // Proposal A: Bangli Staff grant expansion (Owner proposes -> distinct Admin decides)
    const propStaff = await authService.proposeOrApplyGrantChange(o1Ctx, {
      targetUserId: staffBangli.userId,
      grants: [
        { role: "staff", scopeType: "desk", scopeKey: "desk:bangli" },
        { role: "staff", scopeType: "assigned", scopeKey: "assigned" },
      ],
      reason: "Expand Bangli staff grant to assigned cases",
      expectedVersion: 1,
    });
    if (propStaff.mode !== "pending_approval")
      throw new Error("Expected pending");

    // 1. Cross-desk Admin (kintamani) CANNOT reject bangli proposal
    await expect(
      authService.approveAuthorizationChange(akCtx, {
        targetUserId: staffBangli.userId,
        changeId: propStaff.changeId,
        proposalHash: propStaff.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 403, code: "DELEGATION_DENIED" });

    // 2. Requester (owner) CANNOT reject own proposal (neither under owner nor switched admin grant)
    await expect(
      authService.approveAuthorizationChange(o1Ctx, {
        targetUserId: staffBangli.userId,
        changeId: propStaff.changeId,
        proposalHash: propStaff.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });

    const [o1AdminGrant] = await db
      .insert(roleGrants)
      .values({
        userId: owner.userId,
        role: "admin",
        scopeType: "org",
        scopeKey: "org",
        grantedByUserId: owner.userId,
      })
      .returning();
    const o1Switched = await authService.switchActiveRole(o1Ctx, {
      grantId: o1AdminGrant!.id,
    });
    const o1AsAdminCookie = o1Switched.setCookieHeader.split(";")[0]!;
    await expect(
      authService.approveAuthorizationChange(
        await authService.requireAuthenticatedSession(
          new Headers({ cookie: o1AsAdminCookie }),
          "req-f03-o1-as-admin",
        ),
        {
          targetUserId: staffBangli.userId,
          changeId: propStaff.changeId,
          proposalHash: propStaff.proposalHash,
          decision: "rejected",
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: "SELF_ACTION_DENIED" });

    // Return Owner cleanly back to active owner grant
    const o1ReturnRes = await authService.switchActiveRole(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: o1AsAdminCookie }),
        "req-f03-o1-back",
      ),
      { grantId: owner.homeGrantId },
    );
    const o1BackCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: o1ReturnRes.setCookieHeader.split(";")[0]! }),
      "req-f03-o1-back-ctx",
    );

    // Proposal MUST remain pending
    const [stillPending] = await db
      .select()
      .from(authorizationChanges)
      .where(eq(authorizationChanges.id, propStaff.changeId));
    expect(stillPending!.decision).toBe("pending");

    // 3. Independent Org Admin CAN reject; replay fails
    const rejRes = await authService.approveAuthorizationChange(orgAdminCtx, {
      targetUserId: staffBangli.userId,
      changeId: propStaff.changeId,
      proposalHash: propStaff.proposalHash,
      decision: "rejected",
      reason: "Desk staffing duplicate",
    });
    expect(rejRes.decision).toBe("rejected");

    await expect(
      authService.approveAuthorizationChange(orgAdminCtx, {
        targetUserId: staffBangli.userId,
        changeId: propStaff.changeId,
        proposalHash: propStaff.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 409, code: "APPROVAL_REPLAY" });

    // 4. Target Admin CANNOT reject proposal concerning themselves
    const propAdminSelf = await authService.proposeOrApplyGrantChange(
      o1BackCtx,
      {
        targetUserId: adminBangli.userId,
        grants: [
          { role: "admin", scopeType: "desk", scopeKey: "desk:bangli" },
          { role: "admin", scopeType: "desk", scopeKey: "desk:susut" },
        ],
        reason: "Admin extra desk grant for self-rejection test",
        expectedVersion: 1,
      },
    );
    if (propAdminSelf.mode !== "pending_approval")
      throw new Error("Expected pending");
    await expect(
      authService.approveAuthorizationChange(abCtx, {
        targetUserId: adminBangli.userId,
        changeId: propAdminSelf.changeId,
        proposalHash: propAdminSelf.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 403, code: "SELF_ACTION_DENIED" });

    // Cross-desk Admin CANNOT reject another Admin's cross-desk expansion
    await expect(
      authService.approveAuthorizationChange(akCtx, {
        targetUserId: adminBangli.userId,
        changeId: propAdminSelf.changeId,
        proposalHash: propAdminSelf.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 403, code: "DELEGATION_DENIED" });

    // Org Admin CAN reject it cleanly
    const orgRej = await authService.approveAuthorizationChange(orgAdminCtx, {
      targetUserId: adminBangli.userId,
      changeId: propAdminSelf.changeId,
      proposalHash: propAdminSelf.proposalHash,
      decision: "rejected",
    });
    expect(orgRej.decision).toBe("rejected");

    const rejectDeniedAudits = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, "authorization_change.reject"),
          eq(auditEvents.outcome, "denied"),
        ),
      );
    expect(rejectDeniedAudits.length).toBeGreaterThanOrEqual(4);
  });

  it("M01-F04: verifies Better Auth 1.7.29 HTTP endpoint inventory with default-deny exposure and policy enforcement", async () => {
    currentTime = new Date();
    const ownerSecret = generateBase32Secret();
    await authService.bootstrapOwner({
      email: "owner.f04@infobanglibali.test",
      name: "Owner F04",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["F04-11111"],
    });
    const ownerAuth = await signInWithMfa(
      "owner.f04@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    const ownerCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: ownerAuth.cookie }),
      "req-f04-o1",
    );

    const repInv = await authService.createInvitation(ownerCtx, {
      email: "staff.f04@infobanglibali.test",
      name: "Staff F04",
      accountTier: "staff",
      switchEligible: false,
      grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
      homeGrantIndex: 0,
      expiresInHours: 24,
    });
    await authService.acceptInvitation({
      token: repInv.token!,
      password: "StaffStrongPassword!99",
      requestId: "req-f04-staff-acc",
    });
    const repPreSignIn = await auth.handler(
      makeCmsRequest("/api/auth/sign-in/email", {
        method: "POST",
        body: {
          email: "staff.f04@infobanglibali.test",
          password: "StaffStrongPassword!99",
        },
      }),
    );
    const repPreCookie = extractCookiePair(
      repPreSignIn.headers.getSetCookie(),
      "better-auth.session_token",
    )!;

    const prevEnv: Record<string, string | undefined> = {
      CMS_RUNTIME_DATABASE_URL: process.env.CMS_RUNTIME_DATABASE_URL,
      CMS_AUTH_SECRET: process.env.CMS_AUTH_SECRET,
      CMS_BASE_URL: process.env.CMS_BASE_URL,
      CMS_TRUSTED_ORIGINS: process.env.CMS_TRUSTED_ORIGINS,
    };
    process.env.CMS_AUTH_SECRET = testSecret;
    process.env.CMS_BASE_URL = CMS_ORIGIN;
    process.env.CMS_TRUSTED_ORIGINS = CMS_ORIGIN;

    try {
      // 1. All explicitly disabled Better Auth endpoints & arbitrary unknown subpaths MUST return 404 on catch-all HTTP route
      const disabledSample = BETTER_AUTH_DISABLED_PATHS.map((p) =>
        p.replace(":id", "github").replace(":token", "tok123"),
      );
      for (const path of [...disabledSample, "/unknown-plugin/route"]) {
        const res = await betterAuthPostRoute(
          makeCmsRequest(`/api/auth${path}`, {
            method: "POST",
            cookie: ownerAuth.cookie,
            body: { password: "OwnerStrongPassword!99" },
          }),
        );
        expect(res.status, `POST ${path} should be 404`).toBe(404);
      }

      // 2. Wrong HTTP method on allowed path returns 404 via default-deny allowlist
      const wrongMethod = await betterAuthGetRoute(
        makeCmsRequest("/api/auth/sign-in/email", {
          method: "GET",
          cookie: ownerAuth.cookie,
        }),
      );
      expect(wrongMethod.status).toBe(404);

      // 3. Account without MFA enrolled blocked on /list-sessions, /change-password, /two-factor/generate-backup-codes (403 MFA_REQUIRED)
      const listNoMfa = await betterAuthGetRoute(
        makeCmsRequest("/api/auth/list-sessions", {
          method: "GET",
          cookie: repPreCookie,
        }),
      );
      expect(listNoMfa.status).toBe(403);

      const chgPwdNoMfa = await betterAuthPostRoute(
        makeCmsRequest("/api/auth/change-password", {
          method: "POST",
          cookie: repPreCookie,
          body: {
            currentPassword: "RepStrongPassword!99",
            newPassword: "NewRepPassword!999",
          },
        }),
      );
      expect(chgPwdNoMfa.status).toBe(403);

      // 4. Already 2FA-enabled user cannot call /two-factor/enable again (403 MFA_ALREADY_ENABLED)
      const reEnable = await betterAuthPostRoute(
        makeCmsRequest("/api/auth/two-factor/enable", {
          method: "POST",
          cookie: ownerAuth.cookie,
          body: { password: "OwnerStrongPassword!99" },
        }),
      );
      expect(reEnable.status).toBe(403);

      // 5. /list-sessions works for active 2FA user, and /change-password + /generate-backup-codes require fresh step-up (<5m)
      const listOk = await betterAuthGetRoute(
        makeCmsRequest("/api/auth/list-sessions", {
          method: "GET",
          cookie: ownerAuth.cookie,
        }),
      );
      expect(listOk.status).toBe(200);

      // Backdate mfaVerifiedAt by 6m so both real-clock runtime route and test service treat step-up as expired
      await db
        .update(sessions)
        .set({
          mfaVerifiedAt: new Date(Date.now() - 6 * 60 * 1000),
        })
        .where(eq(sessions.userId, ownerCtx.actor.id));
      const genBackupStale = await betterAuthPostRoute(
        makeCmsRequest("/api/auth/two-factor/generate-backup-codes", {
          method: "POST",
          cookie: ownerAuth.cookie,
          body: { password: "OwnerStrongPassword!99" },
        }),
      );
      expect(genBackupStale.status).toBe(403);

      const chgPwdStale = await betterAuthPostRoute(
        makeCmsRequest("/api/auth/change-password", {
          method: "POST",
          cookie: ownerAuth.cookie,
          body: {
            currentPassword: "OwnerStrongPassword!99",
            newPassword: "OwnerNewPassword!99",
          },
        }),
      );
      expect(chgPwdStale.status).toBe(403);

      // Refresh step-up -> sensitive operations succeed
      currentTime = new Date();
      await authService.verifyStepUpMfa(
        new Headers({ cookie: ownerAuth.cookie }),
        { code: generateTotpCode(ownerSecret) },
        "req-f04-stepup",
      );
      const genBackupFresh = await betterAuthPostRoute(
        makeCmsRequest("/api/auth/two-factor/generate-backup-codes", {
          method: "POST",
          cookie: ownerAuth.cookie,
          body: { password: "OwnerStrongPassword!99" },
        }),
      );
      expect(genBackupFresh.status).toBe(200);
      expect(BETTER_AUTH_ALLOWED_ENDPOINTS.length).toBe(14);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it("M01-RA: enforces PostgreSQL single-Owner invariants, first-Admin ceremony lock, same-actor switch isolation, cross-desk confirmation blocks, requester/approver revocation, and real HTTP governance routes", async () => {
    currentTime = new Date();
    const { owner, firstAdmin } = await setupOwnerAndFirstAdmin("ra", {
      scopeType: "org",
      scopeKey: "org",
    });
    const staffUser = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      email: "staff.ra@infobanglibali.test",
      name: "Staff RA",
      password: "StaffStrongPassword!99",
      accountTier: "staff",
      grants: [{ role: "staff", scopeType: "desk", scopeKey: "desk:bangli" }],
    });
    const deskAdminKintamani = await inviteAndEnrollUser({
      inviterCookie: owner.cookie,
      confirmingAdminCookie: firstAdmin.cookie,
      email: "admin.kintamani.ra@infobanglibali.test",
      name: "Admin Kintamani",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      grants: [
        { role: "admin", scopeType: "desk", scopeKey: "desk:kintamani" },
      ],
    });

    // 1. PostgreSQL constraints: singleton Owner index (23505) & grant-tier trigger/CHECKs (23514)
    await expect(
      cmsPool.query(
        `INSERT INTO private_core.users (name, email, status, account_tier, switch_eligible)
         VALUES ('Second Owner', 'dup.owner@infobanglibali.test', 'active', 'owner', true)`,
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      cmsPool.query(
        `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key)
         VALUES ($1, 'owner', 'org', 'org')`,
        [firstAdmin.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key)
         VALUES ($1, 'admin', 'org', 'org')`,
        [staffUser.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        `UPDATE private_core.users SET switch_eligible = true WHERE id = $1`,
        [firstAdmin.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        `UPDATE private_core.users SET account_tier = 'admin' WHERE id = $1`,
        [owner.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Direct call to trigger function denied even for cms_runtime
    await expect(
      cmsPool.query(`SELECT private_core.enforce_grant_tier_invariants()`),
    ).rejects.toMatchObject({ code: "42501" });

    // 2. Concurrent first-Admin provisioning race & non-reactivation after suspension
    const [r1, r2] = await Promise.allSettled([
      authService.provisionFirstAdmin({
        ownerUserId: owner.userId,
        email: "race1@infobanglibali.test",
        name: "Race Admin 1",
        password: "AdminStrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["RA-11111"],
        grant: { role: "admin", scopeType: "org", scopeKey: "org" },
      }),
      authService.provisionFirstAdmin({
        ownerUserId: owner.userId,
        email: "race2@infobanglibali.test",
        name: "Race Admin 2",
        password: "AdminStrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["RA-22222"],
        grant: { role: "admin", scopeType: "org", scopeKey: "org" },
      }),
    ]);
    expect(r1.status).toBe("rejected");
    expect(r2.status).toBe("rejected");

    // 3. Same-actor Owner switching into an explicitly granted Admin grant CANNOT confirm own proposal
    const [ownerAdminGrant] = await db
      .insert(roleGrants)
      .values({
        userId: owner.userId,
        role: "admin",
        scopeType: "org",
        scopeKey: "org",
        grantedByUserId: owner.userId,
      })
      .returning();

    const prevEnv: Record<string, string | undefined> = {
      CMS_RUNTIME_DATABASE_URL: process.env.CMS_RUNTIME_DATABASE_URL,
      CMS_AUTH_SECRET: process.env.CMS_AUTH_SECRET,
      CMS_BASE_URL: process.env.CMS_BASE_URL,
      CMS_TRUSTED_ORIGINS: process.env.CMS_TRUSTED_ORIGINS,
    };
    process.env.CMS_AUTH_SECRET = testSecret;
    process.env.CMS_BASE_URL = CMS_ORIGIN;
    process.env.CMS_TRUSTED_ORIGINS = CMS_ORIGIN;
    try {
      // Real HTTP routes: Owner proposes Admin invitation -> 202 (no token)
      const invHttpRes = await createInvitationRoute(
        makeCmsRequest("/api/v1/users/invitations", {
          method: "POST",
          cookie: owner.cookie,
          body: {
            email: "new.bangli.admin@infobanglibali.test",
            name: "New Bangli Admin",
            accountTier: "admin",
            switchEligible: false,
            grants: [
              { role: "admin", scopeType: "desk", scopeKey: "desk:bangli" },
            ],
          },
        }),
      );
      expect(invHttpRes.status).toBe(202);
      expect(invHttpRes.headers.get("cache-control")).toBe("private, no-store");
      const invJson = (await invHttpRes.json()) as {
        data: {
          invitationId: string;
          proposalHash: string;
          approvalRequired: boolean;
        };
      };
      expect(invJson.data.approvalRequired).toBe(true);

      // Cross-desk Kintamani Admin CANNOT confirm Bangli Admin invitation via HTTP route
      const crossDeskConfirmRes = await confirmInvitationRoute(
        makeCmsRequest(
          `/api/v1/users/invitations/${invJson.data.invitationId}/confirm`,
          {
            method: "POST",
            cookie: deskAdminKintamani.cookie,
            body: {
              proposalHash: invJson.data.proposalHash,
              decision: "approved",
            },
          },
        ),
        {
          params: Promise.resolve({ invitationId: invJson.data.invitationId }),
        },
      );
      expect(crossDeskConfirmRes.status).toBe(403);

      // Owner switches down to Admin grant, then tries to confirm own Admin invitation -> 403 SELF_ACTION_DENIED
      const switchToAdmin = await authService.switchActiveRole(
        await authService.requireAuthenticatedSession(
          new Headers({ cookie: owner.cookie }),
          "req-ra-switch-adm",
        ),
        { grantId: ownerAdminGrant!.id },
      );
      const ownerAsAdminCookie = switchToAdmin.setCookieHeader.split(";")[0]!;
      const selfConfirmRes = await confirmInvitationRoute(
        makeCmsRequest(
          `/api/v1/users/invitations/${invJson.data.invitationId}/confirm`,
          {
            method: "POST",
            cookie: ownerAsAdminCookie,
            body: {
              proposalHash: invJson.data.proposalHash,
              decision: "approved",
            },
          },
        ),
        {
          params: Promise.resolve({ invitationId: invJson.data.invitationId }),
        },
      );
      expect(selfConfirmRes.status).toBe(403);
      const selfConfirmJson = (await selfConfirmRes.json()) as {
        error: { code: string };
      };
      expect(selfConfirmJson.error.code).toBe("SELF_ACTION_DENIED");

      // Owner returns to owner grant cleanly
      await authService.verifyStepUpMfa(
        new Headers({ cookie: ownerAsAdminCookie }),
        { code: generateTotpCode(owner.secret) },
        "req-ra-back-stepup",
      );
      const returnOwner = await authService.switchActiveRole(
        await authService.requireAuthenticatedSession(
          new Headers({ cookie: ownerAsAdminCookie }),
          "req-ra-back-owner",
        ),
        { grantId: owner.homeGrantId },
      );
      const ownerFreshCookie = returnOwner.setCookieHeader.split(";")[0]!;

      // Org Admin confirms Admin invitation via HTTP -> 200 with activation token
      const orgConfirmRes = await confirmInvitationRoute(
        makeCmsRequest(
          `/api/v1/users/invitations/${invJson.data.invitationId}/confirm`,
          {
            method: "POST",
            cookie: firstAdmin.cookie,
            body: {
              proposalHash: invJson.data.proposalHash,
              decision: "approved",
            },
          },
        ),
        {
          params: Promise.resolve({ invitationId: invJson.data.invitationId }),
        },
      );
      expect(orgConfirmRes.status).toBe(200);
      const confirmedJson = (await orgConfirmRes.json()) as {
        data: { token: string };
      };
      expect(confirmedJson.data.token).toBeTruthy();

      // Tampering confirmed invitation fields in DB invalidates proposalHash at acceptInvitation
      await db
        .update(userInvitations)
        .set({ homeGrantIndex: 1 })
        .where(eq(userInvitations.id, invJson.data.invitationId));
      const acceptTamperedRes = await acceptInvitationRoute(
        makeCmsRequest("/api/v1/users/invitations/accept", {
          method: "POST",
          body: {
            token: confirmedJson.data.token,
            password: "StrongAdminPassword!99",
          },
        }),
      );
      expect(acceptTamperedRes.status).toBe(409);

      // Approver Admin suspended BEFORE deciding proposal while waiting on lock -> post-lock ACCOUNT_INACTIVE denial
      await authService.verifyStepUpMfa(
        new Headers({ cookie: ownerFreshCookie }),
        { code: generateTotpCode(owner.secret) },
        "req-ra-prop-step",
      );
      const staffPropRes = await accountPolicyRoute(
        makeCmsRequest(
          `/api/v1/users/${staffUser.userId}/account-policy-changes`,
          {
            method: "POST",
            cookie: ownerFreshCookie,
            extraHeaders: { "if-match": "1" },
            body: {
              accountTier: "admin",
              switchEligible: false,
              homeGrantId: null,
              grants: [
                { role: "admin", scopeType: "desk", scopeKey: "desk:bangli" },
              ],
              reason: "Promote staff to Bangli admin",
            },
          },
        ),
        { params: Promise.resolve({ id: staffUser.userId }) },
      );
      expect(staffPropRes.status).toBe(202);
      const propData = (await staffPropRes.json()) as {
        data: { changeId: string; proposalHash: string };
      };

      const lockConn = await cmsConn2Pool.connect();
      try {
        await lockConn.query("BEGIN");
        await lockConn.query(
          "SELECT id FROM private_core.users WHERE id = $1 FOR UPDATE",
          [firstAdmin.userId],
        );
        const pendingApprove = approveAuthzRoute(
          makeCmsRequest(
            `/api/v1/users/${staffUser.userId}/authorization-changes/${propData.data.changeId}/approve`,
            {
              method: "POST",
              cookie: firstAdmin.cookie,
              body: {
                proposalHash: propData.data.proposalHash,
                decision: "approved",
              },
            },
          ),
          {
            params: Promise.resolve({
              id: staffUser.userId,
              changeId: propData.data.changeId,
            }),
          },
        );
        await new Promise((r) => setTimeout(r, 30));
        await lockConn.query(
          "UPDATE private_core.users SET status = 'suspended', authz_epoch = authz_epoch + 1 WHERE id = $1",
          [firstAdmin.userId],
        );
        await lockConn.query("COMMIT");

        const approveRes = await pendingApprove;
        expect(approveRes.status).toBe(403);
      } finally {
        lockConn.release();
      }

      // Even though Admin #1 is now suspended, provisionFirstAdmin STILL stays permanently locked
      await expect(
        authService.provisionFirstAdmin({
          ownerUserId: owner.userId,
          email: "second.ceremony.after.suspend@infobanglibali.test",
          name: "Bypass Attempt",
          password: "AdminStrongPassword!99",
          totpSecret: generateBase32Secret(),
          backupCodes: ["RA-33333"],
          grant: { role: "admin", scopeType: "org", scopeKey: "org" },
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: "FIRST_ADMIN_ALREADY_INITIALIZED",
      });

      // Owner cannot be suspended/revoked sessions via normal revoke endpoint (403 DELEGATION_DENIED)
      const revokeOwnerRes = await revokeUserSessionsRoute(
        makeCmsRequest(`/api/v1/users/${owner.userId}/sessions/revoke`, {
          method: "POST",
          cookie: ownerFreshCookie,
          extraHeaders: { "if-match": "1" },
          body: { reason: "Attempt self session admin revoke" },
        }),
        { params: Promise.resolve({ id: owner.userId }) },
      );
      expect(revokeOwnerRes.status).toBe(403);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it("RA-F01..F03: enforces immutable initialization state, sole-Owner PostgreSQL invariants, and verified catalog attributes", async () => {
    const ownerSecret = generateBase32Secret();
    const owner = await authService.bootstrapOwner({
      email: "raf-owner@infobanglibali.test",
      name: "RAF Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["RAF-0001"],
    });

    const firstAdminSecret = generateBase32Secret();
    const firstAdmin = await authService.provisionFirstAdmin({
      ownerUserId: owner.userId,
      email: "raf-admin1@infobanglibali.test",
      name: "RAF Admin One",
      password: "AdminStrongPassword!99",
      totpSecret: firstAdminSecret,
      backupCodes: ["RAF-0002"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });

    const secondAdminSecret = generateBase32Secret();
    const secondAdminRes = await cmsPool.query<{ id: string }>(
      `INSERT INTO private_core.users (email, name, email_verified, two_factor_enabled, status, account_tier, switch_eligible)
       VALUES ('raf-admin2@infobanglibali.test', 'RAF Admin Two', true, true, 'active', 'admin', false)
       RETURNING id`,
    );
    const secondAdminId = secondAdminRes.rows[0]!.id;
    const secondAdminGrantRes = await cmsPool.query<{ id: string }>(
      `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key, granted_by_user_id)
       VALUES ($1, 'admin', 'org', 'org', $2)
       RETURNING id`,
      [secondAdminId, owner.userId],
    );
    await cmsPool.query(
      `UPDATE private_core.users SET home_grant_id = $1 WHERE id = $2`,
      [secondAdminGrantRes.rows[0]!.id, secondAdminId],
    );
    expect(secondAdminSecret.length).toBeGreaterThan(0);

    // RA-F01: cms_runtime cannot reset, replace, upsert, or delete system_initialization_state
    await expect(
      cmsPool.query(
        "UPDATE private_core.system_initialization_state SET first_admin_provisioned_at = NULL, first_admin_user_id = NULL WHERE singleton = true",
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.system_initialization_state SET first_admin_user_id = $1 WHERE singleton = true",
        [secondAdminId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.system_initialization_state SET owner_user_id = $1, owner_bootstrapped_at = now() WHERE singleton = true",
        [secondAdminId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        `INSERT INTO private_core.system_initialization_state (singleton, owner_bootstrapped_at, owner_user_id)
         VALUES (true, now(), $1)
         ON CONFLICT (singleton) DO UPDATE SET first_admin_provisioned_at = NULL, first_admin_user_id = NULL, owner_user_id = $2`,
        [owner.userId, secondAdminId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query("DELETE FROM private_core.system_initialization_state"),
    ).rejects.toMatchObject({ code: "42501" });

    // RA-F02: Sole Owner persistent-state protections via actual cms_runtime SQL queries
    await expect(
      cmsPool.query(
        "UPDATE private_core.users SET status = 'suspended' WHERE id = $1",
        [owner.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.users SET status = 'revoked' WHERE id = $1",
        [owner.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.users SET account_tier = 'admin', switch_eligible = false WHERE id = $1",
        [owner.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.users SET switch_eligible = false WHERE id = $1",
        [owner.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.users SET home_grant_id = NULL WHERE id = $1",
        [owner.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.users SET home_grant_id = $1 WHERE id = $2",
        [secondAdminGrantRes.rows[0]!.id, owner.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Give Owner an admin grant too, then prove Owner cannot switch home_grant_id to that non-owner grant
    const ownerAdminGrantRes = await cmsPool.query<{ id: string }>(
      `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key, granted_by_user_id)
       VALUES ($1, 'admin', 'org', 'org', $1)
       RETURNING id`,
      [owner.userId],
    );
    await expect(
      cmsPool.query(
        "UPDATE private_core.users SET home_grant_id = $1 WHERE id = $2",
        [ownerAdminGrantRes.rows[0]!.id, owner.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Sole Owner's active owner grant cannot be revoked, reassigned, or deleted
    await expect(
      cmsPool.query(
        "UPDATE private_core.role_grants SET revoked_at = now() WHERE id = $1",
        [owner.homeGrantId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.role_grants SET role = 'staff', scope_type = 'own', scope_key = $1 WHERE id = $2",
        [owner.userId, owner.homeGrantId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.role_grants SET user_id = $1 WHERE id = $2",
        [firstAdmin.userId, owner.homeGrantId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query("DELETE FROM private_core.users WHERE id = $1", [
        owner.userId,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      cmsPool.query("DELETE FROM private_core.role_grants WHERE id = $1", [
        owner.homeGrantId,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    // Fixed Admin cannot hold a staff grant; tier change cannot leave incompatible active grants
    await expect(
      cmsPool.query(
        `INSERT INTO private_core.role_grants (user_id, role, scope_type, scope_key)
         VALUES ($1, 'staff', 'own', $2)`,
        [firstAdmin.userId, firstAdmin.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      cmsPool.query(
        "UPDATE private_core.users SET account_tier = 'staff' WHERE id = $1",
        [firstAdmin.userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Concurrent attempt to create a second Owner or tamper initialization state is safely rejected
    const [raceA, raceB] = await Promise.allSettled([
      cmsPool.query(
        `INSERT INTO private_core.users (email, name, email_verified, two_factor_enabled, status, account_tier, switch_eligible)
         VALUES ('race-owner-a@infobanglibali.test', 'Race Owner A', true, true, 'active', 'owner', true)`,
      ),
      cmsConn2Pool.query(
        `INSERT INTO private_core.users (email, name, email_verified, two_factor_enabled, status, account_tier, switch_eligible)
         VALUES ('race-owner-b@infobanglibali.test', 'Race Owner B', true, true, 'active', 'owner', true)`,
      ),
    ]);
    expect(raceA.status).toBe("rejected");
    expect(raceB.status).toBe("rejected");

    // Legitimate Admin -> Staff reduction via service works cleanly with new home_grant_id
    const ownerAuth = await signInWithMfa(
      "raf-owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    await authService.verifyStepUpMfa(
      new Headers({ cookie: ownerAuth.cookie }),
      { code: generateTotpCode(ownerSecret) },
      "req-raf-stepup",
    );
    const freshCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: ownerAuth.cookie }),
      "req-raf-ctx",
    );
    const demotedAdmin = await authService.proposeOrApplyAccountPolicyChange(
      freshCtx,
      {
        targetUserId: secondAdminId,
        expectedVersion: 1,
        accountTier: "staff",
        switchEligible: false,
        grants: [{ role: "staff", scopeType: "own", scopeKey: secondAdminId }],
        reason:
          "Demote synthetic admin to staff verifying legitimate tier transition",
      },
    );
    expect(demotedAdmin.mode).toBe("pending_approval");
    if (demotedAdmin.mode !== "pending_approval") {
      throw new Error("Expected pending_approval for demotedAdmin.");
    }
    const adminAuth = await signInWithMfa(
      "raf-admin1@infobanglibali.test",
      "AdminStrongPassword!99",
      firstAdminSecret,
    );
    await authService.verifyStepUpMfa(
      new Headers({ cookie: adminAuth.cookie }),
      { code: generateTotpCode(firstAdminSecret) },
      "req-raf-admin-stepup",
    );
    const adminCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: adminAuth.cookie }),
      "req-raf-admin-ctx",
    );
    const approvedDemote = await authService.approveAuthorizationChange(
      adminCtx,
      {
        targetUserId: secondAdminId,
        changeId: demotedAdmin.changeId,
        proposalHash: demotedAdmin.proposalHash,
        decision: "approved",
        reason: "Confirm demotion with new staff grant under DB triggers",
      },
    );
    expect(approvedDemote.decision).toBe("approved");

    // Suspend the remaining firstAdmin too and prove initial provisioning remains permanently locked
    const suspendedAdmin = await authService.proposeOrApplyAccountPolicyChange(
      freshCtx,
      {
        targetUserId: firstAdmin.userId,
        expectedVersion: 1,
        accountTier: "admin",
        switchEligible: false,
        homeGrantId: firstAdmin.homeGrantId,
        status: "suspended",
        reason: "Suspend last active Admin to test initialization durability",
      },
    );
    expect(suspendedAdmin.mode).toBe("applied_immediately");

    await expect(
      authService.provisionFirstAdmin({
        ownerUserId: owner.userId,
        email: "raf-reopen@infobanglibali.test",
        name: "Reopen Attempt",
        password: "AdminStrongPassword!99",
        totpSecret: generateBase32Secret(),
        backupCodes: ["RAF-9999"],
        grant: { role: "admin", scopeType: "org", scopeKey: "org" },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "FIRST_ADMIN_ALREADY_INITIALIZED",
    });

    // RA-F03: PostgreSQL catalog verification of function security mode, triggers, and constraints
    const procMeta = await migratorPool.query<{
      nspname: string;
      proname: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      owner: string;
    }>(`
      SELECT n.nspname, p.proname, p.prosecdef, p.proconfig, r.rolname AS owner
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE (n.nspname = 'private_core' AND p.proname IN ('enforce_grant_tier_invariants', 'enforce_system_initialization_invariants'))
         OR (n.nspname = 'audit' AND p.proname = 'record_auth_event')
      ORDER BY 1, 2
    `);
    expect(procMeta.rows).toEqual([
      {
        nspname: "audit",
        proname: "record_auth_event",
        prosecdef: true,
        proconfig: ["search_path=pg_catalog, audit"],
        owner: "audit_owner",
      },
      {
        nspname: "private_core",
        proname: "enforce_grant_tier_invariants",
        prosecdef: false,
        proconfig: ["search_path=pg_catalog, private_core"],
        owner: "core_owner",
      },
      {
        nspname: "private_core",
        proname: "enforce_system_initialization_invariants",
        prosecdef: false,
        proconfig: ["search_path=pg_catalog, private_core"],
        owner: "core_owner",
      },
    ]);

    const triggerMeta = await migratorPool.query<{
      table_name: string;
      tgname: string;
    }>(`
      SELECT c.relname AS table_name, t.tgname
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'private_core' AND NOT t.tgisinternal
      ORDER BY 1, 2
    `);
    expect(triggerMeta.rows).toEqual([
      {
        table_name: "article_revisions",
        tgname: "article_revisions_immutable_trg",
      },
      {
        table_name: "articles",
        tgname: "articles_revision_scope_trg",
      },
      {
        table_name: "revision_authors",
        tgname: "revision_authors_immutable_trg",
      },
      {
        table_name: "revision_contributors",
        tgname: "revision_contributors_immutable_trg",
      },
      {
        table_name: "role_grants",
        tgname: "role_grants_enforce_tier_invariants_trg",
      },
      {
        table_name: "system_initialization_state",
        tgname: "system_initialization_state_invariants_trg",
      },
      { table_name: "users", tgname: "users_enforce_tier_invariants_trg" },
    ]);
  });
});
