import {
  AuthHttpError,
  getActiveAdSlot,
  recordAdAggregateEvent,
} from "@ibb/auth";
import { z } from "zod";
import {
  jsonSuccess,
  parseJsonBody,
  requireAnalyticsDb,
  withCmsRoute,
} from "@/lib/http";

const adEventSchema = z.object({
  eventKind: z.enum(["impression", "click"]),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ slotKey: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const { slotKey } = await context.params;
    const body = await parseJsonBody(request, adEventSchema);
    const slot = await getActiveAdSlot(runtime.publicDb, slotKey);
    if (!slot || typeof slot.campaign_id !== "string") {
      throw new AuthHttpError(
        404,
        "AD_SLOT_NOT_ACTIVE",
        "No active ad campaign for this slot.",
      );
    }
    const analyticsDb = requireAnalyticsDb(runtime);
    await recordAdAggregateEvent(analyticsDb, slot.campaign_id, body.eventKind);
    return jsonSuccess(
      { slotKey, campaignId: slot.campaign_id, recorded: true },
      requestId,
      202,
    );
  });
}
