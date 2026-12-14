import { AuthHttpError, createBreakingService } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const purgeBodySchema = z
  .object({
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(200)
      .regex(/^[A-Za-z0-9._:-]+$/),
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; breakingId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id, breakingId } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid article UUID.");
    }
    const parsedBreakingId = uuidParamSchema.safeParse(breakingId);
    if (!parsedBreakingId.success) {
      throw new AuthHttpError(
        400,
        "INVALID_ID",
        "Invalid breaking journal UUID.",
      );
    }
    const body = await parseJsonBody(request, purgeBodySchema);

    const service = createBreakingService({
      db: runtime.db,
      now: () => ctx.now,
    });
    const data = await service.executePurge(ctx, parsedId.data, {
      breakingId: parsedBreakingId.data,
      idempotencyKey: body.idempotencyKey,
    });
    return jsonSuccess(data, requestId, data.replay ? 200 : 201);
  });
}
