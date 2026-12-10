import "server-only";

import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { AuthHttpError, createRequestId } from "@ibb/auth";
import { getCmsRuntime } from "./runtime";

export const workspaceSession = cache(async () => {
  const requestHeaders = await headers();
  try {
    const { authService } = getCmsRuntime();
    const context = await authService.requireAuthenticatedSession(
      requestHeaders,
      createRequestId(requestHeaders),
    );
    return await authService.getMe(context);
  } catch (error) {
    const reason =
      error instanceof AuthHttpError
        ? error.code === "MFA_REQUIRED"
          ? "mfa"
          : error.status === 401
            ? "sesi"
            : error.status === 403
              ? "akses"
              : "layanan"
        : "layanan";
    redirect("/masuk?status=" + reason);
  }
});

export async function workspaceAudit() {
  const requestHeaders = await headers();
  const { authService } = getCmsRuntime();
  const context = await authService.requireAuthenticatedSession(
    requestHeaders,
    createRequestId(requestHeaders),
  );
  const events = await authService.listAuditEvents(context, { limit: 20 });
  return events.map(({ id, action, outcome, createdAt }) => ({
    id,
    action,
    outcome,
    createdAt,
  }));
}

export async function workspaceArticleContext(articleId: string) {
  const requestHeaders = await headers();
  const { authService } = getCmsRuntime();
  const context = await authService.requireAuthenticatedSession(
    requestHeaders,
    createRequestId(requestHeaders),
  );
  const article = await authService.getArticle(context, articleId);
  return { context, article };
}

export async function workspaceArticleRevision(
  articleId: string,
  revisionNo?: number,
) {
  const requestHeaders = await headers();
  const { authService } = getCmsRuntime();
  const context = await authService.requireAuthenticatedSession(
    requestHeaders,
    createRequestId(requestHeaders),
  );
  const revision =
    revisionNo === undefined
      ? await authService.getPreview(context, articleId)
      : await authService.getRevision(context, articleId, revisionNo);
  return { context, revision };
}
