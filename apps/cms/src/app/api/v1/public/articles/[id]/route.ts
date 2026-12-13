import { resolvePublishedArticle } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

/**
 * M07 Lane F — public article projection read (contract §9).
 *
 * No session: the projection row is the publication authority. Missing,
 * withdrawn, and unpublished all return the same 404 body (no reason codes,
 * no existence oracle). Cached publicly for 60s; purge is Lane E's job.
 */
const PUBLIC_CACHE_CONTROL = "public, max-age=60";

function publicJson(
  body: unknown,
  status: number,
  requestId: string,
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": PUBLIC_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
      "X-Request-Id": requestId,
    },
  });
}

function notFound(requestId: string): NextResponse {
  return publicJson(
    {
      error: { code: "NOT_FOUND", message: "Article not found." },
      meta: { requestId },
    },
    404,
    requestId,
  );
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const { id } = await context.params;
    const parsed = uuidParamSchema.safeParse(id);
    if (!parsed.success) return notFound(requestId);
    const article = await resolvePublishedArticle(runtime.db, parsed.data);
    if (!article) return notFound(requestId);
    return publicJson(article, 200, requestId);
  });
}
