import { createLayoutApprovalService } from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const activateBodySchema = z
  .object({
    expectedLayoutDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .default({});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const body = await parseJsonBody(request, activateBodySchema).catch(() => ({
      expectedLayoutDigest: undefined,
    }));
    const data = await createLayoutApprovalService({
      db: runtime.db,
    }).activateRevision(ctx, id, body.expectedLayoutDigest);
    return jsonSuccess(data, requestId, 200);
  });
}
