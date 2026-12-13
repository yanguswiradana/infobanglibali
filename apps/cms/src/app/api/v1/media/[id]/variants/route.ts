import { AuthHttpError, listMediaVariants } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

function parseId(id: string): string {
  const parsed = uuidParamSchema.safeParse(id);
  if (!parsed.success) {
    throw new AuthHttpError(400, "INVALID_ID", "Invalid media asset UUID.");
  }
  return parsed.data;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const data = await listMediaVariants(runtime.db, ctx, parseId(id));
    return jsonSuccess(data, requestId);
  });
}
