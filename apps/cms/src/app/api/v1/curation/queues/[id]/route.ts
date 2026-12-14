import { AuthHttpError } from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { curationService, parseIfMatch, parseUuid } from "../../_shared";

const updateQueueBodySchema = z.object({
  mode: z.string().optional(),
  expectedVersion: z.number().int().positive(),
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id: rawId } = await context.params;
    const id = parseUuid(rawId, "queue");
    const expectedVersion = parseIfMatch(request);
    const body = await parseJsonBody(request, updateQueueBodySchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const data = await curationService(runtime).updateQueue(ctx, {
      id,
      expectedVersion,
      ...(body.mode !== undefined ? { mode: body.mode } : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
