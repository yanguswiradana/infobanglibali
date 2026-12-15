import { AuthHttpError, createAdvertisingService } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import {
  assertCmsWritable,
  jsonSuccess,
  parseJsonBody,
  withCmsRoute,
} from "@/lib/http";

const approveSchema = z.object({
  kind: z.enum(["commercial", "editorial"]),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    await assertCmsWritable(runtime.db);
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid campaign UUID.");
    }
    const body = await parseJsonBody(request, approveSchema);
    const svc = createAdvertisingService({ db: runtime.db });
    const data =
      body.kind === "commercial"
        ? await svc.approveCommercial(ctx, parsedId.data)
        : await svc.approveEditorialSafety(ctx, parsedId.data);
    return jsonSuccess(data, requestId, 200);
  });
}
