import {
  AuthHttpError,
  createWorkflowReviewsService,
  parseIfMatchVersion,
} from "@ibb/auth";
import { submitForReviewHttpSchema, uuidParamSchema } from "@ibb/validation";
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
    const body = await parseJsonBody(request, submitForReviewHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const service = createWorkflowReviewsService({ db: runtime.db });
    const data = await service.submitForReview(ctx, articleId, {
      expectedVersion: body.expectedVersion,
      revisionId: body.revisionId,
      ...(body.note !== undefined ? { note: body.note } : {}),
      ...(body.expectedWorkflowVersion !== undefined
        ? { expectedWorkflowVersion: body.expectedWorkflowVersion }
        : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
