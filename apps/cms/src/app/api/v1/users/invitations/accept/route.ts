import { acceptInvitationSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const body = await parseJsonBody(request, acceptInvitationSchema);
    const data = await runtime.authService.acceptInvitation({
      token: body.token,
      password: body.password,
      ...(body.name ? { name: body.name } : {}),
      requestId,
    });
    return jsonSuccess(data, requestId, 201);
  });
}
