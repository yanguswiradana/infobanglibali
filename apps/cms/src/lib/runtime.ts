import "server-only";

import {
  AuthHttpError,
  createCmsAuth,
  createM01AuthService,
  type CmsAuth,
  type M01AuthService,
} from "@ibb/auth";
import { createServerDatabasePool, type CmsDatabase } from "@ibb/db";
import type { Pool } from "pg";

export interface CmsRuntime {
  db: CmsDatabase;
  pool: Pool;
  auth: CmsAuth;
  authService: M01AuthService;
  allowedOrigins: readonly string[];
  baseURL: string;
}

export function createCmsRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CmsRuntime {
  const connectionString = env.CMS_RUNTIME_DATABASE_URL?.trim();
  const secret = (env.CMS_AUTH_SECRET ?? env.BETTER_AUTH_SECRET)?.trim();
  const baseURL = (env.CMS_BASE_URL ?? "http://127.0.0.1:3002").trim();

  if (!connectionString || !secret) {
    throw new AuthHttpError(
      503,
      "AUTH_NOT_CONFIGURED",
      "CMS database or auth secret is not configured.",
    );
  }

  const trustedOrigins = (env.CMS_TRUSTED_ORIGINS ?? baseURL)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const { db, pool } = createServerDatabasePool(connectionString);
  const secureCookies = baseURL.startsWith("https://");
  const auth = createCmsAuth({
    db,
    secret,
    baseURL,
    trustedOrigins,
    secureCookies,
    enableNextCookies: true,
  });
  const authService = createM01AuthService({
    db,
    auth,
    secret,
    secureCookies,
  });

  return {
    db,
    pool,
    auth,
    authService,
    allowedOrigins: trustedOrigins,
    baseURL,
  };
}

let cachedRuntime: CmsRuntime | null = null;

export function getCmsRuntime(): CmsRuntime {
  if (!cachedRuntime) {
    cachedRuntime = createCmsRuntimeFromEnv();
  }
  return cachedRuntime;
}
