import { AuthHttpError, finalizeMediaUpload } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { getMediaStorage } from "@/lib/media-storage";

const finalizeBodySchema = z.object({}).strict();

function requireIdempotencyKey(request: Request): string {
  const key = request.headers.get("idempotency-key")?.trim();
  if (!key) {
    throw new AuthHttpError(
      400,
      "IDEMPOTENCY_KEY_REQUIRED",
      "Idempotency-Key header is required.",
    );
  }
  return key;
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid upload intent UUID.");
    }
    await parseJsonBody(request, finalizeBodySchema);
    const data = await finalizeMediaUpload(
      runtime.db,
      ctx,
      getMediaStorage(),
      parsedId.data,
      { idempotencyKey: requireIdempotencyKey(request) },
    );
    return jsonSuccess(data, requestId, data.replay ? 200 : 201);
  });
}
