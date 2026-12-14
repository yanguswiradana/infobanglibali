import { AuthHttpError, createPreviewGrantService } from "@ibb/auth";
import { articleRevisions } from "@ibb/db";
import { uuidParamSchema } from "@ibb/validation";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const redeemBodySchema = z.object({
  token: z.string().trim().min(16).max(256),
  expectedRevisionId: z.string().uuid().optional(),
  expectedSealedDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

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

    const body = await parseJsonBody(request, redeemBodySchema);
    const redeemed = await createPreviewGrantService({
      db: runtime.db,
    }).redeemGrant(body.token);

    const [rev] = await runtime.db
      .select({
        id: articleRevisions.id,
        articleId: articleRevisions.articleId,
        revisionNo: articleRevisions.revisionNo,
        sealedDigest: articleRevisions.sealedDigest,
      })
      .from(articleRevisions)
      .where(eq(articleRevisions.id, redeemed.revisionId))
      .limit(1);

    if (!rev || rev.articleId !== parsedId.data) {
      throw new AuthHttpError(
        410,
        "PREVIEW_REVOKED",
        "Preview grant does not match this article.",
      );
    }
    if (
      body.expectedRevisionId !== undefined &&
      body.expectedRevisionId !== rev.id
    ) {
      throw new AuthHttpError(
        410,
        "PREVIEW_REVOKED",
        "Preview grant does not match the expected revision.",
      );
    }
    if (
      body.expectedSealedDigest !== undefined &&
      body.expectedSealedDigest !== rev.sealedDigest
    ) {
      throw new AuthHttpError(
        410,
        "PREVIEW_REVOKED",
        "Preview grant does not match the expected sealed digest.",
      );
    }

    const data = await runtime.authService.getPreview(
      ctx,
      parsedId.data,
      rev.revisionNo,
    );
    return jsonSuccess(data, requestId, 200, {
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex, nofollow",
    });
  });
}
