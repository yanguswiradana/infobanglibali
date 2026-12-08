import { resolveTrustedClientIp } from "@ibb/auth";
import { switchActiveRoleSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, switchActiveRoleSchema);
    const result = await runtime.authService.switchActiveRole(ctx, {
      grantId: body.grantId,
      ipAddress: resolveTrustedClientIp(
        request.headers,
        runtime.trustProxyHeaders,
      ),
      userAgent: request.headers.get("user-agent"),
    });
    return jsonSuccess(
      {
        newSessionId: result.newSessionId,
        activeGrant: result.activeGrant,
        authzEpoch: result.authzEpoch,
      },
      requestId,
      200,
      { "Set-Cookie": result.setCookieHeader },
    );
  });
}
