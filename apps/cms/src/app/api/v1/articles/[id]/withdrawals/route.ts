import { AuthHttpError, parseIfMatchVersion } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import {
  createPublicationService,
  publishIdentityFromContext,
} from "@/lib/publication-runtime";

const withdrawBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(2000),
    noticeText: z.string().trim().min(1).max(2000),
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
    const body = await parseJsonBody(request, withdrawBodySchema);
    const expectedVersion = parseIfMatchVersion(request);
    const idempotencyKey = requireIdempotencyKey(request);

    const service = createPublicationService(runtime, ctx);
    const data = await service.withdrawArticle(
      publishIdentityFromContext(ctx),
      parsedId.data,
      {
        expectedVersion,
        reason: body.reason,
        noticeText: body.noticeText,
        idempotencyKey,
      },
    );
    return jsonSuccess(data, requestId, data.replay ? 200 : 201);
  });
}
