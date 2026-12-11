import {
  AuthHttpError,
  cancelSchedule,
  parseIfMatchVersion,
  retrySchedule,
} from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const cancelScheduleHttpSchema = z
  .object({ reason: z.string().trim().min(1).max(500) })
  .strict();

async function parsedParams(context: {
  params: Promise<{ id: string; scheduleId: string }>;
}) {
  const { id, scheduleId } = await context.params;
  const parsedArticle = uuidParamSchema.safeParse(id);
  const parsedSchedule = uuidParamSchema.safeParse(scheduleId);
  if (!parsedArticle.success || !parsedSchedule.success) {
    throw new AuthHttpError(
      400,
      "INVALID_ID",
      "Invalid article or schedule UUID.",
    );
  }
  return { articleId: parsedArticle.data, scheduleId: parsedSchedule.data };
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; scheduleId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { articleId, scheduleId } = await parsedParams(context);
    const expectedVersion = parseIfMatchVersion(request);
    const body = await parseJsonBody(request, cancelScheduleHttpSchema);
    const data = await cancelSchedule(runtime.db, ctx, articleId, scheduleId, {
      reason: body.reason,
      expectedVersion,
    });
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; scheduleId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { articleId, scheduleId } = await parsedParams(context);
    // Retry has no client-supplied payload; the full cascade is revalidated.
    const data = await retrySchedule(runtime.db, ctx, articleId, scheduleId);
    return jsonSuccess(data, requestId, 200);
  });
}
