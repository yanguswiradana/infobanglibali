import { AuthHttpError, archiveMedia, parseIfMatchVersion } from "@ibb/auth";
import { archiveMediaSchema, uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsed = uuidParamSchema.safeParse(id);
    if (!parsed.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid media asset UUID.");
    }
    const expectedVersion = parseIfMatchVersion(request);
    const body = await parseJsonBody(request, archiveMediaSchema);
    const data = await archiveMedia(
      runtime.db,
      ctx,
      parsed.data,
      expectedVersion,
      body,
    );
    return jsonSuccess(data, requestId);
  });
}
