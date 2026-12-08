import { AuthHttpError } from "@ibb/auth";
import { approveAuthzChangeSchema, uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; changeId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id, changeId } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    const parsedChangeId = uuidParamSchema.safeParse(changeId);
    if (!parsedId.success || !parsedChangeId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid UUID parameter.");
    }
    const body = await parseJsonBody(request, approveAuthzChangeSchema);
    const data = await runtime.authService.approveAuthorizationChange(ctx, {
      targetUserId: parsedId.data,
      changeId: parsedChangeId.data,
      proposalHash: body.proposalHash,
      decision: body.decision,
      ...(body.reason ? { reason: body.reason } : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
