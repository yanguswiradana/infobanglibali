import { AuthHttpError } from "@ibb/auth";
import { moderateSuggestionHttpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { parseIfMatch, parseUuid, taxonomyService } from "../../_shared";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id: rawId } = await context.params;
    const id = parseUuid(rawId, "suggestion");
    const expectedVersion = parseIfMatch(request);
    const body = await parseJsonBody(request, moderateSuggestionHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const decision =
      body.decision === "accept" || body.decision === "approved"
        ? "accept"
        : "reject";
    const tag = await taxonomyService(runtime).moderateTagSuggestion(
      ctx,
      id,
      { expectedVersion, decision },
    );
    return jsonSuccess(
      {
        id: tag.id,
        kind: "tag" as const,
        name: tag.name,
        slug: tag.slug,
        reason: body.note ?? "",
        state:
          tag.state === "active"
            ? ("approved" as const)
            : ("rejected" as const),
        version: tag.version,
        createdAt: tag.createdAt,
      },
      requestId,
      200,
    );
  });
}
