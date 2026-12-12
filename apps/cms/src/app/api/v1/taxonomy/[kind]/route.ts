import { AuthHttpError } from "@ibb/auth";
import {
  createCategoryHttpSchema,
  createRegionHttpSchema,
  createTagHttpSchema,
  taxonomyListQuerySchema,
} from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import {
  parseTaxonomyKind,
  taxonomyService,
} from "../_shared";

export async function GET(
  request: Request,
  context: { params: Promise<{ kind: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { kind: rawKind } = await context.params;
    const kind = parseTaxonomyKind(rawKind);
    const url = new URL(request.url);
    const parsed = taxonomyListQuerySchema.safeParse({
      state: url.searchParams.get("state") ?? undefined,
      parentId: url.searchParams.get("parentId") ?? undefined,
      rootOnly: url.searchParams.get("rootOnly") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "List query is invalid.");
    }
    if (kind === "tag" && (parsed.data.parentId || parsed.data.rootOnly)) {
      throw new AuthHttpError(
        422,
        "INVALID_QUERY",
        "Tags do not have a parent hierarchy.",
      );
    }
    const data = await taxonomyService(runtime).listTerms(ctx, kind, {
      state: parsed.data.state,
      ...(parsed.data.rootOnly
        ? { parentId: null }
        : parsed.data.parentId
          ? { parentId: parsed.data.parentId }
          : {}),
      limit: parsed.data.limit,
      cursor: parsed.data.cursor ?? null,
    });
    const plural = ["categories", "regions", "tags"].includes(rawKind);
    return jsonSuccess(plural ? data.items : data, requestId, 200);
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ kind: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { kind: rawKind } = await context.params;
    const kind = parseTaxonomyKind(rawKind);
    const service = taxonomyService(runtime);
    if (kind === "category") {
      const body = await parseJsonBody(request, createCategoryHttpSchema);
      const data = await service.createCategory(ctx, {
        slug: body.slug,
        name: body.name,
        ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
      });
      return jsonSuccess(data, requestId, 201);
    }
    if (kind === "region") {
      const body = await parseJsonBody(request, createRegionHttpSchema);
      const data = await service.createRegion(ctx, {
        slug: body.slug,
        name: body.name,
        adminCode: body.adminCode,
        ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
      });
      return jsonSuccess(data, requestId, 201);
    }
    const body = await parseJsonBody(request, createTagHttpSchema);
    const data = await service.createTag(ctx, body);
    return jsonSuccess(data, requestId, 201);
  });
}
