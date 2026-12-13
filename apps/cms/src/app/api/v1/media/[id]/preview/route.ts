import { AuthHttpError, getMediaPreview, mediaPreviewHeaders } from "@ibb/auth";
import { uuidParamSchema } from "@ibb/validation";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";
import { getMediaStorage } from "@/lib/media-storage";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id } = await context.params;
    const parsed = uuidParamSchema.safeParse(id);
    if (!parsed.success) {
      throw new AuthHttpError(400, "INVALID_ID", "Invalid media asset UUID.");
    }
    const preview = await getMediaPreview(
      runtime.db,
      ctx,
      getMediaStorage(),
      parsed.data,
    );
    return new NextResponse(new Uint8Array(preview.body), {
      status: 200,
      headers: {
        ...mediaPreviewHeaders(preview),
        // Draft preview is private studio state: never stored anywhere.
        "Cache-Control": "private, no-store",
        "X-Request-Id": requestId,
      },
    });
  });
}
