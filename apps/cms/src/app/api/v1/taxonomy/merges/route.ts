import { proposeMergeHttpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { mapMergeProposal, taxonomyService } from "../_shared";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const data = await taxonomyService(runtime).listMergeProposals(ctx);
    return jsonSuccess(data.map(mapMergeProposal), requestId, 200);
  });
}

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, proposeMergeHttpSchema);
    const data = await taxonomyService(runtime).proposeMerge(ctx, body);
    return jsonSuccess(mapMergeProposal(data), requestId, 201);
  });
}
