import { createLayoutApprovalService } from "@ibb/auth";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const data = await createLayoutApprovalService({
      db: runtime.db,
    }).approveRevision(ctx, id);
    return jsonSuccess(data, requestId, 200);
  });
}
