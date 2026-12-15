import { createAdvertisingService } from "@ibb/auth";
import { z } from "zod";
import {
  assertCmsWritable,
  jsonSuccess,
  parseJsonBody,
  withCmsRoute,
} from "@/lib/http";

const advertiserSchema = z.object({
  name: z.string().trim().min(2).max(120),
  contactInfo: z.string().trim().min(3).max(200).optional(),
  contactEmail: z.string().trim().email().max(160).optional(),
});

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    await assertCmsWritable(runtime.db);
    const body = await parseJsonBody(request, advertiserSchema);
    const data = await createAdvertisingService({
      db: runtime.db,
    }).createAdvertiser(ctx, {
      name: body.name,
      contactInfo: body.contactInfo ?? body.contactEmail ?? "",
    });
    return jsonSuccess(data, requestId, 201);
  });
}
