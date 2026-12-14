import { searchPublishedArticles } from "@ibb/auth";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const url = new URL(request.url);
    const q = url.searchParams.get("q") ?? "";
    const categorySlug = url.searchParams.get("category") ?? null;
    const regionSlug = url.searchParams.get("region") ?? null;
    const sort =
      url.searchParams.get("sort") === "latest" ? "latest" : "relevance";
    const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
    const limit = Number.parseInt(url.searchParams.get("limit") ?? "10", 10);
    const clientKey =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "local-search";

    const result = await searchPublishedArticles(
      runtime.publicDb,
      {
        q,
        categorySlug,
        regionSlug,
        sort,
        page: Number.isFinite(page) ? page : 1,
        limit: Number.isFinite(limit) ? limit : 10,
      },
      clientKey,
    );

    return NextResponse.json(
      { data: result, meta: { requestId } },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex, follow",
          "X-Content-Type-Options": "nosniff",
          "X-Request-Id": requestId,
        },
      },
    );
  });
}
