import "server-only";

import { eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { nextCookies, toNextJsHandler } from "better-auth/next-js";
import { twoFactor } from "better-auth/plugins";

export { toNextJsHandler };
import {
  authAccounts,
  authRateLimits,
  authTwoFactors,
  authVerifications,
  sessions,
  userInvitations,
  users,
  roleGrants,
  authorizationChanges,
  type CmsDatabase,
} from "@ibb/db";
import {
  SESSION_ABSOLUTE_LIFETIME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  canRoleHoldScope,
  canTierHoldRole,
  canTierSwitch,
  isStepUpFresh,
  type AccountTier,
  type Role,
  type ScopeType,
} from "@ibb/domain";
import { validateCmsAuthConfig } from "./security.js";

export interface CmsAuthConfig {
  db: CmsDatabase;
  secret: string;
  baseURL: string;
  trustedOrigins?: readonly string[];
  secureCookies?: boolean;
  enableNextCookies?: boolean;
  isProduction?: boolean;
  trustProxyHeaders?: boolean;
  trustedProxies?: readonly string[];
  clock?: () => Date;
}

export interface BetterAuthEndpointPolicy {
  path: string;
  methods: readonly string[];
  category: "public" | "mfa" | "authenticated";
  requireTwoFactor?: boolean;
  requireStepUp?: boolean;
}

export const BETTER_AUTH_ALLOWED_ENDPOINTS: readonly BetterAuthEndpointPolicy[] =
  Object.freeze([
    { path: "/ok", methods: ["GET"], category: "public" },
    { path: "/error", methods: ["GET"], category: "public" },
    { path: "/sign-in/email", methods: ["POST"], category: "public" },
    { path: "/get-session", methods: ["GET"], category: "authenticated" },
    { path: "/sign-out", methods: ["POST"], category: "authenticated" },
    {
      path: "/two-factor/enable",
      methods: ["POST"],
      category: "mfa",
    },
    {
      path: "/two-factor/verify-totp",
      methods: ["POST"],
      category: "mfa",
    },
    {
      path: "/two-factor/verify-backup-code",
      methods: ["POST"],
      category: "mfa",
    },
    {
      path: "/two-factor/generate-backup-codes",
      methods: ["POST"],
      category: "authenticated",
      requireTwoFactor: true,
      requireStepUp: true,
    },
    {
      path: "/list-sessions",
      methods: ["GET"],
      category: "authenticated",
      requireTwoFactor: true,
    },
    {
      path: "/revoke-session",
      methods: ["POST"],
      category: "authenticated",
      requireTwoFactor: true,
    },
    {
      path: "/revoke-sessions",
      methods: ["POST"],
      category: "authenticated",
      requireTwoFactor: true,
    },
    {
      path: "/revoke-other-sessions",
      methods: ["POST"],
      category: "authenticated",
      requireTwoFactor: true,
    },
    {
      path: "/change-password",
      methods: ["POST"],
      category: "authenticated",
      requireTwoFactor: true,
      requireStepUp: true,
    },
  ]);

export const BETTER_AUTH_DISABLED_PATHS: readonly string[] = Object.freeze([
  "/sign-up/email",
  "/sign-in/social",
  "/callback/:id",
  "/link-social",
  "/unlink-account",
  "/list-accounts",
  "/get-access-token",
  "/refresh-token",
  "/account-info",
  "/update-user",
  "/update-session",
  "/change-email",
  "/verify-email",
  "/send-verification-email",
  "/delete-user",
  "/delete-user/callback",
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",
  "/set-password",
  "/verify-password",
  "/two-factor/disable",
  "/two-factor/get-totp-uri",
  "/two-factor/send-otp",
  "/two-factor/verify-otp",
]);

const ALLOWED_ENDPOINT_MAP = new Map<string, BetterAuthEndpointPolicy>(
  BETTER_AUTH_ALLOWED_ENDPOINTS.map((entry) => [entry.path, entry]),
);

export function normalizeBetterAuthSubpath(pathname: string): string {
  const withoutPrefix = pathname.startsWith("/api/auth")
    ? pathname.slice("/api/auth".length)
    : pathname;
  const trimmed = withoutPrefix.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

export function isAllowedBetterAuthHttpRequest(
  method: string,
  pathname: string,
): boolean {
  const subpath = normalizeBetterAuthSubpath(pathname);
  const policy = ALLOWED_ENDPOINT_MAP.get(subpath);
  if (!policy) return false;
  return policy.methods.includes(method.toUpperCase());
}

function stripCookieFromHeader(
  cookieHeader: string,
  targetName: string,
): string {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eqIdx = part.indexOf("=");
      if (eqIdx <= 0) return false;
      return part.slice(0, eqIdx).trim() !== targetName;
    })
    .join("; ");
}

export function createCmsAuth(config: CmsAuthConfig) {
  const isProduction =
    config.isProduction ?? process.env.NODE_ENV === "production";
  const validated = validateCmsAuthConfig({
    secret: config.secret,
    baseURL: config.baseURL,
    ...(config.trustedOrigins ? { trustedOrigins: config.trustedOrigins } : {}),
    ...(config.secureCookies !== undefined
      ? { secureCookies: config.secureCookies }
      : {}),
    isProduction,
  });

  const nowFn = config.clock ?? (() => new Date());
  const trustProxyHeaders = Boolean(config.trustProxyHeaders);

  const plugins = [
    twoFactor({
      issuer: "Info Bangli Bali CMS",
      skipVerificationOnEnable: false,
      allowPasswordless: false,
      twoFactorCookieMaxAge: 300,
      trustDeviceMaxAge: 0,
      accountLockout: {
        enabled: true,
        maxFailedAttempts: 5,
        durationSeconds: 900,
      },
    }),
    ...(config.enableNextCookies ? [nextCookies()] : []),
  ];

  async function getStoredSessionStatus(sessionToken: string, now: Date) {
    const [sessionRow] = await config.db
      .select()
      .from(sessions)
      .where(eq(sessions.token, sessionToken))
      .limit(1);
    if (!sessionRow) return { live: false as const };
    if (sessionRow.revokedAt !== null) return { live: false as const };
    if (
      sessionRow.absoluteExpiresAt.getTime() <= now.getTime() ||
      sessionRow.expiresAt.getTime() <= now.getTime()
    ) {
      return { live: false as const };
    }
    if (
      now.getTime() - sessionRow.lastActivityAt.getTime() >
      SESSION_IDLE_TIMEOUT_MS
    ) {
      return { live: false as const };
    }
    const [userRow] = await config.db
      .select({
        status: users.status,
        accountTier: users.accountTier,
        switchEligible: users.switchEligible,
        authzEpoch: users.authzEpoch,
        twoFactorEnabled: users.twoFactorEnabled,
      })
      .from(users)
      .where(eq(users.id, sessionRow.userId))
      .limit(1);
    if (!userRow || userRow.status !== "active")
      return { live: false as const };
    if (
      userRow.switchEligible &&
      !canTierSwitch(userRow.accountTier as AccountTier)
    ) {
      return { live: false as const };
    }
    if (sessionRow.authzEpoch !== userRow.authzEpoch) {
      return { live: false as const };
    }
    if (!sessionRow.activeGrantId) {
      return { live: false as const };
    }
    const [grantRow] = await config.db
      .select({
        userId: roleGrants.userId,
        role: roleGrants.role,
        scopeType: roleGrants.scopeType,
        revokedAt: roleGrants.revokedAt,
      })
      .from(roleGrants)
      .where(eq(roleGrants.id, sessionRow.activeGrantId))
      .limit(1);
    if (
      !grantRow ||
      grantRow.userId !== sessionRow.userId ||
      grantRow.revokedAt !== null ||
      !canTierHoldRole(
        userRow.accountTier as AccountTier,
        grantRow.role as Role,
      ) ||
      !canRoleHoldScope(grantRow.role as Role, grantRow.scopeType as ScopeType)
    ) {
      return { live: false as const };
    }
    return {
      live: true as const,
      twoFactorEnabled: userRow.twoFactorEnabled,
      mfaVerifiedAt: sessionRow.mfaVerifiedAt,
    };
  }

  return betterAuth({
    appName: "Info Bangli Bali CMS",
    baseURL: validated.normalizedBaseURL,
    secret: config.secret.trim(),
    trustedOrigins: validated.normalizedTrustedOrigins,
    disabledPaths: [...BETTER_AUTH_DISABLED_PATHS],
    database: drizzleAdapter(config.db, {
      provider: "pg",
      schema: {
        user: users,
        session: sessions,
        account: authAccounts,
        verification: authVerifications,
        twoFactor: authTwoFactors,
        rateLimit: authRateLimits,
        roleGrants,
        userInvitations,
        authorizationChanges,
      },
      usePlural: false,
      transaction: true,
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      requireEmailVerification: false,
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 30,
      storage: "database",
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/two-factor/*": { window: 60, max: 5 },
      },
    },
    user: {
      additionalFields: {
        status: {
          type: "string",
          required: false,
          defaultValue: "invited",
          input: false,
        },
        accountTier: {
          type: "string",
          required: false,
          defaultValue: "staff",
          input: false,
        },
        switchEligible: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
        },
        homeGrantId: {
          type: "string",
          required: false,
          input: false,
        },
        authzEpoch: {
          type: "number",
          required: false,
          defaultValue: 1,
          input: false,
        },
        version: {
          type: "number",
          required: false,
          defaultValue: 1,
          input: false,
        },
      },
    },
    session: {
      expiresIn: Math.floor(SESSION_ABSOLUTE_LIFETIME_MS / 1000),
      updateAge: 300,
      disableSessionRefresh: true,
      additionalFields: {
        absoluteExpiresAt: {
          type: "date",
          required: false,
          input: false,
        },
        activeGrantId: {
          type: "string",
          required: false,
          input: false,
        },
        authzEpoch: {
          type: "number",
          required: false,
          defaultValue: 1,
          input: false,
        },
        mfaVerifiedAt: {
          type: "date",
          required: false,
          input: false,
        },
        lastActivityAt: {
          type: "date",
          required: false,
          input: false,
        },
        revokedAt: {
          type: "date",
          required: false,
          input: false,
        },
      },
    },
    advanced: {
      database: {
        generateId: "uuid",
      },
      useSecureCookies: validated.useSecureCookies,
      disableCSRFCheck: false,
      trustedProxyHeaders: trustProxyHeaders,
      ipAddress: trustProxyHeaders
        ? {
            ipAddressHeaders: ["x-forwarded-for"],
            ...(config.trustedProxies?.length
              ? { trustedProxies: [...config.trustedProxies] }
              : {}),
          }
        : {
            ipAddressHeaders: [],
          },
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const reqPath = ctx.path ?? "";
        const policy = reqPath ? ALLOWED_ENDPOINT_MAP.get(reqPath) : undefined;
        if (reqPath && !policy) {
          throw APIError.from("FORBIDDEN", {
            code: "OPERATION_FORBIDDEN",
            message: "Operation is disabled by CMS authentication policy.",
          });
        }
        if (
          reqPath === "/two-factor/enable" &&
          (ctx.body as { method?: unknown } | undefined)?.method === "otp"
        ) {
          throw APIError.from("FORBIDDEN", {
            code: "OPERATION_FORBIDDEN",
            message: "OTP MFA method is disabled; use TOTP.",
          });
        }
        if (
          (reqPath === "/two-factor/verify-totp" ||
            reqPath === "/two-factor/verify-backup-code") &&
          (ctx.body as { trustDevice?: unknown } | undefined)?.trustDevice ===
            true
        ) {
          throw APIError.from("FORBIDDEN", {
            code: "TRUST_DEVICE_FORBIDDEN",
            message: "Trusted-device MFA bypass is disabled.",
          });
        }

        if (reqPath === "/sign-in/email" && ctx.headers) {
          const cookieHeader = ctx.headers.get("cookie");
          if (cookieHeader && cookieHeader.includes("trust_device")) {
            const trustCookie = ctx.context.createAuthCookie("trust_device");
            const cleaned = stripCookieFromHeader(
              cookieHeader,
              trustCookie.name,
            );
            const nextHeaders = new Headers(ctx.headers);
            if (cleaned) {
              nextHeaders.set("cookie", cleaned);
            } else {
              nextHeaders.delete("cookie");
            }
            return { context: { headers: nextHeaders } };
          }
        }

        const isTwoFactorVerifyPath =
          reqPath === "/two-factor/verify-totp" ||
          reqPath === "/two-factor/verify-backup-code";
        const requiresSessionCheck =
          Boolean(policy) &&
          (policy!.category === "authenticated" ||
            policy!.category === "mfa") &&
          reqPath !== "/get-session";
        if (requiresSessionCheck && ctx.headers) {
          const sessionToken = await ctx.getSignedCookie(
            ctx.context.authCookies.sessionToken.name,
            ctx.context.secret,
          );
          if (sessionToken) {
            const now = nowFn();
            const status = await getStoredSessionStatus(sessionToken, now);
            if (!status.live) {
              throw APIError.from("UNAUTHORIZED", {
                code: "SESSION_INVALID",
                message: "Session is invalid, expired, idle, or revoked.",
              });
            }
            if (reqPath === "/two-factor/enable" && status.twoFactorEnabled) {
              throw APIError.from("FORBIDDEN", {
                code: "MFA_ALREADY_ENABLED",
                message: "MFA is already enabled on this account.",
              });
            }
            if (policy?.requireTwoFactor && !status.twoFactorEnabled) {
              throw APIError.from("FORBIDDEN", {
                code: "MFA_REQUIRED",
                message: "Active MFA enrollment is required for this endpoint.",
              });
            }
            if (
              policy?.requireStepUp &&
              !isStepUpFresh(status.mfaVerifiedAt, now)
            ) {
              throw APIError.from("FORBIDDEN", {
                code: "STEP_UP_REQUIRED",
                message: "Fresh step-up MFA verification is required.",
              });
            }
            if (
              ctx.request &&
              isTwoFactorVerifyPath &&
              status.twoFactorEnabled
            ) {
              throw APIError.from("FORBIDDEN", {
                code: "USE_STEP_UP_ENDPOINT",
                message:
                  "Use /api/v1/session/step-up for step-up MFA verification.",
              });
            }
          } else if (isTwoFactorVerifyPath) {
            const twoFactorCookie = ctx.context.createAuthCookie("two_factor");
            const twoFactorToken = await ctx.getSignedCookie(
              twoFactorCookie.name,
              ctx.context.secret,
            );
            if (twoFactorToken) {
              const [verificationRow] = await config.db
                .select({
                  value: authVerifications.value,
                  expiresAt: authVerifications.expiresAt,
                })
                .from(authVerifications)
                .where(eq(authVerifications.identifier, twoFactorToken))
                .limit(1);
              if (verificationRow) {
                const [tfRow] = await config.db
                  .select({ lockedUntil: authTwoFactors.lockedUntil })
                  .from(authTwoFactors)
                  .where(eq(authTwoFactors.userId, verificationRow.value))
                  .limit(1);
                if (
                  tfRow?.lockedUntil &&
                  tfRow.lockedUntil.getTime() > nowFn().getTime()
                ) {
                  throw APIError.from("TOO_MANY_REQUESTS", {
                    code: "ACCOUNT_TEMPORARILY_LOCKED",
                    message:
                      "Too many failed verification attempts. Your account is temporarily locked.",
                  });
                }
              }
            }
          }
        }
        return undefined;
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/get-session" || !ctx.request) return undefined;
        const returned = ctx.context.returned as
          { session?: { token?: string } } | null | undefined;
        if (!returned?.session?.token) return undefined;
        const status = await getStoredSessionStatus(
          returned.session.token,
          nowFn(),
        );
        if (!status.live) {
          return null;
        }
        return undefined;
      }),
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session, context) => {
            const [user] = await config.db
              .select({
                id: users.id,
                status: users.status,
                homeGrantId: users.homeGrantId,
                authzEpoch: users.authzEpoch,
                twoFactorEnabled: users.twoFactorEnabled,
              })
              .from(users)
              .where(eq(users.id, session.userId))
              .limit(1);

            if (!user || user.status !== "active" || !user.homeGrantId) {
              return false;
            }

            const now = nowFn();
            const existingAbsolute = (session as { absoluteExpiresAt?: Date })
              .absoluteExpiresAt;
            const absoluteExpiresAt =
              existingAbsolute instanceof Date
                ? existingAbsolute
                : new Date(now.getTime() + SESSION_ABSOLUTE_LIFETIME_MS);
            if (absoluteExpiresAt.getTime() <= now.getTime()) {
              return false;
            }

            const hasExplicitMfa = Object.prototype.hasOwnProperty.call(
              session,
              "mfaVerifiedAt",
            );
            const path = context?.path ?? "";
            const mfaVerifiedDuringChallenge =
              path === "/two-factor/verify-totp" ||
              path === "/two-factor/verify-backup-code";
            const resolvedMfaVerifiedAt = mfaVerifiedDuringChallenge
              ? now
              : hasExplicitMfa
                ? ((session as { mfaVerifiedAt?: Date | null }).mfaVerifiedAt ??
                  null)
                : null;

            return {
              data: {
                ...session,
                expiresAt: absoluteExpiresAt,
                absoluteExpiresAt,
                activeGrantId:
                  (session as { activeGrantId?: string }).activeGrantId ??
                  user.homeGrantId,
                authzEpoch: user.authzEpoch,
                lastActivityAt: now,
                mfaVerifiedAt: resolvedMfaVerifiedAt,
                revokedAt: null,
              },
            };
          },
        },
      },
    },
    plugins,
  });
}

export type CmsAuth = ReturnType<typeof createCmsAuth>;
