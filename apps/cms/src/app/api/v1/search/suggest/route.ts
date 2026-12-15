import { suggestSearchTerms } from "@ibb/auth";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const url = new URL(request.url);
    const q = url.searchParams.get("q") ?? "";
    const clientKey =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "local-suggest";
    const suggestions = await suggestSearchTerms(
      runtime.publicDb,
      q,
      clientKey,
    );
    return NextResponse.json(
      { data: { suggestions }, meta: { requestId } },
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
