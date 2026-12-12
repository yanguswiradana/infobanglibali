import { classificationHttpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { parseUuid, taxonomyService } from "../../../_shared";

export async function GET(
  request: Request,
  context: { params: Promise<{ revisionId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { revisionId: rawRevisionId } = await context.params;
    const revisionId = parseUuid(rawRevisionId, "revision");
    const data = await taxonomyService(runtime).getRevisionClassification(
      ctx,
      revisionId,
    );
    return jsonSuccess(data, requestId, 200);
  });
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ revisionId: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { revisionId: rawRevisionId } = await context.params;
    const revisionId = parseUuid(rawRevisionId, "revision");
    const body = await parseJsonBody(request, classificationHttpSchema);
    const data = await taxonomyService(runtime).setRevisionClassification(
      ctx,
      revisionId,
      {
        ...(body.primaryCategoryId !== undefined
          ? { primaryCategoryId: body.primaryCategoryId }
          : {}),
        ...(body.secondaryCategoryIds !== undefined
          ? { secondaryCategoryIds: body.secondaryCategoryIds }
          : {}),
        ...(body.primaryRegionId !== undefined
          ? { primaryRegionId: body.primaryRegionId }
          : {}),
        ...(body.secondaryRegionIds !== undefined
          ? { secondaryRegionIds: body.secondaryRegionIds }
          : {}),
        ...(body.tagIds !== undefined ? { tagIds: body.tagIds } : {}),
      },
    );
    return jsonSuccess(data, requestId, 200);
  });
}
