import { resolveSectionFeed } from "@ibb/auth";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

/**
 * M07 Lane F — public section feed (F03).
 *
 * Assembles the servable feed for one homepage section: manual picks and/or
 * taxonomy matches per the desk's curation mode, filtered to live,
 * non-withdrawn projection rows whose stored digest verifies and whose
 * bound section matches. Tampered rows are excluded (and reported as
 * redacted incidents); unapproved revisions are never in the projection.
 *
 * Roles: section/articles read EXCLUSIVELY as portal_reader; exactly one
 * narrow private lookup (curation queue mode) runs as cms_runtime inside
 * the resolver. Containment (F04): no-store everywhere.
 */
export const dynamic = "force-dynamic";

const SECTION_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SECTION_KEY_MAX_LENGTH = 120;

function feedJson(
  body: unknown,
  status: number,
  requestId: string,
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Request-Id": requestId,
    },
  });
}

function notFound(requestId: string): NextResponse {
  return feedJson(
    {
      error: { code: "NOT_FOUND", message: "Section not found." },
      meta: { requestId },
    },
    404,
    requestId,
  );
}

export async function GET(
  request: Request,
  context: { params: Promise<{ key: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const { key } = await context.params;
    const candidate = key.trim();
    if (
      candidate.length === 0 ||
      candidate.length > SECTION_KEY_MAX_LENGTH ||
      !SECTION_KEY_PATTERN.test(candidate)
    ) {
      return notFound(requestId);
    }
    const url = new URL(request.url);
    const limitParam = url.searchParams.get("limit");
    const cursorPublishedAt = url.searchParams.get("cursorPublishedAt");
    const cursorArticleId = url.searchParams.get("cursorArticleId");
    const parsedLimit =
      limitParam !== null ? Number.parseInt(limitParam, 10) : undefined;
    const cursor =
      cursorPublishedAt && cursorArticleId
        ? { publishedAt: cursorPublishedAt, articleId: cursorArticleId }
        : null;
    const feed = await resolveSectionFeed(
      runtime.publicDb,
      runtime.db,
      candidate,
      {
        cursor,
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit)
          ? { limit: parsedLimit }
          : {}),
      },
    );
    if (!feed) return notFound(requestId);
    return feedJson({ data: { feed }, meta: { requestId } }, 200, requestId);
  });
}
