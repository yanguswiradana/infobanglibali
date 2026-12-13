import {
  AuthHttpError,
  getMedia,
  parseIfMatchVersion,
  updateMediaMetadata,
} from "@ibb/auth";
import { updateMediaMetadataSchema, uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

function parseId(id: string) {
  const parsed = uuidParamSchema.safeParse(id);
  if (!parsed.success) {
    throw new AuthHttpError(400, "INVALID_ID", "Invalid media asset UUID.");
  }
  return parsed.data;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const data = await getMedia(runtime.db, ctx, parseId(id));
    return jsonSuccess(data, requestId);
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const expectedVersion = parseIfMatchVersion(request);
    const body = await parseJsonBody(request, updateMediaMetadataSchema);
    const data = await updateMediaMetadata(
      runtime.db,
      ctx,
      parseId(id),
      expectedVersion,
      body,
    );
    return jsonSuccess(data, requestId);
  });
}
