import { AuthHttpError, listMedia } from "@ibb/auth";
import { mediaListQuerySchema } from "@ibb/validation";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const raw: Record<string, string> = {};
    for (const [key, value] of new URL(request.url).searchParams) {
      if (!(key in raw)) raw[key] = value;
    }
    const parsed = mediaListQuerySchema.safeParse(raw);
    if (!parsed.success) {
      throw new AuthHttpError(422, "VALIDATION_ERROR", "Invalid media query.");
    }
    const data = await listMedia(runtime.db, ctx, parsed.data);
    return jsonSuccess(data, requestId);
  });
}
