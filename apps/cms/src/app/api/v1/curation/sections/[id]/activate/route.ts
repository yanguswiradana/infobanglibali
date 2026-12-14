import { AuthHttpError, createLayoutApprovalService } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

const activateBodySchema = z.object({
  expectedLayoutDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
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
      throw new AuthHttpError(
        400,
        "INVALID_ID",
        "Invalid layout approval UUID.",
      );
    }

    const rawBody = await request.text();
    let expectedLayoutDigest: string | undefined;
    if (rawBody.trim().length > 0) {
      let json: unknown;
      try {
        json = JSON.parse(rawBody);
      } catch {
        throw new AuthHttpError(
          400,
          "INVALID_JSON",
          "Request body must be valid JSON.",
        );
      }
      const parsedBody = activateBodySchema.safeParse(json);
      if (!parsedBody.success) {
        throw new AuthHttpError(
          422,
          "INVALID_BODY",
          "expectedLayoutDigest must be a 64-character hex digest.",
        );
      }
      expectedLayoutDigest = parsedBody.data.expectedLayoutDigest;
    }

    const data = await createLayoutApprovalService({
      db: runtime.db,
    }).activateRevision(ctx, parsedId.data, expectedLayoutDigest);
    return jsonSuccess(data, requestId, 200);
  });
}
