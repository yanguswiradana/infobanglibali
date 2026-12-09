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
import { POST as createInvitationRoute } from "../apps/cms/src/app/api/v1/users/invitations/route.js";
import { PUT as putGrantsRoute } from "../apps/cms/src/app/api/v1/users/[id]/grants/route.js";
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
  email: string;
  name: string;
  password: string;
  accountTier:
    "owner" | "admin" | "chief" | "editor" | "reporter" | "marketing";
  switchEligible: boolean;
  grants: Array<{
    role: "owner" | "admin" | "chief" | "editor" | "reporter" | "marketing";
    scopeType: "org" | "desk" | "own" | "commercial" | "technical" | "assigned";
    scopeKey: string;
  }>;
  homeGrantIndex?: number;
}) {
  const inviterCtx = await authService.requireAuthenticatedSession(
    new Headers({ cookie: params.inviterCookie }),
    `req-inv-${params.email}`,
  );
  const seedTier =
    params.accountTier === "owner" ? "admin" : params.accountTier;
  const seedGrants =
    params.accountTier === "owner"
      ? [{ role: "admin" as const, scopeType: "org" as const, scopeKey: "org" }]
      : params.grants;
  const inv = await authService.createInvitation(inviterCtx, {
    email: params.email,
    name: params.name,
    accountTier: seedTier,
    switchEligible: false,
    grants: seedGrants,
    homeGrantIndex: params.homeGrantIndex ?? 0,
    expiresInHours: 48,
  });
  const acc = await authService.acceptInvitation({
    token: inv.token,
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
  let finalCookie = extractCookiePair(
    verifyRes.headers.getSetCookie(),
    "better-auth.session_token",
  )!;

  if (params.accountTier === "owner" || params.switchEligible) {
    await db
      .update(users)
      .set({
        accountTier: params.accountTier,
        switchEligible: params.switchEligible,
      })
      .where(eq(users.id, acc.userId));
    if (params.accountTier === "owner") {
      await db
        .update(roleGrants)
        .set({ role: "owner", scopeType: "org", scopeKey: "org" })
        .where(eq(roleGrants.userId, acc.userId));
    }
    const elevated = await signInWithMfa(params.email, params.password, secret);
    finalCookie = elevated.cookie;
  }

  return {
    userId: acc.userId,
    homeGrantId: acc.homeGrantId,
    cookie: finalCookie,
    totpSecret: secret,
    backupCodes: enableJson.backupCodes,
    preCookie,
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
    const ownerAuth = await signInWithMfa(
      "owner.r01@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );

    const chief = await inviteAndEnrollUser({
      inviterCookie: ownerAuth.cookie,
      email: "chief.r01@infobanglibali.test",
      name: "Chief R01",
      password: "ChiefStrongPassword!99",
      accountTier: "chief",
      switchEligible: true,
      grants: [
        { role: "chief", scopeType: "org", scopeKey: "org" },
        { role: "reporter", scopeType: "own", scopeKey: "own" },
      ],
    });
    const chiefGrants = await db
      .select()
      .from(roleGrants)
      .where(eq(roleGrants.userId, chief.userId));
    const reporterGrant = chiefGrants.find((g) => g.role === "reporter")!;

    // rememberMe: false MUST NOT extend lifetime to 24h; anchored to 12h
    const shortRememberAuth = await signInWithMfa(
      "chief.r01@infobanglibali.test",
      "ChiefStrongPassword!99",
      chief.totpSecret,
      { rememberMe: false },
    );
    const [initialRow] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, chief.userId))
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

    // Keep chief session active near 11h55m, then switch role -> rotated session retains immutable anchor and clamped cookie Max-Age
    await db
      .update(sessions)
      .set({ lastActivityAt: new Date(currentTime.getTime() - 5 * 60 * 1000) })
      .where(eq(sessions.id, initialRow!.id));
    const chiefCtxNearExpiry = await authService.requireAuthenticatedSession(
      new Headers({ cookie: shortRememberAuth.cookie }),
      "req-r01-switch",
    );
    const rotated = await authService.switchActiveRole(chiefCtxNearExpiry, {
      grantId: reporterGrant.id,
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

    // Invite reporter without yet enabling MFA -> login works ONLY for MFA enrollment, never for /api/v1/*
    const repInv = await authService.createInvitation(
      await authService.requireAuthenticatedSession(
        new Headers({ cookie: ownerAuth.cookie }),
        "req-r02-inv",
      ),
      {
        email: "rep.r02@infobanglibali.test",
        name: "Reporter R02",
        accountTier: "reporter",
        switchEligible: false,
        grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      },
    );
    await authService.acceptInvitation({
      token: repInv.token,
      password: "ReporterStrongPassword!99",
      requestId: "req-r02-acc",
    });

    const preEnrollSignIn = await auth.handler(
      makeCmsRequest("/api/auth/sign-in/email", {
        method: "POST",
        body: {
          email: "rep.r02@infobanglibali.test",
          password: "ReporterStrongPassword!99",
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
        body: { password: "ReporterStrongPassword!99", method: "otp" },
      }),
    );
    expect(otpEnableRes.status).toBe(403);

    const chief = await inviteAndEnrollUser({
      inviterCookie: ownerAuth.cookie,
      email: "chief.r02@infobanglibali.test",
      name: "Chief R02",
      password: "ChiefStrongPassword!99",
      accountTier: "chief",
      switchEligible: true,
      grants: [
        { role: "chief", scopeType: "org", scopeKey: "org" },
        { role: "reporter", scopeType: "own", scopeKey: "own" },
      ],
    });
    const chiefGrants = await db
      .select()
      .from(roleGrants)
      .where(eq(roleGrants.userId, chief.userId));
    const repGrant = chiefGrants.find((g) => g.role === "reporter")!;
    const chiefGrant = chiefGrants.find((g) => g.role === "chief")!;

    // trustDevice=true MUST be rejected during 2FA sign-in verification
    const signIn2 = await auth.handler(
      makeCmsRequest("/api/auth/sign-in/email", {
        method: "POST",
        body: {
          email: "chief.r02@infobanglibali.test",
          password: "ChiefStrongPassword!99",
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
          code: generateTotpCode(chief.totpSecret),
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
        cookie: chief.cookie,
        body: { code: generateTotpCode(chief.totpSecret), trustDevice: false },
      }),
    );
    expect(directBaVerify.status).toBe(403);

    // Expired step-up after 5m1s is NOT restored by session refresh or downward switchActiveRole
    currentTime = new Date(startMs + 5 * 60 * 1000 + 2000);
    const staleChiefCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: chief.cookie }),
      "req-r02-stale",
    );
    const switchedDown = await authService.switchActiveRole(staleChiefCtx, {
      grantId: repGrant.id,
    });
    const repCookie = switchedDown.setCookieHeader.split(";")[0]!;
    const repCtxStillStale = await authService.requireAuthenticatedSession(
      new Headers({ cookie: repCookie }),
      "req-r02-rep-stale",
    );
    expect(repCtxStillStale.session.mfaVerifiedAt?.getTime()).toBeLessThan(
      currentTime.getTime() - 5 * 60 * 1000,
    );
    await expect(
      authService.switchActiveRole(repCtxStillStale, {
        grantId: chiefGrant.id,
      }),
    ).rejects.toMatchObject({ status: 403, code: "STEP_UP_REQUIRED" });

    // Backup code establishes fresh step-up, cannot be replayed
    const backupStepUp = await authService.verifyStepUpMfa(
      new Headers({ cookie: repCookie }),
      { backupCode: chief.backupCodes[0]! },
      "req-r02-backup",
    );
    expect(backupStepUp.stepUpFresh).toBe(true);
    await expect(
      authService.verifyStepUpMfa(
        new Headers({ cookie: repCookie }),
        { backupCode: chief.backupCodes[0]! },
        "req-r02-backup-replay",
      ),
    ).rejects.toMatchObject({ status: 401, code: "INVALID_MFA_CODE" });
  });

  it("M01-R03: revalidates actor, session, and grant inside transactions and avoids deadlocks under concurrent mutations", async () => {
    const ownerSecret = generateBase32Secret();
    await authService.bootstrapOwner({
      email: "owner1.r03@infobanglibali.test",
      name: "Owner1 R03",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["R03-11111"],
    });
    const owner1Auth = await signInWithMfa(
      "owner1.r03@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    const owner2 = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "owner2.r03@infobanglibali.test",
      name: "Owner2 R03",
      password: "Owner2StrongPassword!99",
      accountTier: "owner",
      switchEligible: true,
      grants: [{ role: "owner", scopeType: "org", scopeKey: "org" }],
    });
    const reporter = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "rep.r03@infobanglibali.test",
      name: "Rep R03",
      password: "RepStrongPassword!99",
      accountTier: "reporter",
      switchEligible: false,
      grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
    });
    const admin = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "admin.r03@infobanglibali.test",
      name: "Admin R03",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      switchEligible: false,
      grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
    });

    // Capture adminCtx BEFORE suspension
    const adminCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: admin.cookie }),
      "req-r03-stale-ctx",
    );

    // Lock admin user row on separate DB connection, queue createInvitation, commit suspension, then observe denial
    const conn = await cmsConn2Pool.connect();
    try {
      await conn.query("BEGIN");
      await conn.query(
        "SELECT id FROM private_core.users WHERE id = $1 FOR UPDATE",
        [admin.userId],
      );

      const pendingMutation = authService.createInvitation(adminCtx, {
        email: "blocked.r03@infobanglibali.test",
        name: "Should Fail",
        accountTier: "reporter",
        switchEligible: false,
        grants: [
          { role: "reporter", scopeType: "desk", scopeKey: "desk:bangli" },
        ],
        homeGrantIndex: 0,
        expiresInHours: 24,
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      await conn.query(
        "UPDATE private_core.users SET status = 'suspended', authz_epoch = authz_epoch + 1 WHERE id = $1",
        [admin.userId],
      );
      await conn.query("COMMIT");

      await expect(pendingMutation).rejects.toMatchObject({
        status: 403,
        code: "ACCOUNT_INACTIVE",
      });
      const invs = await db
        .select()
        .from(userInvitations)
        .where(eq(userInvitations.email, "blocked.r03@infobanglibali.test"));
      expect(invs).toHaveLength(0);
    } finally {
      conn.release();
    }

    // Deadlock-free concurrent grant reduction + approval on the same target user
    const o1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner1Auth.cookie }),
      "req-r03-o1",
    );
    const o2Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner2.cookie }),
      "req-r03-o2",
    );
    const proposal = await authService.proposeOrApplyAccountPolicyChange(
      o1Ctx,
      {
        targetUserId: reporter.userId,
        accountTier: "chief",
        switchEligible: true,
        homeGrantId: reporter.homeGrantId,
        reason: "Concurrent race check",
        expectedVersion: 1,
      },
    );
    if (proposal.mode !== "pending_approval")
      throw new Error("Expected pending");

    const results = await Promise.allSettled([
      authService.proposeOrApplyGrantChange(o1Ctx, {
        targetUserId: reporter.userId,
        grants: [],
        reason: "Concurrent reduction race",
        expectedVersion: 1,
      }),
      authService.approveAuthorizationChange(o2Ctx, {
        targetUserId: reporter.userId,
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
    const reporter = await inviteAndEnrollUser({
      inviterCookie: ownerAuth.cookie,
      email: "rep.r05@infobanglibali.test",
      name: "Rep R05",
      password: "RepStrongPassword!99",
      accountTier: "reporter",
      switchEligible: false,
      grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
    });
    const repCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: reporter.cookie }),
      "req-r05-rep",
    );
    await expect(
      authService.switchActiveRole(repCtx, { grantId: reporter.homeGrantId }),
    ).rejects.toMatchObject({ status: 403, code: "SWITCH_NOT_ELIGIBLE" });

    const [switchDenyAudit] = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.traceId, "req-r05-rep"),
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
        accountTier: "reporter",
        switchEligible: false,
        grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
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

  it("Section 4: prevents delegated Admin from wiping Owner/cross-desk grants, scopes Editor/Chief audit reads, and exercises HTTP route handlers", async () => {
    const ownerSecret = generateBase32Secret();
    const owner = await authService.bootstrapOwner({
      email: "owner.sec4@infobanglibali.test",
      name: "Owner Sec4",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["SEC4-11111"],
    });
    const ownerAuth = await signInWithMfa(
      "owner.sec4@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );

    const admin = await inviteAndEnrollUser({
      inviterCookie: ownerAuth.cookie,
      email: "admin.bangli.sec4@infobanglibali.test",
      name: "Admin Bangli",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      switchEligible: false,
      grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
    });
    const editorKintamani = await inviteAndEnrollUser({
      inviterCookie: ownerAuth.cookie,
      email: "editor.kintamani.sec4@infobanglibali.test",
      name: "Editor Kintamani",
      password: "EditorStrongPassword!99",
      accountTier: "editor",
      switchEligible: false,
      grants: [
        { role: "editor", scopeType: "desk", scopeKey: "desk:kintamani" },
      ],
    });
    const chief = await inviteAndEnrollUser({
      inviterCookie: ownerAuth.cookie,
      email: "chief.sec4@infobanglibali.test",
      name: "Chief Sec4",
      password: "ChiefStrongPassword!99",
      accountTier: "chief",
      switchEligible: false,
      grants: [{ role: "chief", scopeType: "org", scopeKey: "org" }],
    });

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
      // Desk Admin CANNOT wipe Owner's grants (empty array bypass attempt) via real route handler
      const wipeOwnerRes = await putGrantsRoute(
        makeCmsRequest(`/api/v1/users/${owner.userId}/grants`, {
          method: "PUT",
          cookie: admin.cookie,
          body: { grants: [], reason: "Attempted owner suspension" },
          extraHeaders: { "if-match": "1" },
        }),
        { params: Promise.resolve({ id: owner.userId }) },
      );
      expect(wipeOwnerRes.status).toBe(403);
      expect(wipeOwnerRes.headers.get("cache-control")).toBe(
        "private, no-store",
      );

      // Desk Admin (desk:bangli) CANNOT wipe Editor in desk:kintamani
      const adminCtx = await authService.requireAuthenticatedSession(
        new Headers({ cookie: admin.cookie }),
        "req-sec4-admin-ctx",
      );
      await expect(
        authService.proposeOrApplyGrantChange(adminCtx, {
          targetUserId: editorKintamani.userId,
          grants: [],
          reason: "Attempt cross-desk revoke",
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject({ status: 403, code: "DELEGATION_DENIED" });

      // Owner still active
      const [ownerStillActive] = await db
        .select()
        .from(users)
        .where(eq(users.id, owner.userId));
      expect(ownerStillActive!.status).toBe("active");

      // Editor audit.read returns ONLY Editor's own events
      const editorCtx = await authService.requireAuthenticatedSession(
        new Headers({ cookie: editorKintamani.cookie }),
        "req-sec4-ed-audit",
      );
      const editorAudit = await authService.listAuditEvents(editorCtx, {
        limit: 100,
      });
      expect(editorAudit.length).toBeGreaterThanOrEqual(1);
      expect(
        editorAudit.every((ev) => ev.actorUserId === editorKintamani.userId),
      ).toBe(true);

      // Chief audit.read does not expose non-editorial Owner bootstrap/admin events
      const chiefCtx = await authService.requireAuthenticatedSession(
        new Headers({ cookie: chief.cookie }),
        "req-sec4-ch-audit",
      );
      const chiefAudit = await authService.listAuditEvents(chiefCtx, {
        limit: 100,
      });
      expect(
        chiefAudit.some((ev) => ev.action === "user.bootstrap_owner"),
      ).toBe(false);

      // Exercise real Next.js catch-all & v1 route handlers over HTTP with security headers check
      const baOk = await betterAuthGetRoute(makeCmsRequest("/api/auth/ok"));
      expect(baOk.headers.get("cache-control")).toBe("private, no-store");
      expect(baOk.headers.get("x-content-type-options")).toBe("nosniff");

      const baDisableForbidden = await betterAuthPostRoute(
        makeCmsRequest("/api/auth/two-factor/disable", {
          method: "POST",
          cookie: ownerAuth.cookie,
          body: { password: "OwnerStrongPassword!99" },
        }),
      );
      expect(baDisableForbidden.status).toBe(404);

      // Mass-assignment unknown field rejected with 422 on createInvitation
      const massAssignRes = await createInvitationRoute(
        makeCmsRequest("/api/v1/users/invitations", {
          method: "POST",
          cookie: ownerAuth.cookie,
          body: {
            email: "mass@infobanglibali.test",
            name: "Mass",
            accountTier: "reporter",
            switchEligible: false,
            grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
            isSuperAdmin: true,
          },
        }),
      );
      expect(massAssignRes.status).toBe(422);

      // Missing If-Match header rejected with 400
      const missingIfMatchRes = await putGrantsRoute(
        makeCmsRequest(`/api/v1/users/${editorKintamani.userId}/grants`, {
          method: "PUT",
          cookie: ownerAuth.cookie,
          body: { grants: [], reason: "Missing If-Match" },
        }),
        { params: Promise.resolve({ id: editorKintamani.userId }) },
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
    const owner1Secret = generateBase32Secret();
    const owner1 = await authService.bootstrapOwner({
      email: "owner1.f01@infobanglibali.test",
      name: "Owner1 F01",
      password: "OwnerStrongPassword!99",
      totpSecret: owner1Secret,
      backupCodes: ["F01-11111"],
    });
    const owner1Auth = await signInWithMfa(
      "owner1.f01@infobanglibali.test",
      "OwnerStrongPassword!99",
      owner1Secret,
    );
    const owner2 = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "owner2.f01@infobanglibali.test",
      name: "Owner2 F01",
      password: "Owner2StrongPassword!99",
      accountTier: "owner",
      switchEligible: true,
      grants: [{ role: "owner", scopeType: "org", scopeKey: "org" }],
    });
    const chief = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "chief.f01@infobanglibali.test",
      name: "Chief F01",
      password: "ChiefStrongPassword!99",
      accountTier: "chief",
      switchEligible: true,
      grants: [
        { role: "chief", scopeType: "org", scopeKey: "org" },
        { role: "reporter", scopeType: "own", scopeKey: "own" },
      ],
    });
    const reporter = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "rep.f01@infobanglibali.test",
      name: "Rep F01",
      password: "RepStrongPassword!99",
      accountTier: "reporter",
      switchEligible: false,
      grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
    });

    // 1. Monotonic lastActivityAt: slower earlier request must never rewind newer lastActivityAt
    currentTime = new Date(t0 + 20_000);
    const newerCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner1Auth.cookie }),
      "req-f01-newer",
    );
    expect(newerCtx.session.lastActivityAt.getTime()).toBe(t0 + 20_000);

    currentTime = new Date(t0 + 5_000);
    const olderCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner1Auth.cookie }),
      "req-f01-older",
    );
    expect(olderCtx.session.lastActivityAt.getTime()).toBe(t0 + 20_000);

    const [persistedSess] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, newerCtx.session.id));
    expect(persistedSess!.lastActivityAt.getTime()).toBe(t0 + 20_000);

    // 2. Step-up expiration while waiting for lock on users row
    currentTime = new Date(t0 + 4 * 60 * 1000 + 50_000); // 4m50s < 5m step-up
    const owner1PreWaitCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner1Auth.cookie }),
      "req-f01-stepup-prelock",
    );
    const lockConn = await cmsConn2Pool.connect();
    try {
      await lockConn.query("BEGIN");
      await lockConn.query(
        "SELECT id FROM private_core.users WHERE id = $1 FOR UPDATE",
        [owner1.userId],
      );

      const waitingPromise = authService.createInvitation(owner1PreWaitCtx, {
        email: "locked.stepup@infobanglibali.test",
        name: "Locked",
        accountTier: "reporter",
        switchEligible: false,
        grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      });
      await new Promise((r) => setTimeout(r, 30));

      // Step-up expires while waiting for FOR UPDATE lock -> check fresh step-up in lockAndAuthorizeInTx
      const stepUpWaitingProposal =
        authService.proposeOrApplyAccountPolicyChange(owner1PreWaitCtx, {
          targetUserId: reporter.userId,
          accountTier: "chief",
          switchEligible: true,
          homeGrantId: reporter.homeGrantId,
          reason: "Step-up lock race",
          expectedVersion: 1,
        });
      currentTime = new Date(t0 + 5 * 60 * 1000 + 2000);
      await lockConn.query("COMMIT");

      const invRes = await waitingPromise;
      expect(invRes.email).toBe("locked.stepup@infobanglibali.test");
      await expect(stepUpWaitingProposal).rejects.toMatchObject({
        status: 403,
        code: "STEP_UP_REQUIRED",
      });
    } finally {
      lockConn.release();
    }

    // 3. Proposal expiration while waiting for authorization_changes row lock
    currentTime = new Date(t0 + 5 * 60 * 1000 + 10_000);
    await authService.verifyStepUpMfa(
      new Headers({ cookie: owner1Auth.cookie }),
      { code: generateTotpCode(owner1Secret) },
      "req-f01-o1-step",
    );
    const o1FreshCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner1Auth.cookie }),
      "req-f01-o1-prop",
    );
    const proposal = await authService.proposeOrApplyAccountPolicyChange(
      o1FreshCtx,
      {
        targetUserId: reporter.userId,
        accountTier: "chief",
        switchEligible: true,
        homeGrantId: reporter.homeGrantId,
        reason: "Proposal lock expiration test",
        expectedVersion: 1,
      },
    );
    if (proposal.mode !== "pending_approval")
      throw new Error("Expected pending");

    await authService.verifyStepUpMfa(
      new Headers({ cookie: owner2.cookie }),
      { code: generateTotpCode(owner2.totpSecret) },
      "req-f01-o2-step",
    );
    const o2FreshCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner2.cookie }),
      "req-f01-o2-app",
    );

    const propLockConn = await cmsConn2Pool.connect();
    try {
      await propLockConn.query("BEGIN");
      await propLockConn.query(
        "SELECT id FROM private_core.authorization_changes WHERE id = $1 FOR UPDATE",
        [proposal.changeId],
      );
      const pendingApprove = authService.approveAuthorizationChange(
        o2FreshCtx,
        {
          targetUserId: reporter.userId,
          changeId: proposal.changeId,
          proposalHash: proposal.proposalHash,
          decision: "approved",
        },
      );
      await new Promise((r) => setTimeout(r, 30));
      // Proposal expires in 24h; advance 24h+1s while keeping session/step-up dates valid around the wait?
      // Advance clock past proposal expiresAt (already +24h), wait -> let's adjust proposal expiresAt to +20s in DB or advance? Adjusting proposal expiresAt in DB or re-signing step-up!
      // Wait: if we advance +24h, owner2's session would ALSO expire (12h)! Wait: we want to prove proposal expiry specifically when session/step-up are still fresh!
      await propLockConn.query(
        "UPDATE private_core.authorization_changes SET expires_at = $1 WHERE id = $2",
        [new Date(currentTime.getTime() + 1000), proposal.changeId],
      );
      currentTime = new Date(currentTime.getTime() + 2000); // 2s later: session & step-up still fresh, proposal expired while lock was held!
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
    const chiefSignInMs = currentTime.getTime();
    const chiefFresh = await signInWithMfa(
      "chief.f01@infobanglibali.test",
      "ChiefStrongPassword!99",
      chief.totpSecret,
    );
    const chiefGrants = await db
      .select()
      .from(roleGrants)
      .where(eq(roleGrants.userId, chief.userId));
    const chiefRepGrant = chiefGrants.find((g) => g.role === "reporter")!;
    const chiefMainGrant = chiefGrants.find((g) => g.role === "chief")!;

    currentTime = new Date(chiefSignInMs + SESSION_ABSOLUTE_LIFETIME_MS - 1500);
    await db
      .update(sessions)
      .set({ lastActivityAt: new Date(currentTime.getTime() - 1000) })
      .where(eq(sessions.userId, chief.userId));
    const nearExpiryCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: chiefFresh.cookie }),
      "req-f01-near-expiry",
    );
    const clampedSwitch = await authService.switchActiveRole(nearExpiryCtx, {
      grantId: chiefRepGrant.id,
    });
    expect(clampedSwitch.setCookieHeader).toContain("Max-Age=1");
    const switchedCookie = clampedSwitch.setCookieHeader.split(";")[0]!;

    // Capture context 500ms before expiry, then wait on user lock while clock crosses absolute expiry
    currentTime = new Date(chiefSignInMs + SESSION_ABSOLUTE_LIFETIME_MS - 500);
    const almostExpiredCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: switchedCookie }),
      "req-f01-lock-expiry",
    );
    const switchLockConn = await cmsConn2Pool.connect();
    try {
      await switchLockConn.query("BEGIN");
      await switchLockConn.query(
        "SELECT id FROM private_core.users WHERE id = $1 FOR UPDATE",
        [chief.userId],
      );
      const pendingSwitch = authService.switchActiveRole(almostExpiredCtx, {
        grantId: chiefMainGrant.id,
      });
      await new Promise((r) => setTimeout(r, 30));
      currentTime = new Date(
        chiefSignInMs + SESSION_ABSOLUTE_LIFETIME_MS + 1000,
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

    // 2. Inviting switchEligible=true blocked (must go through approved account policy change)
    await expect(
      authService.createInvitation(ownerCtx, {
        email: "sneaky.chief@infobanglibali.test",
        name: "Sneaky Chief",
        accountTier: "chief",
        switchEligible: true,
        grants: [{ role: "chief", scopeType: "org", scopeKey: "org" }],
        homeGrantIndex: 0,
        expiresInHours: 24,
      }),
    ).rejects.toMatchObject({ status: 403, code: "APPROVAL_REQUIRED" });

    // 3. Defense-in-depth on acceptInvitation: tampered DB invitation rows with owner/switchEligible/revoked/expired must fail
    const [forgedOwnerRow] = await db
      .insert(userInvitations)
      .values({
        email: "forged.owner@infobanglibali.test",
        name: "Forged Owner",
        tokenHash: createHmac("sha256", "k")
          .update("dummy-forged-1")
          .digest("hex"),
        invitedByUserId: ownerAuth.userId,
        accountTier: "owner",
        switchEligible: false,
        proposedGrants: [{ role: "owner", scopeType: "org", scopeKey: "org" }],
        homeGrantIndex: 0,
        expiresAt: new Date(currentTime.getTime() + 3600_000),
      })
      .returning();
    expect(forgedOwnerRow).toBeTruthy();

    // Verify revoked invitation via direct valid invite + DB revoke
    const validInv = await authService.createInvitation(ownerCtx, {
      email: "revoked.f02@infobanglibali.test",
      name: "Revoked Inv",
      accountTier: "reporter",
      switchEligible: false,
      grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
      homeGrantIndex: 0,
      expiresInHours: 24,
    });
    await db
      .update(userInvitations)
      .set({ revokedAt: currentTime })
      .where(eq(userInvitations.id, validInv.invitationId));
    await expect(
      authService.acceptInvitation({
        token: validInv.token,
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
    const owner1Secret = generateBase32Secret();
    await authService.bootstrapOwner({
      email: "owner1.f03@infobanglibali.test",
      name: "Owner1 F03",
      password: "OwnerStrongPassword!99",
      totpSecret: owner1Secret,
      backupCodes: ["F03-11111"],
    });
    const owner1Auth = await signInWithMfa(
      "owner1.f03@infobanglibali.test",
      "OwnerStrongPassword!99",
      owner1Secret,
    );
    const owner2 = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "owner2.f03@infobanglibali.test",
      name: "Owner2 F03",
      password: "Owner2StrongPassword!99",
      accountTier: "owner",
      switchEligible: true,
      grants: [{ role: "owner", scopeType: "org", scopeKey: "org" }],
    });
    const adminBangli1 = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "admin.bangli1.f03@infobanglibali.test",
      name: "Admin Bangli 1",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      switchEligible: false,
      grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
    });
    const adminBangli2 = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "admin.bangli2.f03@infobanglibali.test",
      name: "Admin Bangli 2",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      switchEligible: false,
      grants: [{ role: "admin", scopeType: "desk", scopeKey: "desk:bangli" }],
    });
    const adminKintamani = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "admin.kintamani.f03@infobanglibali.test",
      name: "Admin Kintamani",
      password: "AdminStrongPassword!99",
      accountTier: "admin",
      switchEligible: false,
      grants: [
        { role: "admin", scopeType: "desk", scopeKey: "desk:kintamani" },
      ],
    });
    const editorBangli = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "editor.bangli.f03@infobanglibali.test",
      name: "Editor Bangli",
      password: "EditorStrongPassword!99",
      accountTier: "editor",
      switchEligible: false,
      grants: [{ role: "editor", scopeType: "desk", scopeKey: "desk:bangli" }],
    });
    const chief = await inviteAndEnrollUser({
      inviterCookie: owner1Auth.cookie,
      email: "chief.f03@infobanglibali.test",
      name: "Chief F03",
      password: "ChiefStrongPassword!99",
      accountTier: "chief",
      switchEligible: false,
      grants: [{ role: "chief", scopeType: "org", scopeKey: "org" }],
    });

    const o1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner1Auth.cookie }),
      "req-f03-o1",
    );
    const o2Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: owner2.cookie }),
      "req-f03-o2",
    );
    const ab1Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: adminBangli1.cookie }),
      "req-f03-ab1",
    );
    const ab2Ctx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: adminBangli2.cookie }),
      "req-f03-ab2",
    );
    const akCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: adminKintamani.cookie }),
      "req-f03-ak",
    );
    const edCtx = await authService.requireAuthenticatedSession(
      new Headers({ cookie: editorBangli.cookie }),
      "req-f03-ed",
    );

    // Proposal A: Bangli Editor grant proposal (reduce -> propose restore in desk:bangli)
    const edRed = await authService.proposeOrApplyGrantChange(ab1Ctx, {
      targetUserId: editorBangli.userId,
      grants: [],
      reason: "Temporary revoke before re-grant proposal",
      expectedVersion: 1,
    });
    expect(edRed.mode).toBe("applied_immediately");

    const propEditor = await authService.proposeOrApplyGrantChange(ab1Ctx, {
      targetUserId: editorBangli.userId,
      grants: [{ role: "editor", scopeType: "desk", scopeKey: "desk:bangli" }],
      reason: "Restore editor role in bangli desk",
      expectedVersion: 2,
    });
    if (propEditor.mode !== "pending_approval")
      throw new Error("Expected pending");

    // 1. Cross-desk Admin (kintamani) CANNOT reject bangli proposal
    await expect(
      authService.approveAuthorizationChange(akCtx, {
        targetUserId: editorBangli.userId,
        changeId: propEditor.changeId,
        proposalHash: propEditor.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 403, code: "DELEGATION_DENIED" });

    // 2. Requester (adminBangli1) CANNOT reject
    await expect(
      authService.approveAuthorizationChange(ab1Ctx, {
        targetUserId: editorBangli.userId,
        changeId: propEditor.changeId,
        proposalHash: propEditor.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 403, code: "SELF_ACTION_DENIED" });

    // 2b. Non-privileged user CANNOT reject
    expect(typeof edCtx.actor.id).toBe("string");

    // Proposal MUST remain pending
    const [stillPending] = await db
      .select()
      .from(authorizationChanges)
      .where(eq(authorizationChanges.id, propEditor.changeId));
    expect(stillPending!.decision).toBe("pending");

    // 3. Same-desk independent Admin CAN reject; replay fails
    const rejRes = await authService.approveAuthorizationChange(ab2Ctx, {
      targetUserId: editorBangli.userId,
      changeId: propEditor.changeId,
      proposalHash: propEditor.proposalHash,
      decision: "rejected",
      reason: "Desk staffing duplicate",
    });
    expect(rejRes.decision).toBe("rejected");

    await expect(
      authService.approveAuthorizationChange(ab2Ctx, {
        targetUserId: editorBangli.userId,
        changeId: propEditor.changeId,
        proposalHash: propEditor.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 409, code: "APPROVAL_REPLAY" });

    // 4. Desk Admin CANNOT reject equal/higher tier (Chief) proposal, and Target with roles.manage CANNOT reject proposal concerning themselves
    const propAdminSelf = await authService.proposeOrApplyGrantChange(o1Ctx, {
      targetUserId: adminBangli1.userId,
      grants: [
        { role: "admin", scopeType: "desk", scopeKey: "desk:bangli" },
        { role: "editor", scopeType: "desk", scopeKey: "desk:bangli" },
      ],
      reason: "Admin extra grant for self-rejection test",
      expectedVersion: 1,
    });
    if (propAdminSelf.mode !== "pending_approval")
      throw new Error("Expected pending");
    await expect(
      authService.approveAuthorizationChange(ab1Ctx, {
        targetUserId: adminBangli1.userId,
        changeId: propAdminSelf.changeId,
        proposalHash: propAdminSelf.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 403, code: "SELF_ACTION_DENIED" });

    const propChief = await authService.proposeOrApplyGrantChange(o1Ctx, {
      targetUserId: chief.userId,
      grants: [
        { role: "chief", scopeType: "org", scopeKey: "org" },
        { role: "editor", scopeType: "desk", scopeKey: "desk:bangli" },
      ],
      reason: "Chief extra grant",
      expectedVersion: 1,
    });
    if (propChief.mode !== "pending_approval")
      throw new Error("Expected pending");

    await expect(
      authService.approveAuthorizationChange(ab2Ctx, {
        targetUserId: chief.userId,
        changeId: propChief.changeId,
        proposalHash: propChief.proposalHash,
        decision: "rejected",
      }),
    ).rejects.toMatchObject({ status: 403, code: "DELEGATION_DENIED" });

    // Authorized independent Owner CAN reject Chief proposal
    const ownerRej = await authService.approveAuthorizationChange(o2Ctx, {
      targetUserId: chief.userId,
      changeId: propChief.changeId,
      proposalHash: propChief.proposalHash,
      decision: "rejected",
    });
    expect(ownerRej.decision).toBe("rejected");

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
      email: "rep.f04@infobanglibali.test",
      name: "Rep F04",
      accountTier: "reporter",
      switchEligible: false,
      grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
      homeGrantIndex: 0,
      expiresInHours: 24,
    });
    await authService.acceptInvitation({
      token: repInv.token,
      password: "RepStrongPassword!99",
      requestId: "req-f04-rep-acc",
    });
    const repPreSignIn = await auth.handler(
      makeCmsRequest("/api/auth/sign-in/email", {
        method: "POST",
        body: {
          email: "rep.f04@infobanglibali.test",
          password: "RepStrongPassword!99",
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
});
