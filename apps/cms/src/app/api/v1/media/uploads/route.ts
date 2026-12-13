import { createMediaUploadIntentSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { getMediaStorage } from "@/lib/media-storage";
import { createMediaUploadIntent } from "@ibb/auth";

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, createMediaUploadIntentSchema);
    const data = await createMediaUploadIntent(
      runtime.db,
      ctx,
      getMediaStorage(),
      body,
    );
    return jsonSuccess(data, requestId, 201);
  });
}
