import { createAdvertisingService } from "@ibb/auth";
import { z } from "zod";
import {
  assertCmsWritable,
  jsonSuccess,
  parseJsonBody,
  withCmsRoute,
} from "@/lib/http";

const campaignSchema = z.object({
  advertiserId: z.string().uuid(),
  slotKey: z.enum([
    "header-banner",
    "sidebar-top",
    "in-article",
    "footer-banner",
  ]),
  title: z.string().trim().min(2).max(140),
  destinationUrl: z.string().trim().min(8).max(500),
  mediaRef: z.string().trim().min(10).max(200),
  disclosureLabel: z.string().trim().min(2).max(40).optional(),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
});

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    await assertCmsWritable(runtime.db);
    const body = await parseJsonBody(request, campaignSchema);
    const data = await createAdvertisingService({
      db: runtime.db,
    }).createCampaign(ctx, {
      advertiserId: body.advertiserId,
      slotKey: body.slotKey,
      title: body.title,
      destinationUrl: body.destinationUrl,
      mediaRef: body.mediaRef,
      ...(body.disclosureLabel !== undefined
        ? { disclosureLabel: body.disclosureLabel }
        : {}),
      startsAt: body.startsAt,
      endsAt: body.endsAt,
    });
    return jsonSuccess(data, requestId, 201);
  });
}
