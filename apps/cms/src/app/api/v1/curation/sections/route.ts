import { createLayoutApprovalService } from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const proposeSectionBodySchema = z.object({
  sectionKey: z.string().trim().min(1).max(64),
  sectionVersion: z.number().int().positive(),
  title: z.string().trim().min(1).max(120),
  querySpec: z.record(z.string(), z.unknown()).default({}),
  manualPicks: z.array(z.string().uuid()).max(50).default([]),
});

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const sectionKey = url.searchParams.get("sectionKey") ?? undefined;
    const data = await createLayoutApprovalService({
      db: runtime.db,
    }).listRevisions(ctx, sectionKey);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, proposeSectionBodySchema);
    const data = await createLayoutApprovalService({
      db: runtime.db,
    }).proposeRevision(ctx, body);
    return jsonSuccess(data, requestId, 201);
  });
}
