import { AuthHttpError, createCaseManagementService } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const updateComplaintSchema = z.object({
  draftResponse: z.string().trim().min(1).max(4000).optional(),
  status: z.enum(["draft_response", "resolved", "archived"]).optional(),
  legalHold: z.boolean().optional(),
  retentionUntil: z.string().datetime().nullable().optional(),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid complaint UUID.");
    }
    const data = await createCaseManagementService({
      db: runtime.db,
    }).readComplaint(ctx, parsedId.data);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid complaint UUID.");
    }
    const body = await parseJsonBody(request, updateComplaintSchema);
    const data = await createCaseManagementService({
      db: runtime.db,
    }).updateComplaint(ctx, parsedId.data, {
      ...(body.draftResponse !== undefined
        ? { draftResponse: body.draftResponse }
        : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.legalHold !== undefined ? { legalHold: body.legalHold } : {}),
      ...(body.retentionUntil !== undefined
        ? { retentionUntil: body.retentionUntil }
        : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
