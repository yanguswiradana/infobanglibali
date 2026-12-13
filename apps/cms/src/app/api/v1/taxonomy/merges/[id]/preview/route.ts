import { jsonSuccess, withCmsRoute } from "@/lib/http";
import { mapMergeProposal, parseUuid, taxonomyService } from "../../../_shared";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id: rawId } = await context.params;
    const id = parseUuid(rawId, "merge proposal");
    const data = await taxonomyService(runtime).getMergeProposal(ctx, id);
    return jsonSuccess(mapMergeProposal(data), requestId, 200);
  });
}
