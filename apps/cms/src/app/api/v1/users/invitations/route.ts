import { createInvitationSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, createInvitationSchema);
    const data = await runtime.authService.createInvitation(ctx, body);
    return jsonSuccess(data, requestId, data.approvalRequired ? 202 : 201);
  });
}
