import "server-only";

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { APIError } from "better-auth/api";
import { bootstrapOwnerSchema } from "@ibb/validation";
import {
  auditEvents,
  authAccounts,
  authTwoFactors,
  authorizationChanges,
  recordAuthAuditEvent,
  roleGrants,
  sessions,
  userInvitations,
  users,
  type CmsDatabase,
} from "@ibb/db";
import {
  ROLE_RANK,
  authorizeAction,
  canTierHoldRole,
  evaluateRoleSwitch,
  isAccountPolicyReductionOnly,
  isAccountSwitchEligible,
  isGrantSetReductionOnly,
  isStepUpFresh,
  normalizeGrantSpecKey,
  roleHasPermission,
  validateAccountPolicyProposal,
  validateDelegatedGrantChange,
  validateSessionState,
  type AccountTier,
  type AuthActor,
  type AuthSessionState,
  type AuthzDecision,
  type GrantRecord,
  type ObjectScopeTarget,
  type Permission,
  type ProposedGrantSpec,
  type Role,
  type ScopeType,
  type UserStatus,
} from "@ibb/domain";
import { hashPassword, symmetricEncrypt } from "better-auth/crypto";
import type { CmsAuth } from "./better-auth.js";
import {
  AuthHttpError,
  generateOpaqueToken,
  hashProposal,
  hashToken,
  serializeCookieHeader,
  signSessionCookieValue,
} from "./security.js";

export interface AuthenticatedContext {
  requestId: string;
  actor: AuthActor & { email: string; name: string; version: number };
  session: AuthSessionState;
  activeGrant: GrantRecord;
  now: Date;
}

function mapDenyDecisionToHttp(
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

function toGrantRecord(row: typeof roleGrants.$inferSelect): GrantRecord {
  return {
    id: row.id,
    userId: row.userId,
    role: row.role as Role,
    scopeType: row.scopeType as ScopeType,
    scopeKey: row.scopeKey,
    revokedAt: row.revokedAt,
  };
}

function toActorRecord(row: typeof users.$inferSelect): AuthActor & {
  email: string;
  name: string;
  version: number;
} {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    status: row.status as UserStatus,
    accountTier: row.accountTier as AccountTier,
    switchEligible: row.switchEligible,
    homeGrantId: row.homeGrantId,
    authzEpoch: row.authzEpoch,
    twoFactorEnabled: row.twoFactorEnabled,
    version: row.version,
  };
}

function toSessionRecord(row: typeof sessions.$inferSelect): AuthSessionState {
  return {
    id: row.id,
    userId: row.userId,
    activeGrantId: row.activeGrantId,
    authzEpoch: row.authzEpoch,
    expiresAt: row.expiresAt,
    absoluteExpiresAt: row.absoluteExpiresAt,
    lastActivityAt: row.lastActivityAt,
    mfaVerifiedAt: row.mfaVerifiedAt,
    revokedAt: row.revokedAt,
  };
}

export interface M01AuthServiceDeps {
  db: CmsDatabase;
  auth: CmsAuth;
  secret: string;
  secureCookies: boolean;
  clock?: () => Date;
}

export function createM01AuthService(deps: M01AuthServiceDeps) {
  const nowFn = deps.clock ?? (() => new Date());

  async function resolveSessionTokenFromHeaders(
    headers: Headers,
  ): Promise<string | null> {
    const baSession = await deps.auth.api.getSession({ headers });
    if (baSession?.session?.token) {
      return baSession.session.token;
    }
    return null;
  }

  async function loadSessionContextByToken(sessionToken: string): Promise<{
    actor: AuthActor & { email: string; name: string; version: number };
    session: AuthSessionState;
    activeGrant: GrantRecord | null;
  }> {
    const [sessionRow] = await deps.db
      .select()
      .from(sessions)
      .where(eq(sessions.token, sessionToken))
      .limit(1);

    if (!sessionRow) {
      throw new AuthHttpError(401, "UNAUTHENTICATED", "Session not found.");
    }

    const [userRow] = await deps.db
      .select()
      .from(users)
      .where(eq(users.id, sessionRow.userId))
      .limit(1);

    if (!userRow) {
      throw new AuthHttpError(401, "UNAUTHENTICATED", "Actor not found.");
    }

    const grantRow = sessionRow.activeGrantId
      ? ((
          await deps.db
            .select()
            .from(roleGrants)
            .where(eq(roleGrants.id, sessionRow.activeGrantId))
            .limit(1)
        )[0] ?? null)
      : null;

    return {
      actor: toActorRecord(userRow),
      session: toSessionRecord(sessionRow),
      activeGrant: grantRow ? toGrantRecord(grantRow) : null,
    };
  }

  async function requireAuthenticatedSession(
    headers: Headers,
    requestId: string,
  ): Promise<AuthenticatedContext> {
    const token = await resolveSessionTokenFromHeaders(headers);
    if (!token) {
      throw new AuthHttpError(
        401,
        "UNAUTHENTICATED",
        "Authentication session is required.",
      );
    }

    const now = nowFn();
    const loaded = await loadSessionContextByToken(token);
    const decision = validateSessionState(
      loaded.actor,
      loaded.session,
      loaded.activeGrant,
      now,
    );
    if (!decision.allowed) {
      throw mapDenyDecisionToHttp(decision);
    }

    const [updatedSession] = await deps.db
      .update(sessions)
      .set({
        lastActivityAt: sql`GREATEST(${sessions.lastActivityAt}, ${now.toISOString()}::timestamptz)`,
        updatedAt: sql`GREATEST(${sessions.updatedAt}, ${now.toISOString()}::timestamptz)`,
      })
      .where(eq(sessions.id, loaded.session.id))
      .returning({ lastActivityAt: sessions.lastActivityAt });

    const effectiveLastActivity = updatedSession?.lastActivityAt ?? now;

    return {
      requestId,
      actor: loaded.actor,
      session: { ...loaded.session, lastActivityAt: effectiveLastActivity },
      activeGrant: loaded.activeGrant!,
      now,
    };
  }

  type AuditTx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];
  type AuditPayload = Parameters<typeof recordAuthAuditEvent>[1];

  async function recordAuditFailClosed(
    executor: Pick<CmsDatabase, "execute">,
    event: AuditPayload,
  ): Promise<void> {
    try {
      await recordAuthAuditEvent(executor, event);
    } catch {
      throw new AuthHttpError(
        503,
        "AUDIT_UNAVAILABLE",
        "Security audit logging is unavailable.",
      );
    }
  }

  async function lockAndAuthorizeInTx(
    tx: AuditTx,
    ctx: AuthenticatedContext,
    permission: Permission | null,
    options?: {
      targetUserId?: string;
      extraGrantIds?: readonly string[];
      requireStepUp?: boolean;
      target?: ObjectScopeTarget;
      auditAction?: string;
      auditTargetType?: string;
      auditTargetId?: string;
    },
  ) {
    const userIds = Array.from(
      new Set(
        options?.targetUserId
          ? [ctx.actor.id, options.targetUserId]
          : [ctx.actor.id],
      ),
    ).sort();

    const lockedUsers = await tx
      .select()
      .from(users)
      .where(inArray(users.id, userIds))
      .orderBy(asc(users.id))
      .for("update");
    const usersById = new Map(lockedUsers.map((row) => [row.id, row]));
    const actorRow = usersById.get(ctx.actor.id);

    const [sessionRow] = await tx
      .select()
      .from(sessions)
      .where(eq(sessions.id, ctx.session.id))
      .for("update")
      .limit(1);

    if (!actorRow || !sessionRow) {
      return {
        allowed: false as const,
        error: new AuthHttpError(401, "UNAUTHENTICATED", "Session not found."),
        audit: {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
          action: options?.auditAction ?? `authz.${permission ?? "session"}`,
          targetType: options?.auditTargetType ?? "cms_operation",
          targetId: options?.auditTargetId ?? permission ?? ctx.session.id,
          outcome: "denied" as const,
          traceId: ctx.requestId,
          redactedDiff: { code: "UNAUTHENTICATED" },
        },
      };
    }

    const grantIdsToLock = Array.from(
      new Set([
        ...(sessionRow.activeGrantId ? [sessionRow.activeGrantId] : []),
        ...(options?.extraGrantIds ?? []),
      ]),
    ).sort();

    const lockedGrants =
      grantIdsToLock.length > 0
        ? await tx
            .select()
            .from(roleGrants)
            .where(inArray(roleGrants.id, grantIdsToLock))
            .orderBy(asc(roleGrants.id))
            .for("update")
        : [];
    const grantsById = new Map(lockedGrants.map((row) => [row.id, row]));

    const actor = toActorRecord(actorRow);
    const session = toSessionRecord(sessionRow);
    const activeGrantRow = sessionRow.activeGrantId
      ? (grantsById.get(sessionRow.activeGrantId) ?? null)
      : null;
    const activeGrant = activeGrantRow ? toGrantRecord(activeGrantRow) : null;
    const authNow = nowFn();

    const decision = permission
      ? authorizeAction({
          actor,
          session,
          activeGrant,
          permission,
          ...(options?.target ? { target: options.target } : {}),
          ...(options?.requireStepUp ? { requireStepUp: true } : {}),
          now: authNow,
        })
      : validateSessionState(actor, session, activeGrant, authNow);

    if (!decision.allowed) {
      return {
        allowed: false as const,
        error: mapDenyDecisionToHttp(decision),
        audit: {
          actorUserId: actor.id,
          actorActiveGrantId: activeGrant?.id ?? null,
          actorActiveRole: activeGrant?.role ?? null,
          action: options?.auditAction ?? `authz.${permission ?? "session"}`,
          targetType: options?.auditTargetType ?? "cms_operation",
          targetId: options?.auditTargetId ?? permission ?? ctx.session.id,
          outcome: "denied" as const,
          traceId: ctx.requestId,
          redactedDiff: { code: decision.code },
        },
      };
    }

    return {
      allowed: true as const,
      actor,
      session,
      activeGrant: activeGrant!,
      usersById,
      grantsById,
      now: authNow,
    };
  }

  async function authorizeCmsOperation(
    ctx: AuthenticatedContext,
    permission: Permission,
    options?: {
      target?: ObjectScopeTarget;
      requireStepUp?: boolean;
      targetType?: string;
      targetId?: string;
    },
  ): Promise<void> {
    const decision = authorizeAction({
      actor: ctx.actor,
      session: ctx.session,
      activeGrant: ctx.activeGrant,
      permission,
      ...(options?.target ? { target: options.target } : {}),
      ...(options?.requireStepUp
        ? { requireStepUp: options.requireStepUp }
        : {}),
      now: ctx.now,
    });

    if (!decision.allowed) {
      await recordAuditFailClosed(deps.db, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: `authz.${permission}`,
        targetType: options?.targetType ?? "cms_operation",
        targetId: options?.targetId ?? permission,
        outcome: "denied",
        traceId: ctx.requestId,
        redactedDiff: { code: decision.code },
      });
      throw mapDenyDecisionToHttp(decision);
    }
  }

  async function bootstrapOwner(input: {
    email: string;
    name: string;
    password: string;
    totpSecret: string;
    backupCodes: string[];
    requestId?: string;
  }) {
    const requestId = input.requestId ?? randomUUID();
    const parsedInput = bootstrapOwnerSchema.safeParse({
      email: input.email,
      name: input.name,
      password: input.password,
      totpSecret: input.totpSecret,
      backupCodes: input.backupCodes,
    });
    if (!parsedInput.success) {
      const fieldErrors: Record<string, string[]> = {};
      for (const issue of parsedInput.error.issues) {
        const key = issue.path.length > 0 ? issue.path.join(".") : "_root";
        fieldErrors[key] = [...(fieldErrors[key] ?? []), issue.message];
      }
      throw new AuthHttpError(
        422,
        "VALIDATION_ERROR",
        "Bootstrap owner input failed validation.",
        fieldErrors,
      );
    }

    const validInput = parsedInput.data;
    const passwordHash = await hashPassword(validInput.password);
    const encryptedSecret = await symmetricEncrypt({
      key: deps.secret,
      data: validInput.totpSecret,
    });
    const encryptedBackupCodes = await symmetricEncrypt({
      key: deps.secret,
      data: JSON.stringify(validInput.backupCodes),
    });

    const outcome = await deps.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(72819401)`);

      const existingUsers = await tx
        .select({ id: users.id })
        .from(users)
        .limit(1);
      if (existingUsers.length > 0) {
        return {
          initialized: false as const,
          error: new AuthHttpError(
            409,
            "BOOTSTRAP_ALREADY_INITIALIZED",
            "Owner bootstrap is one-time and has already been initialized.",
          ),
          audit: {
            actorUserId: null,
            actorActiveGrantId: null,
            actorActiveRole: null,
            action: "user.bootstrap_owner",
            targetType: "user",
            targetId: "bootstrap",
            outcome: "denied" as const,
            traceId: requestId,
            redactedDiff: { code: "BOOTSTRAP_ALREADY_INITIALIZED" },
          },
        };
      }

      const [userRow] = await tx
        .insert(users)
        .values({
          email: validInput.email,
          name: validInput.name,
          emailVerified: true,
          twoFactorEnabled: true,
          status: "active",
          accountTier: "owner",
          switchEligible: true,
          authzEpoch: 1,
          version: 1,
        })
        .returning();

      if (!userRow) {
        throw new Error("Failed to create bootstrap owner.");
      }

      const [grantRow] = await tx
        .insert(roleGrants)
        .values({
          userId: userRow.id,
          role: "owner",
          scopeType: "org",
          scopeKey: "org",
          grantedByUserId: null,
        })
        .returning();

      if (!grantRow) {
        throw new Error("Failed to create bootstrap owner grant.");
      }

      await tx
        .update(users)
        .set({ homeGrantId: grantRow.id })
        .where(eq(users.id, userRow.id));

      await tx.insert(authAccounts).values({
        accountId: userRow.id,
        providerId: "credential",
        userId: userRow.id,
        password: passwordHash,
      });

      await tx.insert(authTwoFactors).values({
        userId: userRow.id,
        secret: encryptedSecret,
        backupCodes: encryptedBackupCodes,
        verified: true,
        failedVerificationCount: 0,
      });

      await recordAuditFailClosed(tx, {
        actorUserId: null,
        actorActiveGrantId: null,
        actorActiveRole: null,
        action: "user.bootstrap_owner",
        targetType: "user",
        targetId: userRow.id,
        outcome: "allowed",
        traceId: requestId,
        redactedDiff: {
          accountTier: "owner",
          switchEligible: true,
          grantRole: "owner",
          scopeKey: "org",
        },
      });

      return {
        initialized: true as const,
        userId: userRow.id,
        homeGrantId: grantRow.id,
      };
    });

    if (!outcome.initialized) {
      await recordAuditFailClosed(deps.db, outcome.audit);
      throw outcome.error;
    }

    return {
      userId: outcome.userId,
      homeGrantId: outcome.homeGrantId,
    };
  }

  async function createInvitation(
    ctx: AuthenticatedContext,
    input: {
      email: string;
      name: string;
      accountTier: AccountTier;
      switchEligible: boolean;
      grants: ProposedGrantSpec[];
      homeGrantIndex: number;
      expiresInHours: number;
    },
  ) {
    if (input.homeGrantIndex >= input.grants.length) {
      throw new AuthHttpError(
        422,
        "INVALID_HOME_GRANT_INDEX",
        "homeGrantIndex must reference an item in grants.",
      );
    }

    const seenGrantKeys = new Set<string>();
    for (const grant of input.grants) {
      const dedupeKey = `${grant.role}::${grant.scopeKey}`;
      if (seenGrantKeys.has(dedupeKey)) {
        throw new AuthHttpError(
          422,
          "DUPLICATE_GRANT",
          "Duplicate grant role and scopeKey entries are not allowed.",
        );
      }
      seenGrantKeys.add(dedupeKey);
    }

    if (
      input.switchEligible &&
      !isAccountSwitchEligible({
        accountTier: input.accountTier,
        switchEligible: true,
      })
    ) {
      throw new AuthHttpError(
        422,
        "TIER_VIOLATION",
        `Tier ${input.accountTier} cannot hold switch eligibility.`,
      );
    }

    for (const grant of input.grants) {
      if (!canTierHoldRole(input.accountTier, grant.role)) {
        throw new AuthHttpError(
          422,
          "TIER_VIOLATION",
          `Role ${grant.role} is invalid for tier ${input.accountTier}.`,
        );
      }
    }

    const normalizedEmail = input.email.trim().toLowerCase();
    const rawToken = generateOpaqueToken(32);
    const tokenHash = hashToken(rawToken);

    const txResult = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, "users.invite", {
        auditAction: "user.invitation.create",
        auditTargetType: "invitation",
        auditTargetId: normalizedEmail,
      });
      if (!authz.allowed) {
        return {
          ok: false as const,
          error: authz.error,
          audit: authz.audit,
        };
      }

      const expiresAt = new Date(
        authz.now.getTime() + input.expiresInHours * 60 * 60 * 1000,
      );

      if (authz.activeGrant.role === "admin") {
        if (
          ROLE_RANK[input.accountTier] >= ROLE_RANK.chief ||
          input.switchEligible
        ) {
          return {
            ok: false as const,
            error: new AuthHttpError(
              403,
              "DELEGATION_DENIED",
              "Admin cannot invite upper tiers or switch-eligible accounts.",
            ),
            audit: {
              actorUserId: authz.actor.id,
              actorActiveGrantId: authz.activeGrant.id,
              actorActiveRole: authz.activeGrant.role,
              action: "user.invitation.create",
              targetType: "invitation",
              targetId: normalizedEmail,
              outcome: "denied" as const,
              traceId: ctx.requestId,
              redactedDiff: { code: "DELEGATION_DENIED" },
            },
          };
        }

        for (const grant of input.grants) {
          if (
            ROLE_RANK[grant.role] >= ROLE_RANK.chief ||
            (authz.activeGrant.scopeType !== "org" &&
              grant.scopeKey !== authz.activeGrant.scopeKey)
          ) {
            return {
              ok: false as const,
              error: new AuthHttpError(
                403,
                "DELEGATION_DENIED",
                "Admin can only invite lower roles within delegated scope.",
              ),
              audit: {
                actorUserId: authz.actor.id,
                actorActiveGrantId: authz.activeGrant.id,
                actorActiveRole: authz.activeGrant.role,
                action: "user.invitation.create",
                targetType: "invitation",
                targetId: normalizedEmail,
                outcome: "denied" as const,
                traceId: ctx.requestId,
                redactedDiff: { code: "DELEGATION_DENIED" },
              },
            };
          }
        }
      }

      if (
        input.accountTier === "owner" ||
        input.grants.some((grant) => grant.role === "owner")
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Owner tier and Owner role grants cannot be provisioned via invitation.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "user.invitation.create",
            targetType: "invitation",
            targetId: normalizedEmail,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: {
              code: "DELEGATION_DENIED",
              accountTier: input.accountTier,
            },
          },
        };
      }

      if (input.switchEligible) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "APPROVAL_REQUIRED",
            "Invitations must be created as fixed accounts; switch eligibility requires approved account policy change.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "user.invitation.create",
            targetType: "invitation",
            targetId: normalizedEmail,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: {
              code: "APPROVAL_REQUIRED",
              switchEligible: true,
            },
          },
        };
      }

      const existingUser = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, normalizedEmail))
        .limit(1);
      if (existingUser.length > 0) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "USER_EXISTS",
            "Email is already registered.",
          ),
          audit: null,
        };
      }

      const [invitation] = await tx
        .insert(userInvitations)
        .values({
          email: normalizedEmail,
          name: input.name.trim(),
          tokenHash,
          invitedByUserId: authz.actor.id,
          accountTier: input.accountTier,
          switchEligible: input.switchEligible,
          proposedGrants: input.grants,
          homeGrantIndex: input.homeGrantIndex,
          expiresAt,
        })
        .returning();

      if (!invitation) {
        throw new Error("Failed to insert invitation.");
      }

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "user.invitation.create",
        targetType: "invitation",
        targetId: invitation.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          accountTier: input.accountTier,
          switchEligible: input.switchEligible,
          grantCount: input.grants.length,
        },
      });

      return { ok: true as const, invitation };
    });

    if (!txResult.ok) {
      if (txResult.audit) {
        await recordAuditFailClosed(deps.db, txResult.audit);
      }
      throw txResult.error;
    }

    return {
      invitationId: txResult.invitation.id,
      token: rawToken,
      email: txResult.invitation.email,
      expiresAt: txResult.invitation.expiresAt.toISOString(),
    };
  }

  async function acceptInvitation(input: {
    token: string;
    password: string;
    name?: string;
    requestId: string;
  }) {
    const tokenHash = hashToken(input.token);
    const passwordHash = await hashPassword(input.password);

    const txResult = await deps.db.transaction(async (tx) => {
      const [invitation] = await tx
        .select()
        .from(userInvitations)
        .where(eq(userInvitations.tokenHash, tokenHash))
        .for("update")
        .limit(1);

      const txNow = nowFn();

      if (
        !invitation ||
        invitation.acceptedAt !== null ||
        invitation.revokedAt !== null ||
        invitation.expiresAt.getTime() <= txNow.getTime()
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            400,
            "INVALID_INVITATION",
            "Invitation token is invalid, expired, or already used.",
          ),
          audit: {
            actorUserId: null,
            actorActiveGrantId: null,
            actorActiveRole: null,
            action: "user.invitation.accept",
            targetType: "invitation",
            targetId: invitation?.id ?? "unknown",
            outcome: "denied" as const,
            traceId: input.requestId,
            redactedDiff: { code: "INVALID_INVITATION" },
          },
        };
      }

      const invitationGrants = (invitation.proposedGrants ??
        []) as ProposedGrantSpec[];
      if (
        invitation.accountTier === "owner" ||
        invitationGrants.some((grant) => grant.role === "owner") ||
        invitation.switchEligible
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "APPROVAL_REQUIRED",
            "Privileged owner or switch-eligible accounts require an approved authorization change.",
          ),
          audit: {
            actorUserId: null,
            actorActiveGrantId: null,
            actorActiveRole: null,
            action: "user.invitation.accept",
            targetType: "invitation",
            targetId: invitation.id,
            outcome: "denied" as const,
            traceId: input.requestId,
            redactedDiff: { code: "APPROVAL_REQUIRED" },
          },
        };
      }

      const existingUser = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, invitation.email))
        .limit(1);
      if (existingUser.length > 0) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "USER_EXISTS",
            "Email is already registered.",
          ),
          audit: {
            actorUserId: null,
            actorActiveGrantId: null,
            actorActiveRole: null,
            action: "user.invitation.accept",
            targetType: "invitation",
            targetId: invitation.id,
            outcome: "denied" as const,
            traceId: input.requestId,
            redactedDiff: { code: "USER_EXISTS" },
          },
        };
      }

      const [userRow] = await tx
        .insert(users)
        .values({
          email: invitation.email,
          name: input.name?.trim() || invitation.name,
          emailVerified: true,
          twoFactorEnabled: false,
          status: "active",
          accountTier: invitation.accountTier,
          switchEligible: invitation.switchEligible,
          authzEpoch: 1,
          version: 1,
        })
        .returning();

      if (!userRow) {
        throw new Error("Failed to create invited user.");
      }

      const grantSpecs = invitation.proposedGrants as ProposedGrantSpec[];
      const insertedGrants: (typeof roleGrants.$inferSelect)[] = [];
      for (const spec of grantSpecs) {
        const [g] = await tx
          .insert(roleGrants)
          .values({
            userId: userRow.id,
            role: spec.role,
            scopeType: spec.scopeType,
            scopeKey: spec.scopeKey,
            grantedByUserId: invitation.invitedByUserId,
          })
          .returning();
        if (g) insertedGrants.push(g);
      }

      const homeGrant =
        insertedGrants[invitation.homeGrantIndex] ?? insertedGrants[0];
      if (!homeGrant) {
        throw new Error("Invitation did not produce a valid home grant.");
      }

      await tx
        .update(users)
        .set({ homeGrantId: homeGrant.id })
        .where(eq(users.id, userRow.id));

      await tx.insert(authAccounts).values({
        accountId: userRow.id,
        providerId: "credential",
        userId: userRow.id,
        password: passwordHash,
      });

      await tx
        .update(userInvitations)
        .set({
          acceptedAt: txNow,
          acceptedUserId: userRow.id,
          updatedAt: txNow,
          version: invitation.version + 1,
        })
        .where(eq(userInvitations.id, invitation.id));

      await recordAuditFailClosed(tx, {
        actorUserId: userRow.id,
        actorActiveGrantId: homeGrant.id,
        actorActiveRole: homeGrant.role,
        action: "user.invitation.accept",
        targetType: "user",
        targetId: userRow.id,
        outcome: "allowed",
        traceId: input.requestId,
        redactedDiff: {
          invitationId: invitation.id,
          homeGrantId: homeGrant.id,
          mfaEnrolled: false,
        },
      });

      return {
        ok: true as const,
        data: {
          userId: userRow.id,
          email: userRow.email,
          homeGrantId: homeGrant.id,
          mfaEnrollmentRequired: true,
        },
      };
    });

    if (!txResult.ok) {
      await recordAuditFailClosed(deps.db, txResult.audit);
      throw txResult.error;
    }

    return txResult.data;
  }

  async function verifyStepUpMfa(
    headers: Headers,
    input: { code?: string; backupCode?: string },
    requestId: string,
  ) {
    const ctx = await requireAuthenticatedSession(headers, requestId);
    const now = ctx.now;

    // Lazily clear expired MFA lockouts atomically so fresh attempts get a clean budget
    await deps.db
      .update(authTwoFactors)
      .set({ failedVerificationCount: 0, lockedUntil: null })
      .where(
        and(
          eq(authTwoFactors.userId, ctx.actor.id),
          lte(authTwoFactors.lockedUntil, now),
        ),
      );

    const [twoFactorRow] = await deps.db
      .select()
      .from(authTwoFactors)
      .where(eq(authTwoFactors.userId, ctx.actor.id))
      .limit(1);

    if (!twoFactorRow || twoFactorRow.verified !== true) {
      throw new AuthHttpError(
        403,
        "MFA_REQUIRED",
        "Staff MFA enrollment is required.",
      );
    }

    if (
      twoFactorRow.lockedUntil &&
      twoFactorRow.lockedUntil.getTime() > now.getTime()
    ) {
      await recordAuditFailClosed(deps.db, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: "session.step_up.verify",
        targetType: "session",
        targetId: ctx.session.id,
        outcome: "denied",
        traceId: requestId,
        redactedDiff: { code: "MFA_LOCKED", locked: true },
      });
      throw new AuthHttpError(
        429,
        "MFA_LOCKED",
        "Too many failed MFA attempts. Try again later.",
      );
    }

    try {
      if (input.code) {
        await deps.auth.api.verifyTOTP({
          headers,
          body: { code: input.code, trustDevice: false },
        });
      } else if (input.backupCode) {
        await deps.auth.api.verifyBackupCode({
          headers,
          body: { code: input.backupCode, trustDevice: false },
        });
      } else {
        throw new AuthHttpError(
          422,
          "MFA_CODE_REQUIRED",
          "TOTP or backup code is required.",
        );
      }
    } catch (error) {
      if (error instanceof AuthHttpError) throw error;

      const isBaApiError = error instanceof APIError;
      const baStatus = isBaApiError ? error.statusCode : 500;
      const baCode = isBaApiError
        ? ((error.body as { code?: string } | undefined)?.code ?? "")
        : "";

      if (baStatus === 409) {
        await recordAuditFailClosed(deps.db, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
          action: "session.step_up.verify",
          targetType: "session",
          targetId: ctx.session.id,
          outcome: "denied",
          traceId: requestId,
          redactedDiff: { code: "MFA_CONFLICT" },
        });
        throw new AuthHttpError(
          409,
          "MFA_CONFLICT",
          "Backup code verification conflicted; please retry.",
        );
      }

      if (baStatus === 429 || baCode === "ACCOUNT_TEMPORARILY_LOCKED") {
        await recordAuditFailClosed(deps.db, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
          action: "session.step_up.verify",
          targetType: "session",
          targetId: ctx.session.id,
          outcome: "denied",
          traceId: requestId,
          redactedDiff: { code: "RATE_LIMITED" },
        });
        throw new AuthHttpError(
          429,
          "RATE_LIMITED",
          "Too many MFA verification attempts. Try again later.",
        );
      }

      const isInvalidUserCode =
        isBaApiError &&
        (baStatus === 401 ||
          baCode === "INVALID_CODE" ||
          baCode === "INVALID_BACKUP_CODE");

      if (!isInvalidUserCode) {
        throw new AuthHttpError(
          503,
          "MFA_UNAVAILABLE",
          "MFA verification service is temporarily unavailable.",
        );
      }

      const nowIso = now.toISOString();
      const lockExpiresAtIso = new Date(
        now.getTime() + 15 * 60 * 1000,
      ).toISOString();
      const incremented = await deps.db
        .update(authTwoFactors)
        .set({
          failedVerificationCount: sql`CASE WHEN ${authTwoFactors.lockedUntil} IS NOT NULL AND ${authTwoFactors.lockedUntil} <= ${nowIso}::timestamptz THEN 1 ELSE ${authTwoFactors.failedVerificationCount} + 1 END`,
          lockedUntil: sql`CASE WHEN (CASE WHEN ${authTwoFactors.lockedUntil} IS NOT NULL AND ${authTwoFactors.lockedUntil} <= ${nowIso}::timestamptz THEN 1 ELSE ${authTwoFactors.failedVerificationCount} + 1 END) >= 5 THEN ${lockExpiresAtIso}::timestamptz ELSE NULL END`,
        })
        .where(
          and(
            eq(authTwoFactors.id, twoFactorRow.id),
            or(
              isNull(authTwoFactors.lockedUntil),
              lte(authTwoFactors.lockedUntil, now),
            ),
          ),
        )
        .returning({
          failedVerificationCount: authTwoFactors.failedVerificationCount,
          lockedUntil: authTwoFactors.lockedUntil,
        });

      const updatedRow = incremented[0];
      const isLocked = updatedRow ? updatedRow.lockedUntil !== null : true;
      const failedAttempts = updatedRow?.failedVerificationCount ?? 5;

      await recordAuditFailClosed(deps.db, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: "session.step_up.verify",
        targetType: "session",
        targetId: ctx.session.id,
        outcome: "denied",
        traceId: requestId,
        redactedDiff: {
          failedAttempts,
          locked: isLocked,
        },
      });

      if (isLocked) {
        throw new AuthHttpError(
          429,
          "MFA_LOCKED",
          "Too many failed MFA attempts. Account MFA temporarily locked.",
        );
      }
      throw new AuthHttpError(401, "INVALID_MFA_CODE", "Invalid MFA code.");
    }

    const verifiedAt = nowFn();
    const stepUpTx = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, null, {
        auditAction: "session.step_up.verify",
        auditTargetType: "session",
        auditTargetId: ctx.session.id,
      });
      if (!authz.allowed) {
        return { ok: false as const, error: authz.error, audit: authz.audit };
      }

      await tx
        .update(authTwoFactors)
        .set({ failedVerificationCount: 0, lockedUntil: null })
        .where(eq(authTwoFactors.id, twoFactorRow.id));

      await tx
        .update(sessions)
        .set({
          mfaVerifiedAt: verifiedAt,
          lastActivityAt: verifiedAt,
          updatedAt: verifiedAt,
        })
        .where(eq(sessions.id, authz.session.id));

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "session.step_up.verify",
        targetType: "session",
        targetId: authz.session.id,
        outcome: "allowed",
        traceId: requestId,
        redactedDiff: { method: input.code ? "totp" : "backup_code" },
      });

      return { ok: true as const };
    });

    if (!stepUpTx.ok) {
      await recordAuditFailClosed(deps.db, stepUpTx.audit);
      throw stepUpTx.error;
    }

    return {
      mfaVerifiedAt: verifiedAt.toISOString(),
      stepUpFresh: true,
    };
  }

  async function getMe(ctx: AuthenticatedContext) {
    const allGrants = await deps.db
      .select()
      .from(roleGrants)
      .where(
        and(eq(roleGrants.userId, ctx.actor.id), isNull(roleGrants.revokedAt)),
      );

    const allowedTargetGrants = isAccountSwitchEligible(ctx.actor)
      ? allGrants
          .map(toGrantRecord)
          .filter((grant) => canTierHoldRole(ctx.actor.accountTier, grant.role))
      : [ctx.activeGrant];

    return {
      actor: {
        id: ctx.actor.id,
        email: ctx.actor.email,
        name: ctx.actor.name,
        status: ctx.actor.status,
        accountTier: ctx.actor.accountTier,
        switchEligible: ctx.actor.switchEligible,
        homeGrantId: ctx.actor.homeGrantId,
        authzEpoch: ctx.actor.authzEpoch,
        twoFactorEnabled: ctx.actor.twoFactorEnabled,
      },
      activeGrant: ctx.activeGrant,
      allowedTargetGrants,
      session: {
        id: ctx.session.id,
        expiresAt: ctx.session.expiresAt.toISOString(),
        absoluteExpiresAt: ctx.session.absoluteExpiresAt.toISOString(),
        lastActivityAt: ctx.session.lastActivityAt.toISOString(),
        mfaVerifiedAt: ctx.session.mfaVerifiedAt?.toISOString() ?? null,
        stepUpFresh: isStepUpFresh(ctx.session.mfaVerifiedAt, ctx.now),
      },
    };
  }

  async function switchActiveRole(
    ctx: AuthenticatedContext,
    input: {
      grantId: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ) {
    const authCtx = await deps.auth.$context;
    const cookieName = authCtx.authCookies.sessionToken.name;
    const newRawToken = generateOpaqueToken(32);

    const txResult = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, null, {
        extraGrantIds: [input.grantId],
        auditAction: "session.active_role.switch",
        auditTargetType: "role_grant",
        auditTargetId: input.grantId,
      });
      if (!authz.allowed) {
        return { ok: false as const, error: authz.error, audit: authz.audit };
      }

      const targetGrantRow = authz.grantsById.get(input.grantId);
      const targetGrant = targetGrantRow ? toGrantRecord(targetGrantRow) : null;

      const decision = evaluateRoleSwitch({
        actor: authz.actor,
        session: authz.session,
        currentGrant: authz.activeGrant,
        targetGrant,
        now: authz.now,
      });

      if (!decision.allowed) {
        return {
          ok: false as const,
          error: mapDenyDecisionToHttp(decision),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "session.active_role.switch",
            targetType: "role_grant",
            targetId: input.grantId,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: decision.code },
          },
        };
      }

      await tx
        .update(sessions)
        .set({ revokedAt: authz.now, updatedAt: authz.now })
        .where(eq(sessions.id, authz.session.id));

      const [newSessionRow] = await tx
        .insert(sessions)
        .values({
          userId: authz.actor.id,
          token: newRawToken,
          expiresAt: authz.session.absoluteExpiresAt,
          absoluteExpiresAt: authz.session.absoluteExpiresAt,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          activeGrantId: targetGrant!.id,
          authzEpoch: authz.actor.authzEpoch,
          mfaVerifiedAt: authz.session.mfaVerifiedAt,
          lastActivityAt: authz.now,
          revokedAt: null,
        })
        .returning();

      if (!newSessionRow) {
        throw new Error("Failed to rotate session.");
      }

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: targetGrant!.id,
        actorActiveRole: targetGrant!.role,
        action: "session.active_role.switch",
        targetType: "session",
        targetId: newSessionRow.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          previousGrantId: authz.activeGrant.id,
          previousRole: authz.activeGrant.role,
          newGrantId: targetGrant!.id,
          newRole: targetGrant!.role,
          authzEpoch: authz.actor.authzEpoch,
        },
      });

      return {
        ok: true as const,
        data: {
          newSessionId: newSessionRow.id,
          activeGrant: targetGrant!,
          authzEpoch: authz.actor.authzEpoch,
          absoluteExpiresAt: authz.session.absoluteExpiresAt,
          now: authz.now,
        },
      };
    });

    if (!txResult.ok) {
      await recordAuditFailClosed(deps.db, txResult.audit);
      throw txResult.error;
    }

    const maxAgeSeconds = Math.floor(
      (txResult.data.absoluteExpiresAt.getTime() -
        txResult.data.now.getTime()) /
        1000,
    );
    const signedCookieValue = await signSessionCookieValue(
      newRawToken,
      deps.secret,
    );
    const setCookieHeader = serializeCookieHeader({
      name: cookieName,
      value: signedCookieValue,
      maxAgeSeconds: Math.max(1, maxAgeSeconds),
      secure: deps.secureCookies,
      sameSite: "lax",
      path: "/",
      httpOnly: true,
    });

    return {
      newSessionId: txResult.data.newSessionId,
      activeGrant: txResult.data.activeGrant,
      authzEpoch: txResult.data.authzEpoch,
      setCookieHeader,
    };
  }

  async function proposeOrApplyGrantChange(
    ctx: AuthenticatedContext,
    input: {
      targetUserId: string;
      grants: ProposedGrantSpec[];
      reason: string;
      expectedVersion: number;
    },
  ) {
    const seenGrantKeys = new Set<string>();
    for (const grant of input.grants) {
      const dedupeKey = `${grant.role}::${grant.scopeKey}`;
      if (seenGrantKeys.has(dedupeKey)) {
        throw new AuthHttpError(
          422,
          "DUPLICATE_GRANT",
          "Duplicate grant role and scopeKey entries are not allowed.",
        );
      }
      seenGrantKeys.add(dedupeKey);
    }

    const txResult = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, "roles.manage", {
        targetUserId: input.targetUserId,
        auditAction: "user.grants.propose",
        auditTargetType: "user",
        auditTargetId: input.targetUserId,
      });
      if (!authz.allowed) {
        return { ok: false as const, error: authz.error, audit: authz.audit };
      }

      const targetRow = authz.usersById.get(input.targetUserId);
      if (!targetRow) {
        return {
          ok: false as const,
          error: new AuthHttpError(404, "NOT_FOUND", "Target user not found."),
          audit: null,
        };
      }
      if (targetRow.version !== input.expectedVersion) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "VERSION_CONFLICT",
            "Target user version mismatch.",
          ),
          audit: null,
        };
      }

      const liveGrantRows = await tx
        .select()
        .from(roleGrants)
        .where(
          and(
            eq(roleGrants.userId, input.targetUserId),
            isNull(roleGrants.revokedAt),
          ),
        )
        .orderBy(asc(roleGrants.id))
        .for("update");
      const liveGrants = liveGrantRows.map(toGrantRecord);

      const targetActor = toActorRecord(targetRow);
      const delegation = validateDelegatedGrantChange({
        actorId: authz.actor.id,
        actorGrant: authz.activeGrant,
        targetUser: targetActor,
        currentGrants: liveGrants,
        proposedGrants: input.grants,
      });

      if (!delegation.allowed) {
        return {
          ok: false as const,
          error: mapDenyDecisionToHttp(delegation),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "user.grants.propose",
            targetType: "user",
            targetId: input.targetUserId,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: delegation.code },
          },
        };
      }

      if (isGrantSetReductionOnly(liveGrants, input.grants)) {
        const proposedKeys = new Set(input.grants.map(normalizeGrantSpecKey));
        const revokedIds: string[] = [];
        const remainingIds: string[] = [];

        for (const existingRow of liveGrantRows) {
          const key = normalizeGrantSpecKey({
            role: existingRow.role as Role,
            scopeType: existingRow.scopeType as ScopeType,
            scopeKey: existingRow.scopeKey,
          });
          if (!proposedKeys.has(key)) {
            revokedIds.push(existingRow.id);
            await tx
              .update(roleGrants)
              .set({
                revokedAt: authz.now,
                revokedByUserId: authz.actor.id,
                updatedAt: authz.now,
                version: existingRow.version + 1,
              })
              .where(eq(roleGrants.id, existingRow.id));
          } else {
            remainingIds.push(existingRow.id);
          }
        }

        const nextHomeGrantId =
          targetActor.homeGrantId &&
          remainingIds.includes(targetActor.homeGrantId)
            ? targetActor.homeGrantId
            : (remainingIds[0] ?? null);
        const nextStatus: UserStatus =
          nextHomeGrantId === null ? "suspended" : targetActor.status;
        const nextEpoch = targetActor.authzEpoch + 1;
        const nextVersion = targetActor.version + 1;

        await tx
          .update(users)
          .set({
            homeGrantId: nextHomeGrantId,
            status: nextStatus,
            authzEpoch: nextEpoch,
            version: nextVersion,
            updatedAt: authz.now,
          })
          .where(eq(users.id, targetActor.id));

        await tx
          .update(sessions)
          .set({ revokedAt: authz.now, updatedAt: authz.now })
          .where(
            and(
              eq(sessions.userId, targetActor.id),
              isNull(sessions.revokedAt),
            ),
          );

        await tx
          .update(authorizationChanges)
          .set({
            decision: "cancelled",
            decisionReason: "Superseded by grant reduction.",
            decidedAt: authz.now,
          })
          .where(
            and(
              eq(authorizationChanges.targetUserId, targetActor.id),
              eq(authorizationChanges.decision, "pending"),
            ),
          );

        await recordAuditFailClosed(tx, {
          actorUserId: authz.actor.id,
          actorActiveGrantId: authz.activeGrant.id,
          actorActiveRole: authz.activeGrant.role,
          action: "user.grants.reduce",
          targetType: "user",
          targetId: targetActor.id,
          outcome: "allowed",
          traceId: ctx.requestId,
          redactedDiff: {
            revokedGrantIds: revokedIds,
            nextStatus,
            authzEpoch: nextEpoch,
            reason: input.reason,
          },
        });

        return {
          ok: true as const,
          data: {
            mode: "applied_immediately" as const,
            targetUserId: targetActor.id,
            authzEpoch: nextEpoch,
            version: nextVersion,
            status: nextStatus,
            revokedGrantIds: revokedIds,
          },
        };
      }

      const proposalPayload = {
        changeKind: "grant_set",
        targetUserId: targetActor.id,
        proposedGrants: input.grants,
        expectedUserVersion: targetActor.version,
        expectedAuthzEpoch: targetActor.authzEpoch,
      };
      const proposalHash = hashProposal(proposalPayload);
      const expiresAt = new Date(authz.now.getTime() + 24 * 60 * 60 * 1000);

      const [changeRow] = await tx
        .insert(authorizationChanges)
        .values({
          changeKind: "grant_set",
          targetUserId: targetActor.id,
          requesterUserId: authz.actor.id,
          requesterGrantId: authz.activeGrant.id,
          proposedGrants: input.grants,
          proposalHash,
          expectedUserVersion: targetActor.version,
          expectedAuthzEpoch: targetActor.authzEpoch,
          decision: "pending",
          reason: input.reason,
          expiresAt,
        })
        .returning();

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "user.grants.propose",
        targetType: "authorization_change",
        targetId: changeRow!.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          targetUserId: targetActor.id,
          proposalHash,
          expectedAuthzEpoch: targetActor.authzEpoch,
        },
      });

      return {
        ok: true as const,
        data: {
          mode: "pending_approval" as const,
          changeId: changeRow!.id,
          proposalHash,
          expectedUserVersion: targetActor.version,
          expectedAuthzEpoch: targetActor.authzEpoch,
          expiresAt: expiresAt.toISOString(),
        },
      };
    });

    if (!txResult.ok) {
      if (txResult.audit) {
        await recordAuditFailClosed(deps.db, txResult.audit);
      }
      throw txResult.error;
    }

    return txResult.data;
  }

  async function proposeOrApplyAccountPolicyChange(
    ctx: AuthenticatedContext,
    input: {
      targetUserId: string;
      accountTier: AccountTier;
      switchEligible: boolean;
      homeGrantId: string | null;
      reason: string;
      expectedVersion: number;
    },
  ) {
    const txResult = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, "roles.manage", {
        targetUserId: input.targetUserId,
        extraGrantIds: input.homeGrantId ? [input.homeGrantId] : [],
        requireStepUp: true,
        auditAction: "user.account_policy.propose",
        auditTargetType: "user",
        auditTargetId: input.targetUserId,
      });
      if (!authz.allowed) {
        return { ok: false as const, error: authz.error, audit: authz.audit };
      }

      const targetRow = authz.usersById.get(input.targetUserId);
      if (!targetRow) {
        return {
          ok: false as const,
          error: new AuthHttpError(404, "NOT_FOUND", "Target user not found."),
          audit: null,
        };
      }
      if (targetRow.version !== input.expectedVersion) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "VERSION_CONFLICT",
            "Target user version mismatch.",
          ),
          audit: null,
        };
      }

      const targetActor = toActorRecord(targetRow);
      const validation = validateAccountPolicyProposal({
        actorId: authz.actor.id,
        actorGrant: authz.activeGrant,
        targetUserId: targetActor.id,
        proposedTier: input.accountTier,
        proposedSwitchEligible: input.switchEligible,
      });

      if (!validation.allowed) {
        return {
          ok: false as const,
          error: mapDenyDecisionToHttp(validation),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "user.account_policy.propose",
            targetType: "user",
            targetId: targetActor.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: validation.code },
          },
        };
      }

      if (input.homeGrantId) {
        const homeGrantRow = authz.grantsById.get(input.homeGrantId);
        if (
          !homeGrantRow ||
          homeGrantRow.userId !== targetActor.id ||
          homeGrantRow.revokedAt !== null ||
          !canTierHoldRole(input.accountTier, homeGrantRow.role as Role)
        ) {
          return {
            ok: false as const,
            error: new AuthHttpError(
              422,
              "INVALID_HOME_GRANT",
              "homeGrantId must reference an active grant valid for the proposed tier.",
            ),
            audit: {
              actorUserId: authz.actor.id,
              actorActiveGrantId: authz.activeGrant.id,
              actorActiveRole: authz.activeGrant.role,
              action: "user.account_policy.propose",
              targetType: "user",
              targetId: targetActor.id,
              outcome: "denied" as const,
              traceId: ctx.requestId,
              redactedDiff: { code: "INVALID_HOME_GRANT" },
            },
          };
        }
      }

      const isReduction = isAccountPolicyReductionOnly({
        currentTier: targetActor.accountTier,
        currentSwitchEligible: targetActor.switchEligible,
        currentHomeGrantId: targetActor.homeGrantId,
        proposedTier: input.accountTier,
        proposedSwitchEligible: input.switchEligible,
        proposedHomeGrantId: input.homeGrantId,
      });

      if (isReduction) {
        const liveGrantRows = await tx
          .select()
          .from(roleGrants)
          .where(
            and(
              eq(roleGrants.userId, targetActor.id),
              isNull(roleGrants.revokedAt),
            ),
          )
          .orderBy(asc(roleGrants.id))
          .for("update");

        const validGrantIds: string[] = [];
        for (const grantRow of liveGrantRows) {
          if (!canTierHoldRole(input.accountTier, grantRow.role as Role)) {
            await tx
              .update(roleGrants)
              .set({
                revokedAt: authz.now,
                revokedByUserId: authz.actor.id,
                updatedAt: authz.now,
                version: grantRow.version + 1,
              })
              .where(eq(roleGrants.id, grantRow.id));
          } else {
            validGrantIds.push(grantRow.id);
          }
        }

        const nextHomeGrantId =
          input.homeGrantId && validGrantIds.includes(input.homeGrantId)
            ? input.homeGrantId
            : null;
        const nextStatus: UserStatus =
          nextHomeGrantId === null ? "suspended" : targetActor.status;
        const nextEpoch = targetActor.authzEpoch + 1;
        const nextVersion = targetActor.version + 1;

        await tx
          .update(users)
          .set({
            accountTier: input.accountTier,
            switchEligible: input.switchEligible,
            homeGrantId: nextHomeGrantId,
            status: nextStatus,
            authzEpoch: nextEpoch,
            version: nextVersion,
            updatedAt: authz.now,
          })
          .where(eq(users.id, targetActor.id));

        await tx
          .update(sessions)
          .set({ revokedAt: authz.now, updatedAt: authz.now })
          .where(
            and(
              eq(sessions.userId, targetActor.id),
              isNull(sessions.revokedAt),
            ),
          );

        await tx
          .update(authorizationChanges)
          .set({
            decision: "cancelled",
            decisionReason: "Superseded by account policy reduction.",
            decidedAt: authz.now,
          })
          .where(
            and(
              eq(authorizationChanges.targetUserId, targetActor.id),
              eq(authorizationChanges.decision, "pending"),
            ),
          );

        await recordAuditFailClosed(tx, {
          actorUserId: authz.actor.id,
          actorActiveGrantId: authz.activeGrant.id,
          actorActiveRole: authz.activeGrant.role,
          action: "user.account_policy.reduce",
          targetType: "user",
          targetId: targetActor.id,
          outcome: "allowed",
          traceId: ctx.requestId,
          redactedDiff: {
            priorTier: targetActor.accountTier,
            newTier: input.accountTier,
            priorSwitchEligible: targetActor.switchEligible,
            newSwitchEligible: input.switchEligible,
            authzEpoch: nextEpoch,
            reason: input.reason,
          },
        });

        return {
          ok: true as const,
          data: {
            mode: "applied_immediately" as const,
            targetUserId: targetActor.id,
            accountTier: input.accountTier,
            switchEligible: input.switchEligible,
            status: nextStatus,
            authzEpoch: nextEpoch,
            version: nextVersion,
          },
        };
      }

      const proposalPayload = {
        changeKind: "account_policy",
        targetUserId: targetActor.id,
        proposedTier: input.accountTier,
        proposedSwitchEligible: input.switchEligible,
        proposedHomeGrantId: input.homeGrantId,
        expectedUserVersion: targetActor.version,
        expectedAuthzEpoch: targetActor.authzEpoch,
      };
      const proposalHash = hashProposal(proposalPayload);
      const expiresAt = new Date(authz.now.getTime() + 24 * 60 * 60 * 1000);

      const [changeRow] = await tx
        .insert(authorizationChanges)
        .values({
          changeKind: "account_policy",
          targetUserId: targetActor.id,
          requesterUserId: authz.actor.id,
          requesterGrantId: authz.activeGrant.id,
          proposedTier: input.accountTier,
          proposedSwitchEligible: input.switchEligible,
          proposedHomeGrantId: input.homeGrantId,
          proposalHash,
          expectedUserVersion: targetActor.version,
          expectedAuthzEpoch: targetActor.authzEpoch,
          decision: "pending",
          reason: input.reason,
          expiresAt,
        })
        .returning();

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "user.account_policy.propose",
        targetType: "authorization_change",
        targetId: changeRow!.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          targetUserId: targetActor.id,
          proposedTier: input.accountTier,
          proposedSwitchEligible: input.switchEligible,
          proposalHash,
        },
      });

      return {
        ok: true as const,
        data: {
          mode: "pending_approval" as const,
          changeId: changeRow!.id,
          proposalHash,
          expectedUserVersion: targetActor.version,
          expectedAuthzEpoch: targetActor.authzEpoch,
          expiresAt: expiresAt.toISOString(),
        },
      };
    });

    if (!txResult.ok) {
      if (txResult.audit) {
        await recordAuditFailClosed(deps.db, txResult.audit);
      }
      throw txResult.error;
    }

    return txResult.data;
  }

  async function approveAuthorizationChange(
    ctx: AuthenticatedContext,
    input: {
      targetUserId: string;
      changeId: string;
      proposalHash: string;
      decision: "approved" | "rejected";
      reason?: string;
    },
  ) {
    const decisionAuditAction =
      input.decision === "rejected"
        ? "authorization_change.reject"
        : "authorization_change.approve";

    const txResult = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, "roles.manage", {
        targetUserId: input.targetUserId,
        requireStepUp: true,
        auditAction: decisionAuditAction,
        auditTargetType: "authorization_change",
        auditTargetId: input.changeId,
      });
      if (!authz.allowed) {
        return { ok: false as const, error: authz.error, audit: authz.audit };
      }

      const [changeRow] = await tx
        .select()
        .from(authorizationChanges)
        .where(eq(authorizationChanges.id, input.changeId))
        .for("update")
        .limit(1);

      if (!changeRow || changeRow.targetUserId !== input.targetUserId) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            404,
            "NOT_FOUND",
            "Authorization change proposal not found.",
          ),
          audit: null,
        };
      }
      if (changeRow.decision !== "pending") {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "APPROVAL_REPLAY",
            `Authorization change is already ${changeRow.decision}.`,
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "authorization_change",
            targetId: changeRow.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "APPROVAL_REPLAY" },
          },
        };
      }
      if (changeRow.proposalHash !== input.proposalHash) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "HASH_MISMATCH",
            "Proposal hash does not match the stored snapshot.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "authorization_change",
            targetId: changeRow.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "HASH_MISMATCH" },
          },
        };
      }
      if (
        authz.actor.id === changeRow.targetUserId ||
        authz.actor.id === changeRow.requesterUserId
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "SELF_ACTION_DENIED",
            "Approver must be distinct from both requester and target user.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "authorization_change",
            targetId: changeRow.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "SELF_ACTION_DENIED" },
          },
        };
      }

      if (
        changeRow.changeKind === "account_policy" &&
        authz.activeGrant.role !== "owner"
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Only an active Owner can decide account policy changes.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "authorization_change",
            targetId: changeRow.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "DELEGATION_DENIED" },
          },
        };
      }

      const targetRow = authz.usersById.get(changeRow.targetUserId);
      if (!targetRow) {
        return {
          ok: false as const,
          error: new AuthHttpError(404, "NOT_FOUND", "Target user not found."),
          audit: null,
        };
      }

      const liveGrantRows = await tx
        .select()
        .from(roleGrants)
        .where(
          and(
            eq(roleGrants.userId, targetRow.id),
            isNull(roleGrants.revokedAt),
          ),
        )
        .orderBy(asc(roleGrants.id))
        .for("update");
      const liveGrants = liveGrantRows.map(toGrantRecord);

      const decisionNow = nowFn();
      const postLockDecision = authorizeAction({
        actor: authz.actor,
        session: authz.session,
        activeGrant: authz.activeGrant,
        permission: "roles.manage",
        requireStepUp: true,
        now: decisionNow,
      });
      if (!postLockDecision.allowed) {
        return {
          ok: false as const,
          error: mapDenyDecisionToHttp(postLockDecision),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "authorization_change",
            targetId: changeRow.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: postLockDecision.code },
          },
        };
      }

      if (changeRow.expiresAt.getTime() <= decisionNow.getTime()) {
        await tx
          .update(authorizationChanges)
          .set({ decision: "expired", decidedAt: decisionNow })
          .where(eq(authorizationChanges.id, changeRow.id));
        await recordAuditFailClosed(tx, {
          actorUserId: authz.actor.id,
          actorActiveGrantId: authz.activeGrant.id,
          actorActiveRole: authz.activeGrant.role,
          action: decisionAuditAction,
          targetType: "authorization_change",
          targetId: changeRow.id,
          outcome: "denied",
          traceId: ctx.requestId,
          redactedDiff: { code: "PROPOSAL_EXPIRED" },
        });
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "PROPOSAL_EXPIRED",
            "Authorization change proposal has expired.",
          ),
          audit: null,
        };
      }

      if (
        targetRow.version !== changeRow.expectedUserVersion ||
        targetRow.authzEpoch !== changeRow.expectedAuthzEpoch
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "VERSION_CONFLICT",
            "Target user state changed since proposal creation.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "authorization_change",
            targetId: changeRow.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "VERSION_CONFLICT" },
          },
        };
      }

      const targetActor = toActorRecord(targetRow);
      const proposedSpecs = (changeRow.proposedGrants ??
        []) as ProposedGrantSpec[];

      if (changeRow.changeKind === "grant_set") {
        const delegation = validateDelegatedGrantChange({
          actorId: authz.actor.id,
          actorGrant: authz.activeGrant,
          targetUser: targetActor,
          currentGrants: liveGrants,
          proposedGrants: proposedSpecs,
        });
        if (!delegation.allowed) {
          return {
            ok: false as const,
            error: mapDenyDecisionToHttp(delegation),
            audit: {
              actorUserId: authz.actor.id,
              actorActiveGrantId: authz.activeGrant.id,
              actorActiveRole: authz.activeGrant.role,
              action: decisionAuditAction,
              targetType: "authorization_change",
              targetId: changeRow.id,
              outcome: "denied" as const,
              traceId: ctx.requestId,
              redactedDiff: { code: delegation.code },
            },
          };
        }
      }

      if (input.decision === "rejected") {
        await tx
          .update(authorizationChanges)
          .set({
            decision: "rejected",
            approverUserId: authz.actor.id,
            approverGrantId: authz.activeGrant.id,
            decisionReason: input.reason ?? "Rejected by independent approver.",
            decidedAt: decisionNow,
            version: changeRow.version + 1,
          })
          .where(eq(authorizationChanges.id, changeRow.id));

        await recordAuditFailClosed(tx, {
          actorUserId: authz.actor.id,
          actorActiveGrantId: authz.activeGrant.id,
          actorActiveRole: authz.activeGrant.role,
          action: "authorization_change.reject",
          targetType: "authorization_change",
          targetId: changeRow.id,
          outcome: "allowed",
          traceId: ctx.requestId,
          redactedDiff: {
            changeKind: changeRow.changeKind,
            targetUserId: changeRow.targetUserId,
          },
        });

        return {
          ok: true as const,
          data: {
            changeId: changeRow.id,
            decision: "rejected" as const,
          },
        };
      }

      const nextEpoch = targetActor.authzEpoch + 1;
      const nextVersion = targetActor.version + 1;

      if (changeRow.changeKind === "grant_set") {
        const existingByKey = new Map(
          liveGrantRows.map((row) => [
            normalizeGrantSpecKey({
              role: row.role as Role,
              scopeType: row.scopeType as ScopeType,
              scopeKey: row.scopeKey,
            }),
            row,
          ]),
        );

        const proposedKeys = new Set(proposedSpecs.map(normalizeGrantSpecKey));
        const activeIdsAfter: string[] = [];

        for (const [key, row] of existingByKey.entries()) {
          if (!proposedKeys.has(key)) {
            await tx
              .update(roleGrants)
              .set({
                revokedAt: decisionNow,
                revokedByUserId: authz.actor.id,
                updatedAt: decisionNow,
                version: row.version + 1,
              })
              .where(eq(roleGrants.id, row.id));
          } else {
            activeIdsAfter.push(row.id);
          }
        }

        for (const spec of proposedSpecs) {
          const key = normalizeGrantSpecKey(spec);
          if (!existingByKey.has(key)) {
            const [inserted] = await tx
              .insert(roleGrants)
              .values({
                userId: targetActor.id,
                role: spec.role,
                scopeType: spec.scopeType,
                scopeKey: spec.scopeKey,
                grantedByUserId: authz.actor.id,
              })
              .returning();
            if (inserted) activeIdsAfter.push(inserted.id);
          }
        }

        const nextHomeGrantId =
          targetActor.homeGrantId &&
          activeIdsAfter.includes(targetActor.homeGrantId)
            ? targetActor.homeGrantId
            : (activeIdsAfter[0] ?? null);

        await tx
          .update(users)
          .set({
            homeGrantId: nextHomeGrantId,
            status: nextHomeGrantId === null ? "suspended" : targetActor.status,
            authzEpoch: nextEpoch,
            version: nextVersion,
            updatedAt: decisionNow,
          })
          .where(eq(users.id, targetActor.id));
      } else {
        const nextTier = (changeRow.proposedTier ??
          targetActor.accountTier) as AccountTier;
        const nextSwitch =
          changeRow.proposedSwitchEligible ?? targetActor.switchEligible;

        const validGrantIds: string[] = [];
        for (const row of liveGrantRows) {
          if (!canTierHoldRole(nextTier, row.role as Role)) {
            await tx
              .update(roleGrants)
              .set({
                revokedAt: decisionNow,
                revokedByUserId: authz.actor.id,
                updatedAt: decisionNow,
                version: row.version + 1,
              })
              .where(eq(roleGrants.id, row.id));
          } else {
            validGrantIds.push(row.id);
          }
        }

        const requestedHome =
          changeRow.proposedHomeGrantId ?? targetActor.homeGrantId;
        const nextHomeGrantId =
          requestedHome && validGrantIds.includes(requestedHome)
            ? requestedHome
            : (validGrantIds[0] ?? null);

        await tx
          .update(users)
          .set({
            accountTier: nextTier,
            switchEligible: nextSwitch,
            homeGrantId: nextHomeGrantId,
            status: nextHomeGrantId === null ? "suspended" : targetActor.status,
            authzEpoch: nextEpoch,
            version: nextVersion,
            updatedAt: decisionNow,
          })
          .where(eq(users.id, targetActor.id));
      }

      await tx
        .update(sessions)
        .set({ revokedAt: decisionNow, updatedAt: decisionNow })
        .where(
          and(eq(sessions.userId, targetActor.id), isNull(sessions.revokedAt)),
        );

      await tx
        .update(authorizationChanges)
        .set({
          decision: "approved",
          approverUserId: authz.actor.id,
          approverGrantId: authz.activeGrant.id,
          decisionReason: input.reason ?? "Approved by independent approver.",
          decidedAt: decisionNow,
          version: changeRow.version + 1,
        })
        .where(eq(authorizationChanges.id, changeRow.id));

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "authorization_change.approve",
        targetType: "authorization_change",
        targetId: changeRow.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          changeKind: changeRow.changeKind,
          targetUserId: targetActor.id,
          requesterUserId: changeRow.requesterUserId,
          authzEpoch: nextEpoch,
          version: nextVersion,
        },
      });

      return {
        ok: true as const,
        data: {
          changeId: changeRow.id,
          decision: "approved" as const,
          authzEpoch: nextEpoch,
          version: nextVersion,
        },
      };
    });

    if (!txResult.ok) {
      if (txResult.audit) {
        await recordAuditFailClosed(deps.db, txResult.audit);
      }
      throw txResult.error;
    }

    return txResult.data;
  }

  async function listAuditEvents(
    ctx: AuthenticatedContext,
    input: { limit: number },
  ) {
    await authorizeCmsOperation(ctx, "audit.read", {
      targetType: "audit",
      targetId: "audit_events",
    });

    const isOwnOnly =
      ctx.activeGrant.role === "editor" ||
      ctx.activeGrant.role === "reporter" ||
      ctx.activeGrant.role === "marketing";

    let rows;
    if (isOwnOnly) {
      rows = await deps.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.actorUserId, ctx.actor.id))
        .orderBy(desc(auditEvents.createdAt))
        .limit(input.limit);
    } else if (ctx.activeGrant.role === "chief") {
      rows = await deps.db
        .select()
        .from(auditEvents)
        .where(
          or(
            eq(auditEvents.actorUserId, ctx.actor.id),
            inArray(auditEvents.targetType, [
              "article",
              "media",
              "taxonomy",
              "layout",
              "complaint",
              "legal",
              "editorial_profile",
            ]),
          ),
        )
        .orderBy(desc(auditEvents.createdAt))
        .limit(input.limit);
    } else if (
      ctx.activeGrant.role === "admin" &&
      ctx.activeGrant.scopeType === "desk"
    ) {
      rows = await deps.db
        .select()
        .from(auditEvents)
        .where(
          or(
            eq(auditEvents.actorUserId, ctx.actor.id),
            sql`${auditEvents.redactedDiff}->>'scopeKey' = ${ctx.activeGrant.scopeKey}`,
          ),
        )
        .orderBy(desc(auditEvents.createdAt))
        .limit(input.limit);
    } else {
      rows = await deps.db
        .select()
        .from(auditEvents)
        .orderBy(desc(auditEvents.createdAt))
        .limit(input.limit);
    }

    return rows.map((row) => ({
      id: row.id,
      actorUserId: row.actorUserId,
      actorActiveGrantId: row.actorActiveGrantId,
      actorActiveRole: row.actorActiveRole,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      outcome: row.outcome,
      traceId: row.traceId,
      redactedDiff: row.redactedDiff,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  function authorizeScopedObjectAccess<T>(
    ctx: AuthenticatedContext,
    permission: Permission,
    target: ObjectScopeTarget,
    resource: T | null,
  ): T {
    const decision = authorizeAction({
      actor: ctx.actor,
      session: ctx.session,
      activeGrant: ctx.activeGrant,
      permission,
      target,
      now: ctx.now,
    });
    if (!decision.allowed) {
      throw mapDenyDecisionToHttp(decision);
    }
    if (!resource) {
      throw new AuthHttpError(404, "NOT_FOUND", "Resource not found.");
    }
    return resource;
  }

  return {
    requireAuthenticatedSession,
    authorizeCmsOperation,
    authorizeScopedObjectAccess,
    bootstrapOwner,
    createInvitation,
    acceptInvitation,
    verifyStepUpMfa,
    getMe,
    switchActiveRole,
    proposeOrApplyGrantChange,
    proposeOrApplyAccountPolicyChange,
    approveAuthorizationChange,
    listAuditEvents,
  };
}

export type M01AuthService = ReturnType<typeof createM01AuthService>;

export { roleHasPermission };
