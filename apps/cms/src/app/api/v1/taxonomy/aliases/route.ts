import { AuthHttpError } from "@ibb/auth";
import { aliasQuerySchema, tagAliasHttpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { taxonomyService } from "../_shared";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const parsed = aliasQuerySchema.safeParse({
      namespace: url.searchParams.get("namespace") ?? undefined,
      alias: url.searchParams.get("alias") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "Alias query is invalid.");
    }
    const data = await taxonomyService(runtime).resolveTagAlias(
      ctx,
      parsed.data.namespace,
      parsed.data.alias,
    );
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, tagAliasHttpSchema);
    const data = await taxonomyService(runtime).createTagAlias(ctx, body);
    return jsonSuccess(data, requestId, 201);
  });
}
