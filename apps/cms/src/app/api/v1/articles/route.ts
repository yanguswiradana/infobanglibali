import { AuthHttpError } from "@ibb/auth";
import {
  articleListQuerySchema,
  createArticleHttpSchema,
} from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, createArticleHttpSchema);
    const data = await runtime.authService.createArticle(ctx, {
      slug: body.slug,
      deskScopeKey: body.deskScopeKey,
      title: body.title,
      summary: body.summary,
      articleType: body.articleType,
      authorProfileIds: body.authorProfileIds,
    });
    return jsonSuccess(data, requestId, 201);
  });
}

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const parsed = articleListQuerySchema.safeParse({
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
      scope: url.searchParams.get("scope") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "List query is invalid.");
    }
    const data = await runtime.authService.listArticles(ctx, {
      limit: parsed.data.limit,
      scope: parsed.data.scope,
      ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
