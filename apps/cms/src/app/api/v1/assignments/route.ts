import { AuthHttpError, createWorkflowAssignmentsService } from "@ibb/auth";
import { assignmentListQuerySchema } from "@ibb/validation";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const parsed = assignmentListQuerySchema.safeParse({
      state: url.searchParams.get("state") ?? undefined,
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "List query is invalid.");
    }
    const service = createWorkflowAssignmentsService({ db: runtime.db });
    const data = await service.listAssignmentBoard(ctx, {
      state: parsed.data.state,
      ...(parsed.data.from ? { from: parsed.data.from } : {}),
      ...(parsed.data.to ? { to: parsed.data.to } : {}),
      limit: parsed.data.limit,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
