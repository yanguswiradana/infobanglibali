import { AuthHttpError } from "@ibb/auth";
import { revisionNumberParamSchema, uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; revNo: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id, revNo } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    const parsedNo = revisionNumberParamSchema.safeParse(revNo);
    if (!parsedId.success || !parsedNo.success) {
      throw new AuthHttpError(
        400,
        "INVALID_ID",
        "Invalid article or revision reference.",
      );
    }
    const data = await runtime.authService.getRevision(
      ctx,
      parsedId.data,
      parsedNo.data,
    );
    return jsonSuccess(data, requestId, 200);
  });
}
