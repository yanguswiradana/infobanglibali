import {
  AuthHttpError,
  createWorkflowAssignmentsService,
  parseIfMatchVersion,
} from "@ibb/auth";
import { assignArticleHttpSchema, uuidParamSchema } from "@ibb/validation";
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
    const service = createWorkflowAssignmentsService({ db: runtime.db });
    const data = await service.listAssignmentsForArticle(ctx, articleId);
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
    const body = await parseJsonBody(request, assignArticleHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const service = createWorkflowAssignmentsService({ db: runtime.db });
    const data = await service.assign(ctx, articleId, {
      expectedVersion: body.expectedVersion,
      assigneeUserId: body.assigneeUserId,
      deadline: body.deadline ?? null,
      priority: body.priority,
      brief: body.brief,
    });
    return jsonSuccess(data, requestId, 201);
  });
}
