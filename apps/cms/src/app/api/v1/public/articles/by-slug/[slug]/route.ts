import { resolvePublicArticleBySlug } from "@ibb/auth";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const { slug } = await context.params;
    const resolved = await resolvePublicArticleBySlug(runtime.publicDb, slug);
    if (!resolved) {
      return NextResponse.json(
        {
          error: { code: "NOT_FOUND", message: "Article not found." },
          meta: { requestId },
        },
        {
          status: 404,
          headers: {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Request-Id": requestId,
          },
        },
      );
    }
    return NextResponse.json(
      { data: resolved, meta: { requestId } },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Request-Id": requestId,
        },
      },
    );
  });
}
