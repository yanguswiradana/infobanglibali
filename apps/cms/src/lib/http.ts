import "server-only";

import { NextResponse } from "next/server";
import {
  AuthHttpError,
  assertSameOriginAndCsrf,
  createOpsSettingsService,
  createRequestId,
  type AuthenticatedContext,
} from "@ibb/auth";
import type { CmsDatabase } from "@ibb/db";
import { boundedZodFieldErrors, type ZodType } from "@ibb/validation";
import { getCmsRuntime, type CmsRuntime } from "./runtime";

function jsonHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

export function jsonSuccess<T>(
  data: T,
  requestId: string,
  status: number = 200,
  extraHeaders?: HeadersInit,
): NextResponse {
  return NextResponse.json(
    { data, meta: { requestId } },
    { status, headers: jsonHeaders(extraHeaders) },
  );
}

export function jsonError(
  status: number,
  code: string,
  message: string,
  requestId: string,
  fieldErrors?: Record<string, string[]>,
): NextResponse {
  return NextResponse.json(
    {
      error: {
        code,
        message,
        ...(fieldErrors ? { fieldErrors } : {}),
      },
      meta: { requestId },
    },
    { status, headers: jsonHeaders() },
  );
}

const MAX_JSON_BODY_BYTES = 1_048_576;

export async function parseJsonBody<T>(
  request: Request,
  schema: ZodType<T>,
): Promise<T> {
  const declaredLength = request.headers.get("content-length");
  if (
    declaredLength !== null &&
    Number.parseInt(declaredLength, 10) > MAX_JSON_BODY_BYTES
  ) {
    throw new AuthHttpError(
      413,
      "PAYLOAD_TOO_LARGE",
      "Request body is too large.",
    );
  }
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new AuthHttpError(400, "MALFORMED_JSON", "Invalid JSON body.");
  }
  // F6: bounded, byte-based fallback when Content-Length was absent or lied.
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw new AuthHttpError(400, "MALFORMED_JSON", "Invalid JSON body.");
  }
  if (
    serialized !== undefined &&
    new TextEncoder().encode(serialized).length > MAX_JSON_BODY_BYTES
  ) {
    throw new AuthHttpError(
      413,
      "PAYLOAD_TOO_LARGE",
      "Request body is too large.",
    );
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new AuthHttpError(
      422,
      "VALIDATION_ERROR",
      "Request validation failed.",
      boundedZodFieldErrors(parsed.error),
    );
  }
  return parsed.data;
}

export async function assertCmsWritable(db: CmsDatabase): Promise<void> {
  const readonly = await createOpsSettingsService({
    db,
  }).isCmsMaintenanceReadonly();
  if (readonly) {
    throw new AuthHttpError(
      503,
      "CMS_MAINTENANCE_READONLY",
      "CMS is temporarily in maintenance read-only mode.",
    );
  }
}

export function requireAnalyticsDb(runtime: CmsRuntime): CmsDatabase {
  if (!runtime.analyticsDb) {
    throw new AuthHttpError(
      503,
      "ANALYTICS_NOT_CONFIGURED",
      "Analytics ingest database URL is not configured.",
    );
  }
  return runtime.analyticsDb;
}

export async function withCmsRoute(
  request: Request,
  handler: (context: {
    runtime: CmsRuntime;
    requestId: string;
    requireAuth: () => Promise<AuthenticatedContext>;
  }) => Promise<NextResponse>,
  runtimeOverride?: CmsRuntime,
): Promise<NextResponse> {
  const requestId = createRequestId(request.headers);
  try {
    const runtime = runtimeOverride ?? getCmsRuntime();
    assertSameOriginAndCsrf(request, runtime.allowedOrigins);
    return await handler({
      runtime,
      requestId,
      requireAuth: () =>
        runtime.authService.requireAuthenticatedSession(
          request.headers,
          requestId,
        ),
    });
  } catch (error) {
    if (error instanceof AuthHttpError) {
      return jsonError(
        error.status,
        error.code,
        error.message,
        requestId,
        error.fieldErrors,
      );
    }
    return jsonError(
      500,
      "INTERNAL_ERROR",
      "An internal error occurred.",
      requestId,
    );
  }
}
