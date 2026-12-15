import { getActiveAdSlot } from "@ibb/auth";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ slotKey: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const { slotKey } = await context.params;
    const slot = await getActiveAdSlot(runtime.publicDb, slotKey.trim());
    return NextResponse.json(
      { data: { slot }, meta: { requestId } },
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
