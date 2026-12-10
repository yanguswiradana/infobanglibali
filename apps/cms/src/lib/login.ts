import "server-only";

import { redirect } from "next/navigation";
import { AuthHttpError, createRequestId } from "@ibb/auth";
import { getCmsRuntime } from "./runtime";

export type LoginProbe = "authenticated" | "mfa" | "login" | "unavailable";

export function resolveLoginTarget(probe: LoginProbe): string | null {
  return probe === "authenticated" ? "/" : null;
}

export async function probeLoginSession(
  requestHeaders: Headers,
): Promise<LoginProbe> {
  try {
    const { authService } = getCmsRuntime();
    await authService.requireAuthenticatedSession(
      requestHeaders,
      createRequestId(requestHeaders),
    );
    return "authenticated";
  } catch (error) {
    if (error instanceof AuthHttpError && error.code === "MFA_REQUIRED")
      return "mfa";
    if (error instanceof AuthHttpError && error.status === 503)
      return "unavailable";
    return "login";
  }
}

export async function redirectAuthenticatedLogin(
  requestHeaders: Headers,
): Promise<void> {
  const target = resolveLoginTarget(await probeLoginSession(requestHeaders));
  if (target) redirect(target);
}
