import { AuthHttpError, parseIfMatchVersion } from "@ibb/auth";
import { articleMetadataSchema, uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import {
  createPublicationService,
  publishIdentityFromContext,
} from "@/lib/publication-runtime";

const correctionBodySchema = z
  .object({
    baseRevisionId: z.string().uuid(),
    content: z.unknown(),
    metadata: articleMetadataSchema,
    authorProfileIds: z.array(z.string().uuid()).max(8).optional(),
    reason: z.string().trim().min(1).max(2000),
    noticeText: z.string().trim().min(1).max(2000),
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsedId = uuidParamSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid article UUID.");
    }
    const body = await parseJsonBody(request, correctionBodySchema);
    const expectedVersion = parseIfMatchVersion(request);

    const service = createPublicationService(runtime, ctx);
    const data = await service.requestCorrection(
      publishIdentityFromContext(ctx),
      parsedId.data,
      {
        expectedVersion,
        baseRevisionId: body.baseRevisionId,
        content: body.content,
        metadata: body.metadata,
        ...(body.authorProfileIds
          ? { authorProfileIds: body.authorProfileIds }
          : {}),
        reason: body.reason,
        noticeText: body.noticeText,
      },
    );
    return jsonSuccess(data, requestId, 201);
  });
}
