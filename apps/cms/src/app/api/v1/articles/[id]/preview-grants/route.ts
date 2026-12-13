import { AuthHttpError, createPreviewGrantService } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const issuePreviewGrantBodySchema = z.object({
  revisionId: z.string().uuid(),
  ttlMinutes: z.number().int().min(1).max(15).optional(),
});

const revokePreviewGrantsBodySchema = z.object({
  revisionId: z.string().uuid(),
});

async function parsedArticleId(context: {
  params: Promise<{ id: string }>;
}): Promise<string> {
  const { id } = await context.params;
  const parsedId = uuidParamSchema.safeParse(id);
  if (!parsedId.success) {
    throw new AuthHttpError(400, "INVALID_ID", "Invalid article UUID.");
  }
  return parsedId.data;
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const articleId = await parsedArticleId(context);
    const body = await parseJsonBody(request, issuePreviewGrantBodySchema);
    const data = await createPreviewGrantService({ db: runtime.db }).issueGrant(
      ctx,
      body.revisionId,
      body.ttlMinutes,
      { articleId },
    );
    // The clear token is returned exactly once; never cached or indexed.
    return jsonSuccess(
      { token: data.token, expiresAt: data.expiresAt.toISOString() },
      requestId,
      201,
      { "X-Robots-Tag": "noindex, nofollow" },
    );
  });
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const articleId = await parsedArticleId(context);
    const body = await parseJsonBody(request, revokePreviewGrantsBodySchema);
    const data = await createPreviewGrantService({
      db: runtime.db,
    }).revokeGrantsForArticle(ctx, articleId, body.revisionId);
    return jsonSuccess(
      { revisionId: body.revisionId, revokedCount: data.revokedCount },
      requestId,
      200,
      { "X-Robots-Tag": "noindex, nofollow" },
    );
  });
}
