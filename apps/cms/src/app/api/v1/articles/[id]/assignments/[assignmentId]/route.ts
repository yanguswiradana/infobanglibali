import {
  AuthHttpError,
  createWorkflowAssignmentsService,
  parseIfMatchVersion,
} from "@ibb/auth";
import {
  completeAssignmentHttpSchema,
  revokeAssignmentHttpSchema,
  uuidParamSchema,
} from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

async function parsedParams(context: {
  params: Promise<{ id: string; assignmentId: string }>;
}) {
  const { id, assignmentId } = await context.params;
  const parsedArticleId = uuidParamSchema.safeParse(id);
  const parsedAssignmentId = uuidParamSchema.safeParse(assignmentId);
  if (!parsedArticleId.success || !parsedAssignmentId.success) {
    throw new AuthHttpError(400, "INVALID_ID", "Invalid UUID.");
  }
  return {
    articleId: parsedArticleId.data,
    assignmentId: parsedAssignmentId.data,
  };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; assignmentId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { assignmentId } = await parsedParams(context);
    const service = createWorkflowAssignmentsService({ db: runtime.db });
    const data = await service.getAssignment(ctx, assignmentId);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; assignmentId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { assignmentId } = await parsedParams(context);
    const expectedVersion = parseIfMatchVersion(request);
    const body = await parseJsonBody(request, revokeAssignmentHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const service = createWorkflowAssignmentsService({ db: runtime.db });
    const data = await service.revokeAssignment(ctx, assignmentId, {
      expectedVersion: body.expectedVersion,
      reason: body.reason,
    });
    return jsonSuccess(data, requestId, 200);
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; assignmentId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { assignmentId } = await parsedParams(context);
    const expectedVersion = parseIfMatchVersion(request);
    const body = await parseJsonBody(request, completeAssignmentHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const service = createWorkflowAssignmentsService({ db: runtime.db });
    const data = await service.completeAssignment(ctx, assignmentId, {
      expectedVersion: body.expectedVersion,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
