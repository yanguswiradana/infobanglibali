import { AuthHttpError } from "@ibb/auth";
import { confirmAdminInvitationSchema, uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(
  request: Request,
  context: { params: Promise<{ invitationId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { invitationId } = await context.params;
    const parsedId = uuidParamSchema.safeParse(invitationId);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid invitation UUID.");
    }
    const body = await parseJsonBody(request, confirmAdminInvitationSchema);
    const data = await runtime.authService.confirmAdminInvitation(ctx, {
      invitationId: parsedId.data,
      proposalHash: body.proposalHash,
      decision: body.decision,
      ...(body.reason ? { reason: body.reason } : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
