import {
  AuthHttpError,
  createWorkflowReviewsService,
  parseIfMatchVersion,
} from "@ibb/auth";
import {
  reviewDecisionHttpSchema,
  reviewListQuerySchema,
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

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const articleId = await parsedArticleId(context);
    const url = new URL(request.url);
    const parsed = reviewListQuerySchema.safeParse({
      limit: url.searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "List query is invalid.");
    }
    const service = createWorkflowReviewsService({ db: runtime.db });
    const data = await service.listReviews(ctx, articleId, {
      limit: parsed.data.limit,
    });
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const articleId = await parsedArticleId(context);
    const expectedVersion = parseIfMatchVersion(request);
    const body = await parseJsonBody(request, reviewDecisionHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const service = createWorkflowReviewsService({ db: runtime.db });
    const input = {
      expectedVersion: body.expectedVersion,
      revisionId: body.revisionId,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
      ...(body.body !== undefined ? { body: body.body } : {}),
      ...(body.expectedWorkflowVersion !== undefined
        ? { expectedWorkflowVersion: body.expectedWorkflowVersion }
        : {}),
    };
    const data =
      body.decision === "commented"
        ? await service.submitFeedback(ctx, articleId, input)
        : body.decision === "changes_requested"
          ? await service.requestChanges(ctx, articleId, input)
          : await service.rejectReview(ctx, articleId, input);
    return jsonSuccess(
      data,
      requestId,
      body.decision === "commented" ? 200 : 201,
    );
  });
}
