import { AuthHttpError, createLayoutApprovalService } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(
        400,
        "INVALID_ID",
        "Invalid layout approval UUID.",
      );
    }
    const data = await createLayoutApprovalService({
      db: runtime.db,
    }).approveRevision(ctx, parsedId.data);
    return jsonSuccess(data, requestId, 200);
  });
}
