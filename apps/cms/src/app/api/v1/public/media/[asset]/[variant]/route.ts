import {
  mediaPreviewHeaders,
  resolvePublishedVariant,
  verifyVariantChecksum,
} from "@ibb/auth";
import { MEDIA_LIMITS, uuidParamSchema } from "@ibb/validation";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";
import { getMediaStorage } from "@/lib/media-storage";

/**
 * M07 Lane F — public variant gateway (contract §6).
 *
 * Containment (F04): no-store on bytes AND on 404s. The checksum-bound ETag
 * stays as a content identity for logging/debugging, but no cache — shared
 * or private — may retain bytes: purged media must 404 on the next request,
 * and no CDN or live R2 sits in front of this route (S3Mock only).
 *
 * Role note (F03): this is the ONE public route that keeps the scoped
 * cms_runtime identity, because eligibility requires the single private
 * `media_variants` readiness lookup. Article-side integrity (withdrawal +
 * payload digest) is enforced inside the resolver before any byte is read.
 */
export const dynamic = "force-dynamic";

const NO_STORE = "no-store";
const EXTENSION_BY_MIME: ReadonlyMap<string, string> = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

function notFound(requestId: string): NextResponse {
  return NextResponse.json(
    {
      error: { code: "NOT_FOUND", message: "Media not found." },
      meta: { requestId },
    },
    {
      status: 404,
      headers: {
        "Cache-Control": NO_STORE,
        "X-Content-Type-Options": "nosniff",
        "X-Request-Id": requestId,
      },
    },
  );
}

export async function GET(
  request: Request,
  context: { params: Promise<{ asset: string; variant: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const { asset, variant } = await context.params;
    const assetParsed = uuidParamSchema.safeParse(asset);
    const variantParsed = uuidParamSchema.safeParse(variant);
    if (!assetParsed.success || !variantParsed.success) {
      return notFound(requestId);
    }
    const resolved = await resolvePublishedVariant(
      runtime.db,
      assetParsed.data,
      variantParsed.data,
    );
    if (!resolved) return notFound(requestId);

    let object: { body: Uint8Array; byteSize: number };
    try {
      object = await getMediaStorage().getObject({
        capability: "variants",
        key: resolved.storageKey,
        maxBytes: MEDIA_LIMITS.maxVariantBytes,
      });
    } catch {
      // Missing/unreadable variant object is indistinguishable from absent.
      return notFound(requestId);
    }
    if (!verifyVariantChecksum(object.body, resolved.checksum)) {
      // Never serve bytes that do not match the bound checksum.
      return notFound(requestId);
    }

    const extension = EXTENSION_BY_MIME.get(resolved.mime) ?? "bin";
    // The variant id is the cache identity, never a client-supplied filename.
    const fileName = `${variantParsed.data}.${extension}`;
    return new NextResponse(new Uint8Array(object.body), {
      status: 200,
      headers: {
        ...mediaPreviewHeaders({
          contentType: resolved.mime,
          fileName,
        }),
        "Cache-Control": NO_STORE,
        ETag: `"${resolved.checksum}"`,
        "X-Request-Id": requestId,
      },
    });
  });
}
