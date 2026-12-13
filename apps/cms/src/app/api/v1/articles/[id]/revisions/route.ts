import { AuthHttpError, parseIfMatchVersion } from "@ibb/auth";
import {
  revisionListQuerySchema,
  saveRevisionHttpSchema,
  uuidParamSchema,
} from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

async function parsedArticleId(context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const parsedId = uuidParamSchema.safeParse(id);
  if (!parsedId.success) {
    throw new AuthHttpError(400, "INVALID_ID", "Invalid article UUID.");
  }
  return parsedId.data;
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const articleId = await parsedArticleId(context);
    const expectedVersion = parseIfMatchVersion(request);
    const body = await parseJsonBody(request, saveRevisionHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const data = await runtime.authService.saveRevision(ctx, articleId, {
      expectedVersion: body.expectedVersion,
      baseRevisionId: body.baseRevisionId,
      content: body.content,
      metadata: {
        title: body.metadata.title,
        summary: body.metadata.summary,
        seoTitle: body.metadata.seoTitle,
        seoDescription: body.metadata.seoDescription,
        articleType: body.metadata.articleType,
        riskFlags: body.metadata.riskFlags,
        embargoAt: body.metadata.embargoAt,
      },
      authorProfileIds: body.authorProfileIds,
      ...(body.references !== undefined ? { references: body.references } : {}),
    });
    return jsonSuccess(data, requestId, 201);
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const articleId = await parsedArticleId(context);
    const url = new URL(request.url);
    const parsed = revisionListQuerySchema.safeParse({
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "List query is invalid.");
    }
    const data = await runtime.authService.listRevisions(ctx, articleId, {
      limit: parsed.data.limit,
      ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
