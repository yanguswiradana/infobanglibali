import { AuthHttpError, parseIfMatchVersion } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import {
  createPublicationService,
  publishIdentityFromContext,
} from "@/lib/publication-runtime";

const publishBodySchema = z
  .object({
    revisionId: z.string().uuid(),
  })
  .strict();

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
      throw new AuthHttpError(400, "INVALID_ID", "Invalid article UUID.");
    }
    const body = await parseJsonBody(request, publishBodySchema);
    const expectedVersion = parseIfMatchVersion(request);
    const idempotencyKey = requireIdempotencyKey(request);

    const service = createPublicationService(runtime, ctx);
    const data = await service.publishArticle(
      publishIdentityFromContext(ctx),
      parsedId.data,
      {
        expectedVersion,
        revisionId: body.revisionId,
        idempotencyKey,
      },
    );
    return jsonSuccess(data, requestId, data.replay ? 200 : 201);
  });
}
