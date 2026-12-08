import "server-only";

import { eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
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
import { SESSION_ABSOLUTE_LIFETIME_MS } from "@ibb/domain";

export interface CmsAuthConfig {
  db: CmsDatabase;
  secret: string;
  baseURL: string;
  trustedOrigins?: readonly string[];
  secureCookies?: boolean;
  enableNextCookies?: boolean;
  clock?: () => Date;
}

export function createCmsAuth(config: CmsAuthConfig) {
  const trustedOrigins = Array.from(
    new Set([config.baseURL, ...(config.trustedOrigins ?? [])]),
  );
  const useSecureCookies =
    config.secureCookies ?? config.baseURL.startsWith("https://");

  const plugins = [
    twoFactor({
      issuer: "Info Bangli Bali CMS",
      skipVerificationOnEnable: false,
      allowPasswordless: false,
      twoFactorCookieMaxAge: 300,
      accountLockout: {
        enabled: true,
        maxFailedAttempts: 5,
        durationSeconds: 900,
      },
    }),
    ...(config.enableNextCookies ? [nextCookies()] : []),
  ];

  return betterAuth({
    appName: "Info Bangli Bali CMS",
    baseURL: config.baseURL,
    secret: config.secret,
    trustedOrigins,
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
          defaultValue: "reporter",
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
      additionalFields: {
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
      useSecureCookies,
      disableCSRFCheck: false,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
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

            const now = (config.clock ?? (() => new Date()))();
            return {
              data: {
                ...session,
                activeGrantId:
                  (session as { activeGrantId?: string }).activeGrantId ??
                  user.homeGrantId,
                authzEpoch: user.authzEpoch,
                lastActivityAt: now,
                mfaVerifiedAt:
                  (session as { mfaVerifiedAt?: Date | null }).mfaVerifiedAt ??
                  (user.twoFactorEnabled ? now : null),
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
