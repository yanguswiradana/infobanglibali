import {
  AuthHttpError,
  assertSameOriginAndCsrf,
  createRequestId,
  isAllowedBetterAuthHttpRequest,
  toNextJsHandler,
} from "@ibb/auth";
import { jsonError } from "@/lib/http";
import { getCmsRuntime } from "@/lib/runtime";

async function handleAuth(request: Request): Promise<Response> {
  const requestId = createRequestId(request.headers);
  try {
    const runtime = getCmsRuntime();
    assertSameOriginAndCsrf(request, runtime.allowedOrigins);
    const url = new URL(request.url);
    if (!isAllowedBetterAuthHttpRequest(request.method, url.pathname)) {
      return jsonError(
        404,
        "ENDPOINT_NOT_FOUND",
        "Authentication endpoint is not enabled.",
        requestId,
      );
    }
    const handler = toNextJsHandler(runtime.auth);
    const method = request.method.toUpperCase() as keyof typeof handler;
    const fn = handler[method];
    if (!fn) {
      return jsonError(
        405,
        "METHOD_NOT_ALLOWED",
        "Method not allowed.",
        requestId,
      );
    }
    const response = await fn(request);
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Request-Id", requestId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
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
      "Authentication handler failed.",
      requestId,
    );
  }
}

export const GET = handleAuth;
export const POST = handleAuth;
export const PATCH = handleAuth;
export const PUT = handleAuth;
export const DELETE = handleAuth;
