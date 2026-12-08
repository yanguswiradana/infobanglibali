import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const data = await runtime.authService.getMe(ctx);
    return jsonSuccess(data, requestId, 200);
  });
}
