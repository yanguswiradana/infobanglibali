import { AuthHttpError } from "@ibb/auth";
import { redirectHttpSchema, redirectQuerySchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { taxonomyService } from "../_shared";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const parsed = redirectQuerySchema.safeParse({
      oldPath: url.searchParams.get("oldPath") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(
        422,
        "INVALID_QUERY",
        "Redirect query is invalid.",
      );
    }
    const data = await taxonomyService(runtime).resolveRedirect(
      ctx,
      parsed.data.oldPath,
    );
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, redirectHttpSchema);
    const data = await taxonomyService(runtime).createRedirect(ctx, body);
    return jsonSuccess(data, requestId, 201);
  });
}
