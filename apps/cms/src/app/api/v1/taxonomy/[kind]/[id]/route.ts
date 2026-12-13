import { AuthHttpError } from "@ibb/auth";
import { updateTermHttpSchema } from "@ibb/validation";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import {
  parseIfMatch,
  parseTaxonomyKind,
  parseUuid,
  taxonomyService,
} from "../../_shared";

export async function GET(
  request: Request,
  context: { params: Promise<{ kind: string; id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { kind: rawKind, id: rawId } = await context.params;
    const kind = parseTaxonomyKind(rawKind);
    const id = parseUuid(rawId, "term");
    const data = await taxonomyService(runtime).getTerm(ctx, kind, id);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ kind: string; id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { kind: rawKind, id: rawId } = await context.params;
    const kind = parseTaxonomyKind(rawKind);
    const id = parseUuid(rawId, "term");
    const expectedVersion = parseIfMatch(request);
    const body = await parseJsonBody(request, updateTermHttpSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const data = await taxonomyService(runtime).updateTerm(ctx, kind, id, {
      expectedVersion,
      ...(body.slug !== undefined ? { slug: body.slug } : {}),
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
      ...(body.adminCode !== undefined ? { adminCode: body.adminCode } : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
