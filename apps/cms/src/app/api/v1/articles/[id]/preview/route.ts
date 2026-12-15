import { AuthHttpError, createPreviewGrantService } from "@ibb/auth";
import { articleRevisions } from "@ibb/db";
import { previewQuerySchema, uuidParamSchema } from "@ibb/validation";
import { eq } from "drizzle-orm";
import { jsonSuccess, withCmsRoute } from "@/lib/http";

export async function GET(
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
    const url = new URL(request.url);
    const parsed = previewQuerySchema.safeParse({
      revision: url.searchParams.get("revision") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(
        422,
        "INVALID_QUERY",
        "Preview query is invalid.",
      );
    }

    const previewToken = request.headers.get("x-preview-token")?.trim();
    let revisionNo = parsed.data.revision;
    if (previewToken) {
      const redeemed = await createPreviewGrantService({
        db: runtime.db,
      }).redeemGrant(previewToken);
      const [rev] = await runtime.db
        .select({
          articleId: articleRevisions.articleId,
          revisionNo: articleRevisions.revisionNo,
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
      if (revisionNo !== undefined && revisionNo !== rev.revisionNo) {
        throw new AuthHttpError(
          410,
          "PREVIEW_REVOKED",
          "Preview grant does not match the requested revision.",
        );
      }
      revisionNo = rev.revisionNo;
    }

    const data = await runtime.authService.getPreview(
      ctx,
      parsedId.data,
      revisionNo,
    );
    return jsonSuccess(data, requestId, 200, {
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex, nofollow",
    });
  });
}
