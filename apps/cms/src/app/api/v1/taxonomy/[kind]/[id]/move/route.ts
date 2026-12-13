import { AuthHttpError } from "@ibb/auth";
import { moveTermHttpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import {
  parseIfMatch,
  parseTaxonomyKind,
  parseUuid,
  taxonomyService,
} from "../../../_shared";

export async function POST(
  request: Request,
  context: { params: Promise<{ kind: string; id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { kind: rawKind, id: rawId } = await context.params;
    const kind = parseTaxonomyKind(rawKind);
    if (kind === "tag") {
      throw new AuthHttpError(
        422,
        "INVALID_TERM_FIELDS",
        "Tags do not have a parent hierarchy.",
      );
    }
    const id = parseUuid(rawId, "term");
    const expectedVersion = parseIfMatch(request);
    const body = await parseJsonBody(request, moveTermHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const data = await taxonomyService(runtime).moveTerm(ctx, kind, id, {
      expectedVersion,
      parentId: body.parentId,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
