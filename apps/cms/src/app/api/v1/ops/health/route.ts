import { getRedactedIntegrationHealth } from "@ibb/auth";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    await requireAuth();
    const health = await getRedactedIntegrationHealth({
      cmsDb: runtime.db,
      publicDb: runtime.publicDb,
    });
    return jsonSuccess(health, requestId, health.ok ? 200 : 503);
  });
}
