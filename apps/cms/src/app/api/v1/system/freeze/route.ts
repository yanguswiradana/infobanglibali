import {
  AuthHttpError,
  freezeScope,
  getFreezeStatus,
  isValidFreezeScopeKey,
  ORG_FREEZE_SCOPE,
} from "@ibb/auth";
import { roleHasPermission } from "@ibb/domain";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const freezeHttpSchema = z
  .object({
    scopeKey: z.string().trim().min(1).max(64).optional(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    if (!roleHasPermission(ctx.activeGrant.role, "system.health")) {
      throw new AuthHttpError(
        403,
        "PERMISSION_DENIED",
        "Reading freeze status requires Owner or Admin operational access.",
      );
    }
    const url = new URL(request.url);
    const scopeKey = url.searchParams.get("scopeKey") ?? ORG_FREEZE_SCOPE;
    if (!isValidFreezeScopeKey(scopeKey)) {
      throw new AuthHttpError(
        422,
        "INVALID_FREEZE_SCOPE",
        "Unknown freeze scope.",
      );
    }
    const data = await getFreezeStatus(runtime.db, scopeKey);
    return jsonSuccess(data, requestId, 200);
  });
}

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, freezeHttpSchema);
    const data = await freezeScope(runtime.db, ctx, {
      ...(body.scopeKey ? { scopeKey: body.scopeKey } : {}),
      reason: body.reason,
    });
    return jsonSuccess(data, requestId, 200);
  });
}
