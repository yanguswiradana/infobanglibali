import { AuthHttpError, parseIfMatchVersion } from "@ibb/auth";
import { accountPolicyChangeSchema, uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid user UUID.");
    }
    const expectedVersion = parseIfMatchVersion(request);
    const body = await parseJsonBody(request, accountPolicyChangeSchema);
    const data = await runtime.authService.proposeOrApplyAccountPolicyChange(
      ctx,
      {
        targetUserId: parsedId.data,
        accountTier: body.accountTier,
        switchEligible: body.switchEligible,
        homeGrantId: body.homeGrantId,
        ...(body.status ? { status: body.status } : {}),
        ...(body.grants ? { grants: body.grants } : {}),
        reason: body.reason,
        expectedVersion,
      },
    );
    return jsonSuccess(
      data,
      requestId,
      data.mode === "pending_approval" ? 202 : 200,
    );
  });
}
