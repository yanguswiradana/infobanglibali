import { AuthHttpError, createWorkflowReviewsService } from "@ibb/auth";
import { reviewListQuerySchema } from "@ibb/validation";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const parsed = reviewListQuerySchema.safeParse({
      limit: url.searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "List query is invalid.");
    }
    const service = createWorkflowReviewsService({ db: runtime.db });
    const data = await service.listReviewQueue(ctx, {
      limit: parsed.data.limit,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
