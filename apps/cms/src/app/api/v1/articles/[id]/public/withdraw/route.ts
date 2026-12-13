import { AuthHttpError } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import {
  createPublicPublicationService,
  publishIdentityFromContext,
} from "@/lib/publication-runtime";

const publicWithdrawBodySchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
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
    const body = await parseJsonBody(request, publicWithdrawBodySchema);
    const idempotencyKey = requireIdempotencyKey(request);

    const service = createPublicPublicationService(runtime, ctx);
    const data = await service.withdrawArticleFromPublic(
      publishIdentityFromContext(ctx),
      parsedId.data,
      {
        idempotencyKey,
        reason: body.reason,
      },
    );
    return jsonSuccess(data, requestId, data.replay ? 200 : 201);
  });
}
