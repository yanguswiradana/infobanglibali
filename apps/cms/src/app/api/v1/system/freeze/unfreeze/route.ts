import {
  approveUnfreeze,
  AuthHttpError,
  isValidFreezeScopeKey,
  ORG_FREEZE_SCOPE,
} from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const unfreezeHttpSchema = z
  .object({
    scopeKey: z.string().trim().min(1).max(64).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, unfreezeHttpSchema);
    const scopeKey = body.scopeKey ?? ORG_FREEZE_SCOPE;
    if (!isValidFreezeScopeKey(scopeKey)) {
      throw new AuthHttpError(
        422,
        "INVALID_FREEZE_SCOPE",
        "Unknown freeze scope.",
      );
    }
    const data = await approveUnfreeze(runtime.db, ctx, {
      scopeKey,
      ...(body.note ? { note: body.note } : {}),
    });
    return jsonSuccess(data, requestId, 200);
  });
}
