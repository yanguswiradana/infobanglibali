import { AuthHttpError, acknowledgeAndRestoreMonitorAlert } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const resolveAlertSchema = z.object({
  restoredRevisionId: z.string().uuid(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid alert UUID.");
    }
    const body = await parseJsonBody(request, resolveAlertSchema);
    const data = await acknowledgeAndRestoreMonitorAlert(runtime.db, ctx, {
      alertId: parsedId.data,
      restoredRevisionId: body.restoredRevisionId,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
