import { AuthHttpError, createSchedule, listSchedules } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const createScheduleHttpSchema = z
  .object({
    revisionId: z.string().uuid(),
    runAt: z.string().datetime({ offset: true }),
  })
  .strict();

async function parsedArticleId(context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const parsed = uuidParamSchema.safeParse(id);
  if (!parsed.success) {
    throw new AuthHttpError(400, "INVALID_ID", "Invalid article UUID.");
  }
  return parsed.data;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const articleId = await parsedArticleId(context);
    const data = await listSchedules(runtime.db, ctx, articleId);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const articleId = await parsedArticleId(context);
    const idempotencyKey = request.headers.get("idempotency-key")?.trim();
    if (!idempotencyKey) {
      throw new AuthHttpError(
        400,
        "IDEMPOTENCY_KEY_REQUIRED",
        "Idempotency-Key header is required to schedule publication.",
      );
    }
    const body = await parseJsonBody(request, createScheduleHttpSchema);
    const result = await createSchedule(runtime.db, ctx, articleId, {
      revisionId: body.revisionId,
      runAt: new Date(body.runAt),
      idempotencyKey,
    });
    return jsonSuccess(result, requestId, result.replayed ? 200 : 201);
  });
}
