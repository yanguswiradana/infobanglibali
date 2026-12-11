import { AuthHttpError } from "@ibb/auth";
import { diffQuerySchema, uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid article UUID.");
    }
    const url = new URL(request.url);
    const parsed = diffQuerySchema.safeParse({
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "Diff query is invalid.");
    }
    const data = await runtime.authService.diffRevisions(
      ctx,
      parsedId.data,
      parsed.data.from,
      parsed.data.to,
    );
    return jsonSuccess(data, requestId, 200);
  });
}
