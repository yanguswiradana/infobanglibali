import "server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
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

    await deps.db
      .update(sessions)
      .set({ lastActivityAt: now, updatedAt: now })
      .where(eq(sessions.id, loaded.session.id));

    return {
      requestId,
      actor: loaded.actor,
      session: { ...loaded.session, lastActivityAt: now },
      activeGrant: loaded.activeGrant!,
      now,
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
      await recordAuthAuditEvent(deps.db, {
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
    const normalizedEmail = input.email.trim().toLowerCase();
    const requestId = input.requestId ?? randomUUID();
    const passwordHash = await hashPassword(input.password);
    const encryptedSecret = await symmetricEncrypt({
      key: deps.secret,
      data: input.totpSecret,
    });
    const encryptedBackupCodes = await symmetricEncrypt({
      key: deps.secret,
      data: JSON.stringify(input.backupCodes),
    });

    return deps.db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, normalizedEmail))
        .limit(1);
      if (existing.length > 0) {
        throw new AuthHttpError(409, "USER_EXISTS", "User already exists.");
      }

      const [userRow] = await tx
        .insert(users)
        .values({
          email: normalizedEmail,
          name: input.name.trim(),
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

      await recordAuthAuditEvent(tx, {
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
        userId: userRow.id,
        homeGrantId: grantRow.id,
      };
    });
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
    await authorizeCmsOperation(ctx, "users.invite", {
      targetType: "invitation",
      targetId: input.email,
    });

    if (input.homeGrantIndex >= input.grants.length) {
      throw new AuthHttpError(
        422,
        "INVALID_HOME_GRANT_INDEX",
        "homeGrantIndex must reference an item in grants.",
      );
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
      if (ctx.activeGrant.role === "admin") {
        if (ROLE_RANK[grant.role] >= ROLE_RANK.chief) {
          throw new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Admin can only invite lower roles (editor, reporter, marketing).",
          );
        }
        if (
          ctx.activeGrant.scopeType !== "org" &&
          grant.scopeKey !== ctx.activeGrant.scopeKey
        ) {
          throw new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Admin cannot invite grants outside delegated scope.",
          );
        }
      }
    }

    if (
      ctx.activeGrant.role === "admin" &&
      (ROLE_RANK[input.accountTier] >= ROLE_RANK.chief || input.switchEligible)
    ) {
      throw new AuthHttpError(
        403,
        "DELEGATION_DENIED",
        "Admin cannot invite upper tiers or switch-eligible accounts.",
      );
    }

    const existingUser = await deps.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, input.email))
      .limit(1);
    if (existingUser.length > 0) {
      throw new AuthHttpError(
        409,
        "USER_EXISTS",
        "Email is already registered.",
      );
    }

    const rawToken = generateOpaqueToken(32);
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(
      ctx.now.getTime() + input.expiresInHours * 60 * 60 * 1000,
    );

    const [invitation] = await deps.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(userInvitations)
        .values({
          email: input.email,
          name: input.name,
          tokenHash,
          invitedByUserId: ctx.actor.id,
          accountTier: input.accountTier,
          switchEligible: input.switchEligible,
          proposedGrants: input.grants,
          homeGrantIndex: input.homeGrantIndex,
          expiresAt,
        })
        .returning();

      if (!inserted[0]) {
        throw new Error("Failed to insert invitation.");
      }

      await recordAuthAuditEvent(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: "user.invitation.create",
        targetType: "invitation",
        targetId: inserted[0].id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          accountTier: input.accountTier,
          switchEligible: input.switchEligible,
          grantCount: input.grants.length,
        },
      });

      return inserted;
    });

    return {
      invitationId: invitation!.id,
      token: rawToken,
      email: invitation!.email,
      expiresAt: invitation!.expiresAt.toISOString(),
    };
  }

  async function acceptInvitation(input: {
    token: string;
    password: string;
    name?: string;
    requestId: string;
  }) {
    const tokenHash = hashToken(input.token);
    const now = nowFn();
    const passwordHash = await hashPassword(input.password);

    return deps.db.transaction(async (tx) => {
      const [invitation] = await tx
        .select()
        .from(userInvitations)
        .where(eq(userInvitations.tokenHash, tokenHash))
        .for("update")
        .limit(1);

      if (
        !invitation ||
        invitation.acceptedAt !== null ||
        invitation.revokedAt !== null ||
        invitation.expiresAt.getTime() <= now.getTime()
      ) {
        throw new AuthHttpError(
          400,
          "INVALID_INVITATION",
          "Invitation token is invalid, expired, or already used.",
        );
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
          acceptedAt: now,
          acceptedUserId: userRow.id,
          updatedAt: now,
          version: invitation.version + 1,
        })
        .where(eq(userInvitations.id, invitation.id));

      await recordAuthAuditEvent(tx, {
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
        userId: userRow.id,
        email: userRow.email,
        homeGrantId: homeGrant.id,
        mfaEnrollmentRequired: true,
      };
    });
  }

  async function verifyStepUpMfa(
    headers: Headers,
    input: { code?: string; backupCode?: string },
    requestId: string,
  ) {
    const ctx = await requireAuthenticatedSession(headers, requestId);
    const now = ctx.now;

    const [twoFactorRow] = await deps.db
      .select()
      .from(authTwoFactors)
      .where(eq(authTwoFactors.userId, ctx.actor.id))
      .limit(1);

    if (!twoFactorRow) {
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
      const nextFailures = twoFactorRow.failedVerificationCount + 1;
      const lockedUntil =
        nextFailures >= 5 ? new Date(now.getTime() + 15 * 60 * 1000) : null;
      await deps.db
        .update(authTwoFactors)
        .set({
          failedVerificationCount: nextFailures,
          lockedUntil,
        })
        .where(eq(authTwoFactors.id, twoFactorRow.id));

      await recordAuthAuditEvent(deps.db, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: "session.step_up.verify",
        targetType: "session",
        targetId: ctx.session.id,
        outcome: "denied",
        traceId: requestId,
        redactedDiff: {
          failedAttempts: nextFailures,
          locked: Boolean(lockedUntil),
        },
      });

      if (lockedUntil) {
        throw new AuthHttpError(
          429,
          "MFA_LOCKED",
          "Too many failed MFA attempts. Account MFA temporarily locked.",
        );
      }
      throw new AuthHttpError(401, "INVALID_MFA_CODE", "Invalid MFA code.");
    }

    const verifiedAt = nowFn();
    await deps.db.transaction(async (tx) => {
      await tx
        .update(authTwoFactors)
        .set({ failedVerificationCount: 0, lockedUntil: null })
        .where(eq(authTwoFactors.id, twoFactorRow.id));

      await tx
        .update(sessions)
        .set({ mfaVerifiedAt: verifiedAt, updatedAt: verifiedAt })
        .where(eq(sessions.id, ctx.session.id));

      await recordAuthAuditEvent(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
        action: "session.step_up.verify",
        targetType: "session",
        targetId: ctx.session.id,
        outcome: "allowed",
        traceId: requestId,
        redactedDiff: { method: input.code ? "totp" : "backup_code" },
      });
    });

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
    const maxAgeSeconds = Math.floor(
      (ctx.session.expiresAt.getTime() - ctx.now.getTime()) / 1000,
    );
    const newRawToken = generateOpaqueToken(32);

    const result = await deps.db.transaction(async (tx) => {
      const [userRow] = await tx
        .select()
        .from(users)
        .where(eq(users.id, ctx.actor.id))
        .for("update")
        .limit(1);

      const [sessionRow] = await tx
        .select()
        .from(sessions)
        .where(eq(sessions.id, ctx.session.id))
        .for("update")
        .limit(1);

      if (!userRow || !sessionRow) {
        throw new AuthHttpError(401, "UNAUTHENTICATED", "Session not found.");
      }

      const [currentGrantRow] = sessionRow.activeGrantId
        ? await tx
            .select()
            .from(roleGrants)
            .where(eq(roleGrants.id, sessionRow.activeGrantId))
            .limit(1)
        : [];

      const [targetGrantRow] = await tx
        .select()
        .from(roleGrants)
        .where(eq(roleGrants.id, input.grantId))
        .limit(1);

      const actor = toActorRecord(userRow);
      const session = toSessionRecord(sessionRow);
      const currentGrant = currentGrantRow
        ? toGrantRecord(currentGrantRow)
        : null;
      const targetGrant = targetGrantRow ? toGrantRecord(targetGrantRow) : null;

      const decision = evaluateRoleSwitch({
        actor,
        session,
        currentGrant,
        targetGrant,
        now: ctx.now,
      });

      if (!decision.allowed) {
        await recordAuthAuditEvent(tx, {
          actorUserId: actor.id,
          actorActiveGrantId: currentGrant?.id ?? null,
          actorActiveRole: currentGrant?.role ?? null,
          action: "session.active_role.switch",
          targetType: "role_grant",
          targetId: input.grantId,
          outcome: "denied",
          traceId: ctx.requestId,
          redactedDiff: { code: decision.code },
        });
        throw mapDenyDecisionToHttp(decision);
      }

      await tx
        .update(sessions)
        .set({ revokedAt: ctx.now, updatedAt: ctx.now })
        .where(eq(sessions.id, session.id));

      const [newSessionRow] = await tx
        .insert(sessions)
        .values({
          userId: actor.id,
          token: newRawToken,
          expiresAt: session.expiresAt,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          activeGrantId: targetGrant!.id,
          authzEpoch: actor.authzEpoch,
          mfaVerifiedAt: session.mfaVerifiedAt,
          lastActivityAt: ctx.now,
          revokedAt: null,
        })
        .returning();

      if (!newSessionRow) {
        throw new Error("Failed to rotate session.");
      }

      await recordAuthAuditEvent(tx, {
        actorUserId: actor.id,
        actorActiveGrantId: targetGrant!.id,
        actorActiveRole: targetGrant!.role,
        action: "session.active_role.switch",
        targetType: "session",
        targetId: newSessionRow.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          previousGrantId: currentGrant?.id ?? null,
          previousRole: currentGrant?.role ?? null,
          newGrantId: targetGrant!.id,
          newRole: targetGrant!.role,
          authzEpoch: actor.authzEpoch,
        },
      });

      return {
        newSessionId: newSessionRow.id,
        activeGrant: targetGrant!,
        authzEpoch: actor.authzEpoch,
      };
    });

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
      ...result,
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
    await authorizeCmsOperation(ctx, "roles.manage", {
      targetType: "user",
      targetId: input.targetUserId,
    });

    return deps.db.transaction(async (tx) => {
      const [targetRow] = await tx
        .select()
        .from(users)
        .where(eq(users.id, input.targetUserId))
        .for("update")
        .limit(1);

      if (!targetRow) {
        throw new AuthHttpError(404, "NOT_FOUND", "Target user not found.");
      }
      if (targetRow.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Target user version mismatch.",
        );
      }

      const targetActor = toActorRecord(targetRow);
      const delegation = validateDelegatedGrantChange({
        actorId: ctx.actor.id,
        actorGrant: ctx.activeGrant,
        targetUser: targetActor,
        proposedGrants: input.grants,
      });

      if (!delegation.allowed) {
        await recordAuthAuditEvent(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
          action: "user.grants.propose",
          targetType: "user",
          targetId: input.targetUserId,
          outcome: "denied",
          traceId: ctx.requestId,
          redactedDiff: { code: delegation.code },
        });
        throw mapDenyDecisionToHttp(delegation);
      }

      const liveGrantRows = await tx
        .select()
        .from(roleGrants)
        .where(
          and(
            eq(roleGrants.userId, input.targetUserId),
            isNull(roleGrants.revokedAt),
          ),
        );
      const liveGrants = liveGrantRows.map(toGrantRecord);

      if (isGrantSetReductionOnly(liveGrants, input.grants)) {
        const proposedKeys = new Set(input.grants.map(normalizeGrantSpecKey));
        const revokedIds: string[] = [];
        const remainingIds: string[] = [];

        for (const existing of liveGrants) {
          const key = normalizeGrantSpecKey({
            role: existing.role,
            scopeType: existing.scopeType,
            scopeKey: existing.scopeKey,
          });
          if (!proposedKeys.has(key)) {
            revokedIds.push(existing.id);
            await tx
              .update(roleGrants)
              .set({
                revokedAt: ctx.now,
                revokedByUserId: ctx.actor.id,
                updatedAt: ctx.now,
                version: 2,
              })
              .where(eq(roleGrants.id, existing.id));
          } else {
            remainingIds.push(existing.id);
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
            updatedAt: ctx.now,
          })
          .where(eq(users.id, targetActor.id));

        await tx
          .update(sessions)
          .set({ revokedAt: ctx.now, updatedAt: ctx.now })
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
            decidedAt: ctx.now,
          })
          .where(
            and(
              eq(authorizationChanges.targetUserId, targetActor.id),
              eq(authorizationChanges.decision, "pending"),
            ),
          );

        await recordAuthAuditEvent(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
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
          mode: "applied_immediately" as const,
          targetUserId: targetActor.id,
          authzEpoch: nextEpoch,
          version: nextVersion,
          status: nextStatus,
          revokedGrantIds: revokedIds,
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
      const expiresAt = new Date(ctx.now.getTime() + 24 * 60 * 60 * 1000);

      const [changeRow] = await tx
        .insert(authorizationChanges)
        .values({
          changeKind: "grant_set",
          targetUserId: targetActor.id,
          requesterUserId: ctx.actor.id,
          requesterGrantId: ctx.activeGrant.id,
          proposedGrants: input.grants,
          proposalHash,
          expectedUserVersion: targetActor.version,
          expectedAuthzEpoch: targetActor.authzEpoch,
          decision: "pending",
          reason: input.reason,
          expiresAt,
        })
        .returning();

      await recordAuthAuditEvent(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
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
        mode: "pending_approval" as const,
        changeId: changeRow!.id,
        proposalHash,
        expectedUserVersion: targetActor.version,
        expectedAuthzEpoch: targetActor.authzEpoch,
        expiresAt: expiresAt.toISOString(),
      };
    });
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
    await authorizeCmsOperation(ctx, "roles.manage", {
      requireStepUp: true,
      targetType: "user",
      targetId: input.targetUserId,
    });

    return deps.db.transaction(async (tx) => {
      const [targetRow] = await tx
        .select()
        .from(users)
        .where(eq(users.id, input.targetUserId))
        .for("update")
        .limit(1);

      if (!targetRow) {
        throw new AuthHttpError(404, "NOT_FOUND", "Target user not found.");
      }
      if (targetRow.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Target user version mismatch.",
        );
      }

      const targetActor = toActorRecord(targetRow);
      const validation = validateAccountPolicyProposal({
        actorId: ctx.actor.id,
        actorGrant: ctx.activeGrant,
        targetUserId: targetActor.id,
        proposedTier: input.accountTier,
        proposedSwitchEligible: input.switchEligible,
      });

      if (!validation.allowed) {
        await recordAuthAuditEvent(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
          action: "user.account_policy.propose",
          targetType: "user",
          targetId: targetActor.id,
          outcome: "denied",
          traceId: ctx.requestId,
          redactedDiff: { code: validation.code },
        });
        throw mapDenyDecisionToHttp(validation);
      }

      if (input.homeGrantId) {
        const [homeGrantRow] = await tx
          .select()
          .from(roleGrants)
          .where(
            and(
              eq(roleGrants.id, input.homeGrantId),
              eq(roleGrants.userId, targetActor.id),
              isNull(roleGrants.revokedAt),
            ),
          )
          .limit(1);
        if (
          !homeGrantRow ||
          !canTierHoldRole(input.accountTier, homeGrantRow.role as Role)
        ) {
          throw new AuthHttpError(
            422,
            "INVALID_HOME_GRANT",
            "homeGrantId must reference an active grant valid for the proposed tier.",
          );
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
          );

        const validGrantIds: string[] = [];
        for (const grantRow of liveGrantRows) {
          if (!canTierHoldRole(input.accountTier, grantRow.role as Role)) {
            await tx
              .update(roleGrants)
              .set({
                revokedAt: ctx.now,
                revokedByUserId: ctx.actor.id,
                updatedAt: ctx.now,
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
            updatedAt: ctx.now,
          })
          .where(eq(users.id, targetActor.id));

        await tx
          .update(sessions)
          .set({ revokedAt: ctx.now, updatedAt: ctx.now })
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
            decidedAt: ctx.now,
          })
          .where(
            and(
              eq(authorizationChanges.targetUserId, targetActor.id),
              eq(authorizationChanges.decision, "pending"),
            ),
          );

        await recordAuthAuditEvent(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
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
          mode: "applied_immediately" as const,
          targetUserId: targetActor.id,
          accountTier: input.accountTier,
          switchEligible: input.switchEligible,
          status: nextStatus,
          authzEpoch: nextEpoch,
          version: nextVersion,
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
      const expiresAt = new Date(ctx.now.getTime() + 24 * 60 * 60 * 1000);

      const [changeRow] = await tx
        .insert(authorizationChanges)
        .values({
          changeKind: "account_policy",
          targetUserId: targetActor.id,
          requesterUserId: ctx.actor.id,
          requesterGrantId: ctx.activeGrant.id,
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

      await recordAuthAuditEvent(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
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
        mode: "pending_approval" as const,
        changeId: changeRow!.id,
        proposalHash,
        expectedUserVersion: targetActor.version,
        expectedAuthzEpoch: targetActor.authzEpoch,
        expiresAt: expiresAt.toISOString(),
      };
    });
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
    await authorizeCmsOperation(ctx, "roles.manage", {
      requireStepUp: true,
      targetType: "authorization_change",
      targetId: input.changeId,
    });

    return deps.db.transaction(async (tx) => {
      const [changeRow] = await tx
        .select()
        .from(authorizationChanges)
        .where(eq(authorizationChanges.id, input.changeId))
        .for("update")
        .limit(1);

      if (!changeRow || changeRow.targetUserId !== input.targetUserId) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "Authorization change proposal not found.",
        );
      }
      if (changeRow.decision !== "pending") {
        throw new AuthHttpError(
          409,
          "APPROVAL_REPLAY",
          `Authorization change is already ${changeRow.decision}.`,
        );
      }
      if (changeRow.expiresAt.getTime() <= ctx.now.getTime()) {
        await tx
          .update(authorizationChanges)
          .set({ decision: "expired", decidedAt: ctx.now })
          .where(eq(authorizationChanges.id, changeRow.id));
        throw new AuthHttpError(
          409,
          "PROPOSAL_EXPIRED",
          "Authorization change proposal has expired.",
        );
      }
      if (changeRow.proposalHash !== input.proposalHash) {
        throw new AuthHttpError(
          409,
          "HASH_MISMATCH",
          "Proposal hash does not match the stored snapshot.",
        );
      }
      if (
        ctx.actor.id === changeRow.targetUserId ||
        ctx.actor.id === changeRow.requesterUserId
      ) {
        await recordAuthAuditEvent(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
          action: "authorization_change.approve",
          targetType: "authorization_change",
          targetId: changeRow.id,
          outcome: "denied",
          traceId: ctx.requestId,
          redactedDiff: { code: "SELF_ACTION_DENIED" },
        });
        throw new AuthHttpError(
          403,
          "SELF_ACTION_DENIED",
          "Approver must be distinct from both requester and target user.",
        );
      }

      if (
        changeRow.changeKind === "account_policy" &&
        ctx.activeGrant.role !== "owner"
      ) {
        throw new AuthHttpError(
          403,
          "DELEGATION_DENIED",
          "Only an active Owner can approve account policy changes.",
        );
      }

      if (input.decision === "rejected") {
        await tx
          .update(authorizationChanges)
          .set({
            decision: "rejected",
            approverUserId: ctx.actor.id,
            approverGrantId: ctx.activeGrant.id,
            decisionReason: input.reason ?? "Rejected by independent approver.",
            decidedAt: ctx.now,
            version: changeRow.version + 1,
          })
          .where(eq(authorizationChanges.id, changeRow.id));

        await recordAuthAuditEvent(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: ctx.activeGrant.id,
          actorActiveRole: ctx.activeGrant.role,
          action: "authorization_change.reject",
          targetType: "authorization_change",
          targetId: changeRow.id,
          outcome: "allowed",
          traceId: ctx.requestId,
          redactedDiff: { targetUserId: changeRow.targetUserId },
        });

        return {
          changeId: changeRow.id,
          decision: "rejected" as const,
        };
      }

      const [targetRow] = await tx
        .select()
        .from(users)
        .where(eq(users.id, changeRow.targetUserId))
        .for("update")
        .limit(1);

      if (!targetRow) {
        throw new AuthHttpError(404, "NOT_FOUND", "Target user not found.");
      }
      if (
        targetRow.version !== changeRow.expectedUserVersion ||
        targetRow.authzEpoch !== changeRow.expectedAuthzEpoch
      ) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Target user state changed since proposal creation.",
        );
      }

      const targetActor = toActorRecord(targetRow);
      const nextEpoch = targetActor.authzEpoch + 1;
      const nextVersion = targetActor.version + 1;

      if (changeRow.changeKind === "grant_set") {
        const proposedSpecs = (changeRow.proposedGrants ??
          []) as ProposedGrantSpec[];
        const delegation = validateDelegatedGrantChange({
          actorId: ctx.actor.id,
          actorGrant: ctx.activeGrant,
          targetUser: targetActor,
          proposedGrants: proposedSpecs,
        });
        if (!delegation.allowed) {
          throw mapDenyDecisionToHttp(delegation);
        }

        const liveGrantRows = await tx
          .select()
          .from(roleGrants)
          .where(
            and(
              eq(roleGrants.userId, targetActor.id),
              isNull(roleGrants.revokedAt),
            ),
          );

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
                revokedAt: ctx.now,
                revokedByUserId: ctx.actor.id,
                updatedAt: ctx.now,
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
                grantedByUserId: ctx.actor.id,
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
            updatedAt: ctx.now,
          })
          .where(eq(users.id, targetActor.id));
      } else {
        const nextTier = (changeRow.proposedTier ??
          targetActor.accountTier) as AccountTier;
        const nextSwitch =
          changeRow.proposedSwitchEligible ?? targetActor.switchEligible;
        const liveGrantRows = await tx
          .select()
          .from(roleGrants)
          .where(
            and(
              eq(roleGrants.userId, targetActor.id),
              isNull(roleGrants.revokedAt),
            ),
          );

        const validGrantIds: string[] = [];
        for (const row of liveGrantRows) {
          if (!canTierHoldRole(nextTier, row.role as Role)) {
            await tx
              .update(roleGrants)
              .set({
                revokedAt: ctx.now,
                revokedByUserId: ctx.actor.id,
                updatedAt: ctx.now,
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
            updatedAt: ctx.now,
          })
          .where(eq(users.id, targetActor.id));
      }

      await tx
        .update(sessions)
        .set({ revokedAt: ctx.now, updatedAt: ctx.now })
        .where(
          and(eq(sessions.userId, targetActor.id), isNull(sessions.revokedAt)),
        );

      await tx
        .update(authorizationChanges)
        .set({
          decision: "approved",
          approverUserId: ctx.actor.id,
          approverGrantId: ctx.activeGrant.id,
          decisionReason: input.reason ?? "Approved by independent approver.",
          decidedAt: ctx.now,
          version: changeRow.version + 1,
        })
        .where(eq(authorizationChanges.id, changeRow.id));

      await recordAuthAuditEvent(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: ctx.activeGrant.id,
        actorActiveRole: ctx.activeGrant.role,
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
        changeId: changeRow.id,
        decision: "approved" as const,
        authzEpoch: nextEpoch,
        version: nextVersion,
      };
    });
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
      ctx.activeGrant.role === "reporter" ||
      ctx.activeGrant.role === "marketing";

    const rows = isOwnOnly
      ? await deps.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.actorUserId, ctx.actor.id))
          .orderBy(desc(auditEvents.createdAt))
          .limit(input.limit)
      : await deps.db
          .select()
          .from(auditEvents)
          .orderBy(desc(auditEvents.createdAt))
          .limit(input.limit);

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
