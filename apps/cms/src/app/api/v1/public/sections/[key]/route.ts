import { resolvePublishedSection } from "@ibb/auth";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

/**
 * M07 Lane F — public fixed-shell section read.
 *
 * Keys are the registry slugs created by Lane B (`^[a-z0-9]+(-[a-z0-9]+)*$`,
 * max 120). Anything else, or a missing row, is the same 404. Cached publicly
 * for 60s; activation/purge belongs to Lane E.
 */
const PUBLIC_CACHE_CONTROL = "public, max-age=60";
const SECTION_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SECTION_KEY_MAX_LENGTH = 120;

function publicJson(
  body: unknown,
  status: number,
  requestId: string,
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": PUBLIC_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
      "X-Request-Id": requestId,
    },
  });
}

function notFound(requestId: string): NextResponse {
  return publicJson(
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
    const section = await resolvePublishedSection(runtime.db, candidate);
    if (!section) return notFound(requestId);
    return publicJson(section, 200, requestId);
  });
}
