import { AuthHttpError } from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { curationService } from "../curation/_shared";

const createEntryBodySchema = z.object({
  parentId: z.string().uuid().nullable().optional(),
  kind: z.string(),
  label: z.string(),
  targetPath: z.string(),
  position: z.number().int().nonnegative().optional(),
});

const listQuerySchema = z.object({
  kind: z.string().optional(),
  parentId: z.string().uuid().optional(),
});

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const url = new URL(request.url);
    const parsed = listQuerySchema.safeParse({
      kind: url.searchParams.get("kind") ?? undefined,
      parentId: url.searchParams.get("parentId") ?? undefined,
    });
    if (!parsed.success) {
      throw new AuthHttpError(422, "INVALID_QUERY", "List query is invalid.");
    }
    const data = await curationService(runtime).listEntries(ctx, parsed.data);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, createEntryBodySchema);
    const data = await curationService(runtime).createEntry(ctx, {
      kind: body.kind,
      label: body.label,
      targetPath: body.targetPath,
      ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
      ...(body.position !== undefined ? { position: body.position } : {}),
    });
    return jsonSuccess(data, requestId, 201);
  });
}
