import { proposeMergeHttpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { taxonomyService } from "../_shared";

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, proposeMergeHttpSchema);
    const data = await taxonomyService(runtime).proposeMerge(ctx, body);
    return jsonSuccess(data, requestId, 201);
  });
}
