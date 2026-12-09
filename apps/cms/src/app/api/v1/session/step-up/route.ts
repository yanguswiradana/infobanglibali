import { stepUpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const body = await parseJsonBody(request, stepUpSchema);
    const data = await runtime.authService.verifyStepUpMfa(
      request.headers,
      {
        ...(body.code ? { code: body.code } : {}),
        ...(body.backupCode ? { backupCode: body.backupCode } : {}),
      },
      requestId,
    );
    return jsonSuccess(data, requestId, 200);
  });
}
