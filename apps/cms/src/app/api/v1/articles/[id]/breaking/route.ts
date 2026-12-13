import { AuthHttpError, createBreakingService } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const declareBreakingBodySchema = z
  .object({
    supersedesRevisionId: z.string().uuid(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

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
    const body = await parseJsonBody(request, declareBreakingBodySchema);

    const service = createBreakingService({
      db: runtime.db,
      now: () => ctx.now,
    });
    const data = await service.declareBreaking(ctx, parsedId.data, body);
    return jsonSuccess(data, requestId, 201);
  });
}
