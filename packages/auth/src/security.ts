import "server-only";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { canonicalProposalJson } from "@ibb/domain";
import { makeSignature } from "better-auth/crypto";

export class AuthHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldErrors?: Record<string, string[]>;

  constructor(
    status: number,
    code: string,
    message: string,
    fieldErrors?: Record<string, string[]>,
  ) {
    super(message);
    this.name = "AuthHttpError";
    this.status = status;
    this.code = code;
    if (fieldErrors) {
      this.fieldErrors = fieldErrors;
    }
  }
}

export function createRequestId(headers?: Headers): string {
  const incoming = headers?.get("x-request-id")?.trim();
  if (incoming && /^[a-zA-Z0-9._-]{8,64}$/.test(incoming)) {
    return incoming;
  }
  return randomUUID();
}

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function generateOpaqueToken(bytes: number = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function hashProposal(payload: unknown): string {
  return createHash("sha256")
    .update(canonicalProposalJson(payload))
    .digest("hex");
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function assertSameOriginAndCsrf(
  request: Request,
  allowedOrigins: readonly string[],
): void {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) {
    return;
  }

  const normalizedAllowed = new Set(
    allowedOrigins.map((origin) => {
      try {
        return new URL(origin).origin;
      } catch {
        return origin.replace(/\/+$/, "");
      }
    }),
  );

  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();
  if (
    secFetchSite &&
    secFetchSite !== "same-origin" &&
    secFetchSite !== "none"
  ) {
    throw new AuthHttpError(
      403,
      "CSRF_FORBIDDEN",
      "Cross-site mutation requests are forbidden.",
    );
  }

  const originHeader = request.headers.get("origin")?.trim();
  const refererHeader = request.headers.get("referer")?.trim();

  let requestOrigin: string | null = null;
  if (originHeader) {
    try {
      requestOrigin = new URL(originHeader).origin;
    } catch {
      throw new AuthHttpError(403, "CSRF_FORBIDDEN", "Invalid Origin header.");
    }
  } else if (refererHeader) {
    try {
      requestOrigin = new URL(refererHeader).origin;
    } catch {
      throw new AuthHttpError(403, "CSRF_FORBIDDEN", "Invalid Referer header.");
    }
  }

  if (!requestOrigin || !normalizedAllowed.has(requestOrigin)) {
    throw new AuthHttpError(
      403,
      "CSRF_FORBIDDEN",
      "Missing or untrusted request origin.",
    );
  }
}

export function parseIfMatchVersion(request: Request): number {
  const raw = request.headers.get("if-match")?.trim();
  if (!raw) {
    throw new AuthHttpError(
      400,
      "IF_MATCH_REQUIRED",
      "If-Match version header is required for mutable updates.",
    );
  }
  const normalized = raw.replace(/^W\//i, "").replace(/^"(.*)"$/, "$1");
  if (!/^\d+$/.test(normalized)) {
    throw new AuthHttpError(
      400,
      "INVALID_IF_MATCH",
      "If-Match header must contain a positive integer version.",
    );
  }
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new AuthHttpError(
      400,
      "INVALID_IF_MATCH",
      "If-Match version must be >= 1.",
    );
  }
  return parsed;
}

export async function signSessionCookieValue(
  rawToken: string,
  secret: string,
): Promise<string> {
  const signature = await makeSignature(rawToken, secret);
  return encodeURIComponent(`${rawToken}.${signature}`);
}

export function serializeCookieHeader(params: {
  name: string;
  value: string;
  maxAgeSeconds?: number;
  secure?: boolean;
  sameSite?: "lax" | "strict" | "none";
  path?: string;
  httpOnly?: boolean;
}): string {
  const parts = [`${params.name}=${params.value}`];
  parts.push(`Path=${params.path ?? "/"}`);
  if (params.maxAgeSeconds !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(params.maxAgeSeconds))}`);
  }
  if (params.httpOnly !== false) {
    parts.push("HttpOnly");
  }
  const sameSite = params.sameSite ?? "lax";
  parts.push(
    `SameSite=${sameSite === "strict" ? "Strict" : sameSite === "none" ? "None" : "Lax"}`,
  );
  if (params.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}
