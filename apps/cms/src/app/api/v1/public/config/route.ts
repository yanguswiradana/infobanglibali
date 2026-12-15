import { getPublicSiteConfig } from "@ibb/auth";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const config = await getPublicSiteConfig(runtime.publicDb);
    return NextResponse.json(
      { data: { config }, meta: { requestId } },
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
