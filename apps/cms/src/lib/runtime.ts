import "server-only";

import {
  AuthHttpError,
  createCmsAuth,
  createM01AuthService,
  listLiveAssigneeUserIdsForArticle,
  validateCmsAuthConfig,
  type CmsAuth,
  type M01AuthService,
} from "@ibb/auth";
import { createServerDatabasePool, type CmsDatabase } from "@ibb/db";
import type { Pool } from "pg";

export interface CmsRuntime {
  db: CmsDatabase;
  pool: Pool;
  /**
   * Least-privilege read pool for the unauthenticated public projection
   * (F03): `portal_reader` holds USAGE + SELECT on approved `public_read`
   * relations only, plus EXECUTE on the narrow serve-incident reporter.
   * Public article/section/feed reads MUST use this pool, never `db`.
   * The media gateway keeps `db` (cms_runtime) for its single private
   * `media_variants` readiness lookup — documented exception.
   */
  publicDb: CmsDatabase;
  publicPool: Pool;
  analyticsDb?: CmsDatabase;
  analyticsPool?: Pool;
  auth: CmsAuth;
  authService: M01AuthService;
  allowedOrigins: readonly string[];
  baseURL: string;
  trustProxyHeaders: boolean;
}

export function createCmsRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CmsRuntime {
  const isProduction = env.NODE_ENV === "production";
  const connectionString = env.CMS_RUNTIME_DATABASE_URL?.trim();
  const publicConnectionString = env.PORTAL_READER_DATABASE_URL?.trim();
  const analyticsConnectionString = env.ANALYTICS_INGEST_DATABASE_URL?.trim();
  const secret = (env.CMS_AUTH_SECRET ?? env.BETTER_AUTH_SECRET)?.trim();
  const rawBaseUrl = env.CMS_BASE_URL?.trim();

  if (!connectionString || !secret) {
    throw new AuthHttpError(
      503,
      "AUTH_NOT_CONFIGURED",
      "CMS database or auth secret is not configured.",
    );
  }
  if (isProduction && !rawBaseUrl) {
    throw new AuthHttpError(
      503,
      "INSECURE_RUNTIME_CONFIG",
      "CMS_BASE_URL must be explicitly configured with HTTPS in production.",
    );
  }

  const baseURL = rawBaseUrl || "http://127.0.0.1:3002";
  const trustedOrigins = (env.CMS_TRUSTED_ORIGINS ?? baseURL)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const validated = validateCmsAuthConfig({
    secret,
    baseURL,
    trustedOrigins,
    isProduction,
  });

  const trustProxyHeaders = env.CMS_TRUST_PROXY_HEADERS?.trim() === "true";
  const trustedProxies = (env.CMS_TRUSTED_PROXIES ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const { db, pool } = createServerDatabasePool(connectionString);
  // Public projection reads run as portal_reader (F03). Required: the
  // public routes must never widen to the cms_runtime write identity.
  // Checked here — after all pre-existing config validations — so existing
  // error precedence is unchanged.
  if (!publicConnectionString) {
    throw new AuthHttpError(
      503,
      "PUBLIC_READ_NOT_CONFIGURED",
      "Portal-reader database URL is not configured.",
    );
  }
  const publicPair = createServerDatabasePool(publicConnectionString);
  const analyticsPair = analyticsConnectionString
    ? createServerDatabasePool(analyticsConnectionString)
    : null;
  const auth = createCmsAuth({
    db,
    secret,
    baseURL: validated.normalizedBaseURL,
    trustedOrigins: validated.normalizedTrustedOrigins,
    secureCookies: validated.useSecureCookies,
    enableNextCookies: true,
    isProduction,
    trustProxyHeaders,
    ...(trustedProxies.length > 0 ? { trustedProxies } : {}),
  });
  const authService = createM01AuthService({
    db,
    auth,
    secret,
    secureCookies: validated.useSecureCookies,
    listAssignmentsForArticle: (articleId) =>
      listLiveAssigneeUserIdsForArticle(db, articleId),
  });

  return {
    db,
    pool,
    publicDb: publicPair.db,
    publicPool: publicPair.pool,
    ...(analyticsPair
      ? {
          analyticsDb: analyticsPair.db,
          analyticsPool: analyticsPair.pool,
        }
      : {}),
    auth,
    authService,
    allowedOrigins: validated.normalizedTrustedOrigins,
    baseURL: validated.normalizedBaseURL,
    trustProxyHeaders,
  };
}

let cachedRuntime: CmsRuntime | null = null;

export function getCmsRuntime(): CmsRuntime {
  if (!cachedRuntime) {
    cachedRuntime = createCmsRuntimeFromEnv();
  }
  return cachedRuntime;
}
