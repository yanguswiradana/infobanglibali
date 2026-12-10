import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthHttpError } from "../packages/auth/dist/server.js";

const { sessionStub } = vi.hoisted(() => ({
  sessionStub: {
    mode: "login" as "authenticated" | "mfa" | "denied" | "unavailable",
  },
}));

vi.mock("@/lib/runtime", () => ({
  getCmsRuntime: () => ({
    authService: {
      requireAuthenticatedSession: async () => {
        if (sessionStub.mode === "authenticated")
          return { actor: { id: "u1" } };
        if (sessionStub.mode === "mfa")
          throw new AuthHttpError(403, "MFA_REQUIRED", "step-up");
        if (sessionStub.mode === "unavailable")
          throw new AuthHttpError(503, "AUTH_NOT_CONFIGURED", "down");
        throw new AuthHttpError(401, "SESSION_EXPIRED", "gone");
      },
    },
  }),
}));

import {
  probeLoginSession,
  redirectAuthenticatedLogin,
  resolveLoginTarget,
} from "../apps/cms/src/lib/login";

const headers = () => new Headers();

describe("M02-QA04 login redirect", () => {
  beforeEach(() => {
    sessionStub.mode = "login";
  });

  it("maps only a full session to the workspace", () => {
    expect(resolveLoginTarget("authenticated")).toBe("/");
    expect(resolveLoginTarget("mfa")).toBeNull();
    expect(resolveLoginTarget("login")).toBeNull();
    expect(resolveLoginTarget("unavailable")).toBeNull();
  });

  it("redirects a fully authenticated session to the workspace", async () => {
    sessionStub.mode = "authenticated";
    await expect(probeLoginSession(headers())).resolves.toBe("authenticated");
    const thrown = await redirectAuthenticatedLogin(headers()).then(
      () => null,
      (error: unknown) => error,
    );
    const digest = (thrown as { digest?: unknown } | null)?.digest;
    expect(typeof digest === "string" ? digest : String(thrown)).toContain(
      ";/",
    );
  });

  it("preserves the MFA challenge flow without redirect", async () => {
    sessionStub.mode = "mfa";
    await expect(probeLoginSession(headers())).resolves.toBe("mfa");
    await expect(
      redirectAuthenticatedLogin(headers()),
    ).resolves.toBeUndefined();
  });

  it("fails closed for expired sessions", async () => {
    sessionStub.mode = "denied";
    await expect(probeLoginSession(headers())).resolves.toBe("login");
    await expect(
      redirectAuthenticatedLogin(headers()),
    ).resolves.toBeUndefined();
  });

  it("reports unavailable service without redirect", async () => {
    sessionStub.mode = "unavailable";
    await expect(probeLoginSession(headers())).resolves.toBe("unavailable");
    await expect(
      redirectAuthenticatedLogin(headers()),
    ).resolves.toBeUndefined();
  });
});
