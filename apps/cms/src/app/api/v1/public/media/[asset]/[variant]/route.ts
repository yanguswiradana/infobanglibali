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
 * M07 Lane F — public media variant gateway (contract §6).
 *
 * Bytes are only ever served for a `ready` variant referenced by a live,
 * non-withdrawn published payload, resolved server-side from
 * `published_media`. Invalid, unknown, unpublished, not-ready, withdrawn, and
 * checksum-mismatched variants all answer the same 404 — never 403/410, never
 * a distinction that leaks existence.
 *
 * S3/R2 endpoint injection point: storage comes from the same private server
 * module as the CMS media preview route (`@/lib/media-storage`,
 * `createMediaStorageFromEnv`/`getMediaStorage`). Only the `variants`
 * capability is read; R2 stays unauthorized for live traffic (S3Mock only) and
 * there is no direct bucket access from this route.
 */
const PUBLIC_MEDIA_CACHE_CONTROL = "public, max-age=31536000, immutable";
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
        "Cache-Control": "public, max-age=60",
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
      // Never serve bytes that do not match the bound checksum, especially not
      // under an immutable cache header.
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
        "Cache-Control": PUBLIC_MEDIA_CACHE_CONTROL,
        ETag: `"${resolved.checksum}"`,
        "X-Request-Id": requestId,
      },
    });
  });
}
