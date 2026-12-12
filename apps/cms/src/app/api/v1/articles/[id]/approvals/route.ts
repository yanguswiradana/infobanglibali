import {
  AuthHttpError,
  evaluateApprovalState,
  recordApprovalHttpSchema,
  recordArticleApproval,
} from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

async function parsedArticleId(context: {
  params: Promise<{ id: string }>;
}): Promise<string> {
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
    const body = await parseJsonBody(request, recordApprovalHttpSchema);
    const data = await recordArticleApproval({
      db: runtime.db,
      ctx,
      articleId,
      revisionId: body.revisionId,
      requestedStage: body.stage ?? null,
      claimedRiskTier: body.riskTier ?? null,
      clientDigest: body.hash ?? null,
      factsVerified: body.factsVerified === true,
    });
    return jsonSuccess(data, requestId, data.replayed ? 200 : 201);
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
    const rawRevisionId = url.searchParams.get("revisionId")?.trim();
    if (rawRevisionId) {
      const parsedRevision = uuidParamSchema.safeParse(rawRevisionId);
      if (!parsedRevision.success) {
        throw new AuthHttpError(400, "INVALID_ID", "Invalid revision UUID.");
      }
    }

    // Reuse the article read guard so approval state is never exposed beyond
    // the caller's scoped article access.
    const article = await runtime.authService.getArticle(ctx, articleId);
    const revisionId = rawRevisionId ?? article.workingRevisionId;
    if (!revisionId) {
      throw new AuthHttpError(
        409,
        "NO_WORKING_REVISION",
        "Article has no working revision.",
      );
    }

    const data = await evaluateApprovalState(runtime.db, {
      articleId,
      revisionId,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
