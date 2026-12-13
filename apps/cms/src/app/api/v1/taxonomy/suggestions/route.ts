import { AuthHttpError, type TermDto } from "@ibb/auth";
import { tagSuggestionHttpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { taxonomyService } from "../_shared";

type SuggestionState = "open" | "approved" | "rejected";

function mapSuggestion(tag: TermDto) {
  const state: SuggestionState =
    tag.state === "suggested"
      ? "open"
      : tag.state === "active"
        ? "approved"
        : "rejected";
  return {
    id: tag.id,
    kind: "tag" as const,
    name: tag.name,
    slug: tag.slug,
    reason: "",
    state,
    version: tag.version,
    createdAt: tag.createdAt,
  };
}

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const rawState = url.searchParams.get("state") ?? "open";
    const state =
      rawState === "open"
        ? "suggested"
        : rawState === "approved"
          ? "active"
          : rawState === "rejected"
            ? "archived"
            : rawState === "all"
              ? "all"
              : null;
    if (!state) {
      throw new AuthHttpError(
        422,
        "INVALID_QUERY",
        "Suggestion state is invalid.",
      );
    }
    const limit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const data = await taxonomyService(runtime).listTerms(ctx, "tag", {
      state,
      limit: Number.isFinite(limit) ? limit : 50,
      cursor: url.searchParams.get("cursor") ?? null,
    });
    return jsonSuccess(data.items.map(mapSuggestion), requestId, 200);
  });
}

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, tagSuggestionHttpSchema);
    if (body.kind !== undefined && body.kind !== "tag") {
      throw new AuthHttpError(
        422,
        "INVALID_SUGGESTION_KIND",
        "Only tag suggestions are supported.",
      );
    }
    const data = await taxonomyService(runtime).suggestTag(ctx, {
      name: body.name,
      ...(body.slug !== undefined ? { slug: body.slug } : {}),
    });
    return jsonSuccess(
      { ...mapSuggestion(data.tag), duplicate: data.duplicate },
      requestId,
      data.duplicate ? 200 : 201,
    );
  });
}
