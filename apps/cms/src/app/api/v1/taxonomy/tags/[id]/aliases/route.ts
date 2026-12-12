import { AuthHttpError } from "@ibb/auth";
import {
  aliasQuerySchema,
  tagAliasCreateHttpSchema,
} from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { parseUuid, taxonomyService } from "../../../_shared";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id: rawId } = await context.params;
    const tagId = parseUuid(rawId, "tag");
    const data = await taxonomyService(runtime).listTagAliases(ctx, tagId);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id: rawId } = await context.params;
    const tagId = parseUuid(rawId, "tag");
    const body = await parseJsonBody(request, tagAliasCreateHttpSchema);
    const data = await taxonomyService(runtime).createTagAlias(ctx, {
      namespace: body.namespace,
      alias: body.alias,
      tagId,
    });
    return jsonSuccess(data, requestId, 201);
  });
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id: rawId } = await context.params;
    const tagId = parseUuid(rawId, "tag");
    const url = new URL(request.url);
    const parsed = aliasQuerySchema.safeParse({
      namespace: url.searchParams.get("namespace") ?? undefined,
      alias: url.searchParams.get("alias") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "Alias query is invalid.");
    }
    const data = await taxonomyService(runtime).deleteTagAlias(ctx, tagId, {
      namespace: parsed.data.namespace,
      alias: parsed.data.alias,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
