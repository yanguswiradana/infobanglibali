import { AuthHttpError } from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import {
  curationService,
  parseIfMatch,
  parseUuid,
} from "../../curation/_shared";

const updateEntryBodySchema = z.object({
  label: z.string().optional(),
  targetPath: z.string().optional(),
  position: z.number().int().nonnegative().optional(),
  newParentId: z.string().uuid().nullable().optional(),
  expectedVersion: z.number().int().positive(),
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id: rawId } = await context.params;
    const id = parseUuid(rawId, "entry");
    const expectedVersion = parseIfMatch(request);
    const body = await parseJsonBody(request, updateEntryBodySchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const service = curationService(runtime);
    const hasContentChanges =
      body.label !== undefined ||
      body.targetPath !== undefined ||
      body.position !== undefined;
    if (body.newParentId !== undefined && !hasContentChanges) {
      const data = await service.moveEntry(ctx, id, {
        expectedVersion,
        newParentId: body.newParentId,
      });
      return jsonSuccess(data, requestId, 200);
    }
    const data = await service.updateEntry(ctx, id, {
      expectedVersion,
      ...(body.label !== undefined ? { label: body.label } : {}),
      ...(body.targetPath !== undefined ? { targetPath: body.targetPath } : {}),
      ...(body.position !== undefined ? { position: body.position } : {}),
      ...(body.newParentId !== undefined
        ? { newParentId: body.newParentId }
        : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
