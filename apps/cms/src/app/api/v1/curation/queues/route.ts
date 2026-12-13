import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { curationService } from "../_shared";

const saveQueueBodySchema = z.object({
  deskScopeKey: z.string().trim().min(1).max(120),
  mode: z.string(),
  expectedVersion: z.number().int().positive().optional(),
});

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const deskScopeKey = url.searchParams.get("deskScopeKey") ?? undefined;
    const data = await curationService(runtime).listQueues(ctx, deskScopeKey);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, saveQueueBodySchema);
    const data = await curationService(runtime).saveQueue(ctx, {
      deskScopeKey: body.deskScopeKey,
      mode: body.mode,
      ...(body.expectedVersion !== undefined
        ? { expectedVersion: body.expectedVersion }
        : {}),
    });
    return jsonSuccess(data, requestId, 201);
  });
}
