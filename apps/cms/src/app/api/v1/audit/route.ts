import { AuthHttpError } from "@ibb/auth";
import { auditQuerySchema } from "@ibb/validation";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const parsed = auditQuerySchema.safeParse({
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "VALIDATION_ERROR", "Invalid audit query.");
    }
    const data = await runtime.authService.listAuditEvents(ctx, {
      limit: parsed.data.limit,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
