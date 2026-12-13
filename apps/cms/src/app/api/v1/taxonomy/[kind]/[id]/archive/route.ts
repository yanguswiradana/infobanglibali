import { AuthHttpError } from "@ibb/auth";
import { archiveTermHttpSchema } from "@ibb/validation";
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
    const id = parseUuid(rawId, "term");
    const expectedVersion = parseIfMatch(request);
    const body = await parseJsonBody(request, archiveTermHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const data = await taxonomyService(runtime).archiveTerm(ctx, kind, id, {
      expectedVersion,
      reason: body.reason,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
