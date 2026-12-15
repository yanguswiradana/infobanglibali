import { createOpsSettingsService } from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const settingSchema = z.object({
  key: z.string().trim().min(1).max(80),
  value: z.union([z.string().max(240), z.boolean()]),
});

export async function PUT(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, settingSchema);
    const data = await createOpsSettingsService({ db: runtime.db }).setSetting(
      ctx,
      body.key,
      body.value,
    );
    return jsonSuccess(data, requestId, 200);
  });
}
