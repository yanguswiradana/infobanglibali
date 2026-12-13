import "server-only";

import {
  createWorkflowPublicationService,
  createWorkflowPublicPublicationService,
  type AuthenticatedContext,
  type PublishIdentity,
} from "@ibb/auth";
import type { CmsRuntime } from "./runtime";

/**
 * Lane D publication wiring.
 *
 * The guard, approval eligibility and freeze probes are imported by
 * `workflow-publish.ts` directly, so this adapter only binds the per-request
 * database, actor identity/session and the frozen-service revision creator.
 * Media/taxonomy stay blocked by default; only isolated tests inject eligible
 * adapters.
 */
export function publishIdentityFromContext(
  ctx: AuthenticatedContext,
): PublishIdentity {
  return {
    userId: ctx.actor.id,
    grantId: ctx.activeGrant.id,
    role: ctx.activeGrant.role,
    requestId: ctx.requestId,
    now: ctx.now,
    sessionId: ctx.session.id,
  };
}

export function createPublicationService(
  runtime: CmsRuntime,
  ctx: AuthenticatedContext,
) {
  return createWorkflowPublicationService({
    db: runtime.db,
    saveRevision(articleId, input) {
      return runtime.authService.saveRevision(ctx, articleId, input);
    },
    now: () => ctx.now,
  });
}

export function createPublicPublicationService(
  runtime: CmsRuntime,
  ctx: AuthenticatedContext,
) {
  return createWorkflowPublicPublicationService({ db: runtime.db });
}
