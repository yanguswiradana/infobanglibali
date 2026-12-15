import { AuthHttpError, createCaseManagementService } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const updatePrivacySchema = z.object({
  status: z.enum(["in_review", "approved", "rejected", "completed"]).optional(),
  resolutionNote: z.string().trim().min(1).max(2000).optional(),
  legalHold: z.boolean().optional(),
  retentionUntil: z.string().datetime().nullable().optional(),
});

export async function PATCH(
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
        "Invalid privacy request UUID.",
      );
    }
    const body = await parseJsonBody(request, updatePrivacySchema);
    const data = await createCaseManagementService({
      db: runtime.db,
    }).handlePrivacyRequest(ctx, parsedId.data, {
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.resolutionNote !== undefined
        ? { resolutionNote: body.resolutionNote }
        : {}),
      ...(body.legalHold !== undefined ? { legalHold: body.legalHold } : {}),
      ...(body.retentionUntil !== undefined
        ? { retentionUntil: body.retentionUntil }
        : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
