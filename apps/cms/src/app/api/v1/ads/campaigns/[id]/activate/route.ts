import { AuthHttpError, createAdvertisingService } from "@ibb/auth";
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
      throw new AuthHttpError(400, "INVALID_ID", "Invalid campaign UUID.");
    }
    const data = await createAdvertisingService({
      db: runtime.db,
    }).activateCampaign(ctx, parsedId.data);
    return jsonSuccess(data, requestId, 200);
  });
}
