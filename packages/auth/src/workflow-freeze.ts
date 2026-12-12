import "server-only";

import { sql } from "drizzle-orm";
import { recordAuthAuditEvent, type CmsDatabase } from "@ibb/db";
import {
  authorizeAction,
  type AuthzDecision,
  type ObjectScopeTarget,
  type Permission,
} from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";

export const ORG_FREEZE_SCOPE = "org" as const;
export const DEFAULT_FREEZE_SCOPES: readonly string[] = [ORG_FREEZE_SCOPE];

type SqlExecutor = Pick<CmsDatabase, "execute">;
type Tx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];

export interface FreezeControlDto {
  scopeKey: string;
  frozen: boolean;
  freezeEpoch: number;
  frozenByUserId: string | null;
  frozenAt: string | null;
  reason: string;
  initialized: boolean;
}

export interface UnfreezeResult {
  status: FreezeControlDto;
  unfrozen: boolean;
  freezeEpoch: number;
  approvals: ReadonlyArray<{ userId: string; role: "owner" | "admin" }>;
}

interface FreezeRow {
  scope_key: string;
  frozen: boolean;
  freeze_epoch: string | number;
  frozen_by_user_id: string | null;
  frozen_at: Date | string | null;
  reason: string;
}

function deny(
  decision: Extract<AuthzDecision, { allowed: false }>,
): AuthHttpError {
  switch (decision.code) {
    case "UNAUTHENTICATED":
    case "SESSION_EXPIRED":
    case "SESSION_IDLE_EXPIRED":
    case "SESSION_REVOKED":
    case "STALE_EPOCH":
      return new AuthHttpError(401, decision.code, decision.reason);
    default:
      return new AuthHttpError(403, decision.code, decision.reason);
  }
}

export function isValidFreezeScopeKey(scopeKey: string): boolean {
  return scopeKey === ORG_FREEZE_SCOPE || /^desk:[a-z0-9-]+$/.test(scopeKey);
}

function scopeTarget(scopeKey: string): ObjectScopeTarget | undefined {
  if (scopeKey === ORG_FREEZE_SCOPE) return undefined;
  return { deskKey: scopeKey };
}

function assertFreezePermission(
  ctx: AuthenticatedContext,
  permission: Permission,
  scopeKey: string,
): void {
  const target = scopeTarget(scopeKey);
  const decision = authorizeAction({
    actor: ctx.actor,
    session: ctx.session,
    activeGrant: ctx.activeGrant,
    permission,
    ...(target ? { target } : {}),
    now: ctx.now,
  });
  if (!decision.allowed) throw deny(decision);
  // A desk-scoped Admin has no authority over the root org freeze. Root
  // containment requires an org-scoped grant (Owner grants are org-scoped).
  if (
    scopeKey === ORG_FREEZE_SCOPE &&
    ctx.activeGrant.scopeType !== "org" &&
    ctx.activeGrant.role !== "owner"
  ) {
    throw new AuthHttpError(
      403,
      "SCOPE_DENIED",
      "Org freeze requires an org-scoped or Owner grant.",
    );
  }
}

function toStatus(
  row: FreezeRow | undefined,
  scopeKey: string,
): FreezeControlDto {
  if (!row) {
    // Fail-closed projection: a missing scope is reported frozen.
    return {
      scopeKey,
      frozen: true,
      freezeEpoch: 0,
      frozenByUserId: null,
      frozenAt: null,
      reason: "missing",
      initialized: false,
    };
  }
  return {
    scopeKey: row.scope_key,
    frozen: row.frozen,
    freezeEpoch: Number(row.freeze_epoch),
    frozenByUserId: row.frozen_by_user_id,
    frozenAt: row.frozen_at ? new Date(row.frozen_at).toISOString() : null,
    reason: row.reason,
    initialized: true,
  };
}

async function readControl(
  executor: SqlExecutor,
  scopeKey: string,
  lock: "none" | "update" | "share",
): Promise<FreezeRow | undefined> {
  const lockClause =
    lock === "update"
      ? sql`FOR UPDATE`
      : lock === "share"
        ? sql`FOR SHARE`
        : sql``;
  const result = await executor.execute(sql`
    SELECT scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason
      FROM private_core.emergency_controls
     WHERE scope_key = ${scopeKey}
     ${lockClause}
  `);
  return (result.rows as unknown as FreezeRow[])[0];
}

/**
 * Fail-closed freeze probe used by schedule and publish revalidation.
 *
 * The root `org` scope must always exist; a missing row is treated as frozen.
 * Additional scoped keys (e.g. `desk:bangli`) only block when their row exists
 * and is frozen, so a fresh desk does not need a pre-created control row.
 * Malformed keys are treated as frozen.
 */
export async function isFrozen(
  db: SqlExecutor,
  scopeKeys: readonly string[] = DEFAULT_FREEZE_SCOPES,
  options: { forShare?: boolean } = {},
): Promise<boolean> {
  const keys = new Set<string>(
    scopeKeys.length > 0 ? scopeKeys : DEFAULT_FREEZE_SCOPES,
  );
  keys.add(ORG_FREEZE_SCOPE);
  for (const scopeKey of keys) {
    if (!isValidFreezeScopeKey(scopeKey)) return true;
    const row = await readControl(
      db,
      scopeKey,
      options.forShare ? "share" : "none",
    );
    if (!row) {
      if (scopeKey === ORG_FREEZE_SCOPE) return true;
      continue;
    }
    if (row.frozen !== false) return true;
  }
  return false;
}

export async function getFreezeStatus(
  db: SqlExecutor,
  scopeKey: string = ORG_FREEZE_SCOPE,
): Promise<FreezeControlDto> {
  if (!isValidFreezeScopeKey(scopeKey)) {
    throw new AuthHttpError(
      422,
      "INVALID_FREEZE_SCOPE",
      "Unknown freeze scope.",
    );
  }
  return toStatus(await readControl(db, scopeKey, "none"), scopeKey);
}

export const FREEZE_ADVISORY_NAMESPACE = 72819410;

function freezeScopes(scopeKeys: readonly string[]): string[] {
  const keys = Array.from(
    new Set(scopeKeys.length > 0 ? scopeKeys : DEFAULT_FREEZE_SCOPES),
  );
  if (!keys.includes(ORG_FREEZE_SCOPE)) keys.push(ORG_FREEZE_SCOPE);
  return keys;
}

/**
 * Serializes freeze/unfreeze and revalidation for the same scopes without
 * requiring worker_publisher to hold UPDATE privilege on emergency_controls.
 * Freeze writers and readers take the same advisory namespace so a freeze
 * either commits before the final recheck or waits for the executing txn.
 */
export async function lockFreezeScopes(
  executor: SqlExecutor,
  scopeKeys: readonly string[],
): Promise<void> {
  for (const scopeKey of freezeScopes(scopeKeys)) {
    if (!isValidFreezeScopeKey(scopeKey)) {
      throw new AuthHttpError(
        422,
        "INVALID_FREEZE_SCOPE",
        "Unknown freeze scope.",
      );
    }
    await executor.execute(sql`
      SELECT pg_advisory_xact_lock(
        ${FREEZE_ADVISORY_NAMESPACE}::int,
        hashtext(${scopeKey})::int
      )
    `);
  }
}

/**
 * Acquire the scope lock and deny if any relevant scope is frozen. Callers that
 * write publication state must invoke this again immediately before commit.
 */
export async function assertFreezeClear(
  executor: SqlExecutor,
  scopeKeys: readonly string[],
): Promise<void> {
  const keys = freezeScopes(scopeKeys);
  await lockFreezeScopes(executor, keys);
  if (await isFrozen(executor, keys)) {
    throw new AuthHttpError(
      409,
      "FREEZE_ACTIVE",
      "Publishing is frozen for this scope.",
    );
  }
}

export async function listFreezeStatus(
  db: SqlExecutor,
  scopeKeys: readonly string[],
): Promise<FreezeControlDto[]> {
  const scopes = Array.from(new Set([ORG_FREEZE_SCOPE, ...scopeKeys]));
  const result = await db.execute(sql`
    SELECT scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason
      FROM private_core.emergency_controls
  `);
  const byKey = new Map(
    (result.rows as unknown as FreezeRow[]).map((row) => [row.scope_key, row]),
  );
  return scopes.map((scopeKey) => toStatus(byKey.get(scopeKey), scopeKey));
}

async function writeAudit(
  executor: SqlExecutor,
  ctx: AuthenticatedContext,
  action: string,
  targetId: string,
  outcome: "allowed" | "denied" | "error",
  diff: Record<string, unknown>,
): Promise<void> {
  await recordAuthAuditEvent(executor, {
    actorUserId: ctx.actor.id,
    actorActiveGrantId: ctx.activeGrant.id,
    actorActiveRole: ctx.activeGrant.role,
    action,
    targetType: "emergency_control",
    targetId,
    outcome,
    traceId: ctx.requestId,
    redactedDiff: diff,
  });
}

/**
 * Scoped Owner/Admin freeze. Immediate and audited. Every freeze action bumps
 * `freeze_epoch`, so any pending unfreeze approval bound to the previous epoch
 * becomes stale (anti-replay). Freezing an already-frozen scope is a fresh
 * epoch, never a no-op that would keep old approvals valid.
 */
export async function freezeScope(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  input: { scopeKey?: string; reason: string },
): Promise<FreezeControlDto> {
  const scopeKey = input.scopeKey ?? ORG_FREEZE_SCOPE;
  if (!isValidFreezeScopeKey(scopeKey)) {
    throw new AuthHttpError(
      422,
      "INVALID_FREEZE_SCOPE",
      "Unknown freeze scope.",
    );
  }
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 500) {
    throw new AuthHttpError(
      422,
      "INVALID_FREEZE_REASON",
      "A freeze reason between 1 and 500 characters is required.",
    );
  }
  assertFreezePermission(ctx, "system.freeze", scopeKey);

  return db.transaction(async (tx) => {
    await lockFreezeScopes(tx, [scopeKey]);
    const existing = await readControl(tx, scopeKey, "update");
    let row: FreezeRow | undefined;
    if (!existing) {
      const inserted = await tx.execute(sql`
        INSERT INTO private_core.emergency_controls
          (scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason, updated_at)
        VALUES
          (${scopeKey}, true, 1, ${ctx.actor.id}::uuid, ${ctx.now}::timestamptz,
           ${reason}, ${ctx.now}::timestamptz)
        RETURNING scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason
      `);
      row = (inserted.rows as unknown as FreezeRow[])[0];
    } else {
      const updated = await tx.execute(sql`
        UPDATE private_core.emergency_controls
           SET frozen = true,
               freeze_epoch = freeze_epoch + 1,
               frozen_by_user_id = ${ctx.actor.id}::uuid,
               frozen_at = ${ctx.now}::timestamptz,
               reason = ${reason},
               updated_at = ${ctx.now}::timestamptz
         WHERE scope_key = ${scopeKey}
        RETURNING scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason
      `);
      row = (updated.rows as unknown as FreezeRow[])[0];
    }
    await writeAudit(tx, ctx, "system.freeze", scopeKey, "allowed", {
      scopeKey,
      freezeEpoch: Number(row?.freeze_epoch ?? 0),
      reason,
    });
    return toStatus(row, scopeKey);
  });
}

interface ApprovalRow {
  approver_user_id: string;
  approver_role: "owner" | "admin";
}

async function liveScopedGrant(
  executor: SqlExecutor,
  userId: string,
  role: "owner" | "admin",
  scopeKey: string,
): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT 1
      FROM private_core.role_grants g
     WHERE g.user_id = ${userId}::uuid
       AND g.role = ${role}
       AND g.revoked_at IS NULL
       AND (
         g.scope_type = 'org'
         OR (g.scope_type = 'desk' AND g.scope_key = ${scopeKey})
       )
     LIMIT 1
  `);
  return result.rows.length > 0;
}

/**
 * Record one independent unfreeze approval for the CURRENT scope epoch.
 *
 * Unfreeze requires distinct live Owner and Admin approvers bound to the exact
 * `(scope_key, freeze_epoch)` being unfrozen. Approvals for an older epoch are
 * never counted; a new freeze bumps the epoch and therefore invalidates them.
 * Missing or malformed control rows fail closed.
 */
export async function approveUnfreeze(
  db: CmsDatabase,
  ctx: AuthenticatedContext,
  input: { scopeKey?: string; note?: string },
): Promise<UnfreezeResult> {
  const scopeKey = input.scopeKey ?? ORG_FREEZE_SCOPE;
  if (!isValidFreezeScopeKey(scopeKey)) {
    throw new AuthHttpError(
      422,
      "INVALID_FREEZE_SCOPE",
      "Unknown freeze scope.",
    );
  }
  assertFreezePermission(ctx, "system.unfreeze.approve", scopeKey);
  if (ctx.activeGrant.role !== "owner" && ctx.activeGrant.role !== "admin") {
    throw new AuthHttpError(
      403,
      "PERMISSION_DENIED",
      "Only an Owner or Admin can approve an unfreeze.",
    );
  }
  const role = ctx.activeGrant.role;

  return db.transaction(async (tx) => {
    await lockFreezeScopes(tx, [scopeKey]);
    const control = await readControl(tx, scopeKey, "update");
    if (!control) {
      throw new AuthHttpError(
        409,
        "FREEZE_CONTROL_MISSING",
        "Freeze control is missing; fail closed until it is initialized.",
      );
    }
    if (control.frozen !== true) {
      throw new AuthHttpError(409, "NOT_FROZEN", "Scope is not frozen.");
    }
    const epoch = Number(control.freeze_epoch);

    await tx.execute(sql`
      INSERT INTO private_core.emergency_unfreeze_approvals
        (scope_key, freeze_epoch, approver_user_id, approver_role, decided_at)
      VALUES
        (${scopeKey}, ${epoch}::bigint, ${ctx.actor.id}::uuid, ${role},
         ${ctx.now}::timestamptz)
      ON CONFLICT (scope_key, freeze_epoch, approver_user_id) DO NOTHING
    `);

    const approvalRows = await tx.execute(sql`
      SELECT approver_user_id, approver_role
        FROM private_core.emergency_unfreeze_approvals
       WHERE scope_key = ${scopeKey} AND freeze_epoch = ${epoch}::bigint
       ORDER BY approver_user_id
    `);
    const recorded = approvalRows.rows as unknown as ApprovalRow[];

    const valid: Array<{ userId: string; role: "owner" | "admin" }> = [];
    const seenUsers = new Set<string>();
    let ownerCount = 0;
    let adminCount = 0;
    for (const approval of recorded) {
      if (seenUsers.has(approval.approver_user_id)) continue;
      if (
        !(await liveScopedGrant(
          tx,
          approval.approver_user_id,
          approval.approver_role,
          scopeKey,
        ))
      ) {
        continue;
      }
      seenUsers.add(approval.approver_user_id);
      valid.push({
        userId: approval.approver_user_id,
        role: approval.approver_role,
      });
      if (approval.approver_role === "owner") ownerCount += 1;
      else adminCount += 1;
    }

    const quorum = ownerCount >= 1 && adminCount >= 1;
    let status: FreezeControlDto;
    if (quorum) {
      // Bump the epoch on release so the approvals just consumed can never be
      // replayed against a future freeze of the same scope.
      const updated = await tx.execute(sql`
        UPDATE private_core.emergency_controls
           SET frozen = false,
               freeze_epoch = freeze_epoch + 1,
               frozen_by_user_id = NULL,
               frozen_at = NULL,
               reason = 'unfrozen',
               updated_at = ${ctx.now}::timestamptz
         WHERE scope_key = ${scopeKey}
        RETURNING scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason
      `);
      status = toStatus((updated.rows as unknown as FreezeRow[])[0], scopeKey);
      await writeAudit(tx, ctx, "system.freeze.unfreeze", scopeKey, "allowed", {
        scopeKey,
        approvedEpoch: epoch,
        releasedEpoch: status.freezeEpoch,
        owners: ownerCount,
        admins: adminCount,
      });
    } else {
      status = toStatus(control, scopeKey);
      await writeAudit(
        tx,
        ctx,
        "system.freeze.unfreeze.approve",
        scopeKey,
        "allowed",
        {
          scopeKey,
          freezeEpoch: epoch,
          approverRole: role,
          owners: ownerCount,
          admins: adminCount,
          note: input.note ?? null,
        },
      );
    }

    return {
      status,
      unfrozen: quorum,
      freezeEpoch: epoch,
      approvals: valid,
    };
  });
}

/** Re-exported type so callers can hold a transaction handle. */
export type FreezeTransaction = Tx;
