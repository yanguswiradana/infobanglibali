export const ROLES = [
  "owner",
  "admin",
  "chief",
  "editor",
  "reporter",
  "marketing",
] as const;

export type Role = (typeof ROLES)[number];

export const ACCOUNT_TIERS = ROLES;
export type AccountTier = Role;

export const USER_STATUSES = [
  "invited",
  "active",
  "suspended",
  "revoked",
] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const SCOPE_TYPES = [
  "org",
  "desk",
  "own",
  "commercial",
  "technical",
  "assigned",
] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];

export const PERMISSIONS = [
  "users.invite",
  "roles.manage",
  "article.read",
  "article.create",
  "article.edit",
  "article.submit",
  "article.assign",
  "article.review",
  "article.approve.standard",
  "article.approve.high",
  "article.publish",
  "article.schedule",
  "article.withdraw",
  "correction.manage",
  "media.read",
  "media.upload",
  "media.edit",
  "media.archive",
  "taxonomy.read",
  "taxonomy.suggest",
  "taxonomy.create",
  "taxonomy.edit",
  "taxonomy.merge.propose",
  "taxonomy.merge",
  "taxonomy.publish",
  "layout.read",
  "layout.edit",
  "layout.approve",
  "layout.publish",
  "breaking.manage",
  "ads.edit",
  "ads.approve",
  "ads.activate",
  "legal.read",
  "legal.edit",
  "legal.approve",
  "legal.publish",
  "company.manage",
  "editorial_profiles.manage",
  "complaints.read",
  "complaints.manage",
  "privacy.manage",
  "settings.manage",
  "settings.approve",
  "system.health",
  "audit.read",
  "system.freeze",
  "system.unfreeze",
  "system.unfreeze.approve",
  "notifications.read",
  "preferences.manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const SESSION_ABSOLUTE_LIFETIME_MS = 12 * 60 * 60 * 1000;
export const STEP_UP_FRESHNESS_WINDOW_MS = 5 * 60 * 1000;

export const ROLE_RANK: Readonly<Record<Role, number>> = Object.freeze({
  owner: 60,
  admin: 50,
  chief: 40,
  editor: 30,
  reporter: 20,
  marketing: 10,
});

const TIER_ALLOWED_ROLES: Readonly<Record<AccountTier, readonly Role[]>> =
  Object.freeze({
    owner: ["owner", "admin", "chief", "editor", "reporter", "marketing"],
    admin: ["admin", "editor", "reporter", "marketing"],
    chief: ["chief", "editor", "reporter"],
    editor: ["editor"],
    reporter: ["reporter"],
    marketing: ["marketing"],
  });

const SWITCH_ELIGIBLE_TIERS: ReadonlySet<AccountTier> = new Set([
  "owner",
  "admin",
  "chief",
]);

const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> =
  Object.freeze({
    owner: new Set<Permission>([
      "users.invite",
      "roles.manage",
      "article.read",
      "media.read",
      "taxonomy.read",
      "taxonomy.suggest",
      "layout.read",
      "ads.approve",
      "legal.read",
      "legal.approve",
      "legal.publish",
      "company.manage",
      "editorial_profiles.manage",
      "complaints.read",
      "complaints.manage",
      "privacy.manage",
      "settings.manage",
      "settings.approve",
      "system.health",
      "audit.read",
      "system.freeze",
      "system.unfreeze",
      "system.unfreeze.approve",
      "notifications.read",
      "preferences.manage",
    ]),
    admin: new Set<Permission>([
      "users.invite",
      "roles.manage",
      "article.read",
      "media.read",
      "media.upload",
      "media.edit",
      "media.archive",
      "taxonomy.read",
      "taxonomy.suggest",
      "taxonomy.create",
      "taxonomy.edit",
      "taxonomy.merge.propose",
      "layout.read",
      "layout.edit",
      "ads.edit",
      "legal.read",
      "legal.edit",
      "company.manage",
      "editorial_profiles.manage",
      "complaints.read",
      "complaints.manage",
      "privacy.manage",
      "settings.manage",
      "system.health",
      "audit.read",
      "system.freeze",
      "system.unfreeze",
      "notifications.read",
      "preferences.manage",
    ]),
    chief: new Set<Permission>([
      "article.read",
      "article.create",
      "article.edit",
      "article.submit",
      "article.assign",
      "article.review",
      "article.approve.standard",
      "article.approve.high",
      "article.publish",
      "article.schedule",
      "article.withdraw",
      "correction.manage",
      "media.read",
      "media.upload",
      "media.edit",
      "media.archive",
      "taxonomy.read",
      "taxonomy.suggest",
      "taxonomy.create",
      "taxonomy.edit",
      "taxonomy.merge.propose",
      "taxonomy.merge",
      "taxonomy.publish",
      "layout.read",
      "layout.edit",
      "layout.approve",
      "layout.publish",
      "breaking.manage",
      "ads.approve",
      "legal.read",
      "legal.edit",
      "legal.approve",
      "legal.publish",
      "company.manage",
      "editorial_profiles.manage",
      "complaints.read",
      "complaints.manage",
      "settings.manage",
      "settings.approve",
      "system.health",
      "audit.read",
      "system.freeze",
      "system.unfreeze",
      "system.unfreeze.approve",
      "notifications.read",
      "preferences.manage",
    ]),
    editor: new Set<Permission>([
      "article.read",
      "article.create",
      "article.edit",
      "article.submit",
      "article.assign",
      "article.review",
      "article.approve.standard",
      "article.publish",
      "article.schedule",
      "correction.manage",
      "media.read",
      "media.upload",
      "media.edit",
      "taxonomy.read",
      "taxonomy.suggest",
      "taxonomy.create",
      "taxonomy.edit",
      "layout.read",
      "layout.edit",
      "legal.read",
      "legal.edit",
      "complaints.read",
      "complaints.manage",
      "system.health",
      "audit.read",
      "notifications.read",
      "preferences.manage",
    ]),
    reporter: new Set<Permission>([
      "article.read",
      "article.create",
      "article.edit",
      "article.submit",
      "media.read",
      "media.upload",
      "media.edit",
      "taxonomy.read",
      "taxonomy.suggest",
      "system.health",
      "audit.read",
      "notifications.read",
      "preferences.manage",
    ]),
    marketing: new Set<Permission>([
      "article.read",
      "media.read",
      "media.upload",
      "media.edit",
      "ads.edit",
      "ads.activate",
      "complaints.read",
      "complaints.manage",
      "system.health",
      "audit.read",
      "notifications.read",
      "preferences.manage",
    ]),
  });

export interface GrantRecord {
  id: string;
  userId: string;
  role: Role;
  scopeType: ScopeType;
  scopeKey: string;
  revokedAt: Date | null;
}

export interface AuthActor {
  id: string;
  status: UserStatus;
  accountTier: AccountTier;
  switchEligible: boolean;
  homeGrantId: string | null;
  authzEpoch: number;
  twoFactorEnabled: boolean;
}

export interface AuthSessionState {
  id: string;
  userId: string;
  activeGrantId: string | null;
  authzEpoch: number;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  lastActivityAt: Date;
  mfaVerifiedAt: Date | null;
  revokedAt: Date | null;
}

export interface ObjectScopeTarget {
  ownerId?: string;
  deskKey?: string;
  assigneeIds?: readonly string[];
  commercialCampaignId?: string;
  caseAssigneeIds?: readonly string[];
  isOwnSelf?: boolean;
}

export type AuthzDenyCode =
  | "UNAUTHENTICATED"
  | "ACCOUNT_INACTIVE"
  | "MFA_REQUIRED"
  | "SESSION_EXPIRED"
  | "SESSION_IDLE_EXPIRED"
  | "SESSION_REVOKED"
  | "STALE_EPOCH"
  | "GRANT_MISSING"
  | "GRANT_REVOKED"
  | "TIER_VIOLATION"
  | "SWITCH_NOT_ELIGIBLE"
  | "STEP_UP_REQUIRED"
  | "PERMISSION_DENIED"
  | "SCOPE_DENIED"
  | "SELF_ACTION_DENIED"
  | "DELEGATION_DENIED";

export type AuthzDecision =
  { allowed: true } | { allowed: false; code: AuthzDenyCode; reason: string };

export function canTierHoldRole(tier: AccountTier, role: Role): boolean {
  return TIER_ALLOWED_ROLES[tier].includes(role);
}

export function canTierSwitch(tier: AccountTier): boolean {
  return SWITCH_ELIGIBLE_TIERS.has(tier);
}

export function isAccountSwitchEligible(actor: {
  accountTier: AccountTier;
  switchEligible: boolean;
}): boolean {
  return actor.switchEligible && canTierSwitch(actor.accountTier);
}

export function roleHasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function isStepUpFresh(
  mfaVerifiedAt: Date | null,
  now: Date = new Date(),
): boolean {
  if (!mfaVerifiedAt) return false;
  const elapsed = now.getTime() - mfaVerifiedAt.getTime();
  return elapsed >= 0 && elapsed <= STEP_UP_FRESHNESS_WINDOW_MS;
}

export function validateSessionState(
  actor: AuthActor,
  session: AuthSessionState,
  activeGrant: GrantRecord | null,
  now: Date = new Date(),
): AuthzDecision {
  if (actor.status !== "active") {
    return {
      allowed: false,
      code: "ACCOUNT_INACTIVE",
      reason: "User account is not active.",
    };
  }
  if (!actor.twoFactorEnabled) {
    return {
      allowed: false,
      code: "MFA_REQUIRED",
      reason: "Staff MFA enrollment is required.",
    };
  }
  if (session.userId !== actor.id) {
    return {
      allowed: false,
      code: "UNAUTHENTICATED",
      reason: "Session does not belong to actor.",
    };
  }
  if (session.revokedAt !== null) {
    return {
      allowed: false,
      code: "SESSION_REVOKED",
      reason: "Session has been revoked.",
    };
  }
  if (
    session.absoluteExpiresAt.getTime() <= now.getTime() ||
    session.expiresAt.getTime() <= now.getTime()
  ) {
    return {
      allowed: false,
      code: "SESSION_EXPIRED",
      reason: "Session absolute lifetime exceeded.",
    };
  }
  if (
    now.getTime() - session.lastActivityAt.getTime() >
    SESSION_IDLE_TIMEOUT_MS
  ) {
    return {
      allowed: false,
      code: "SESSION_IDLE_EXPIRED",
      reason: "Session idle timeout exceeded.",
    };
  }
  if (session.authzEpoch !== actor.authzEpoch) {
    return {
      allowed: false,
      code: "STALE_EPOCH",
      reason: "Authorization state changed; re-authentication required.",
    };
  }
  if (!session.activeGrantId || !activeGrant) {
    return {
      allowed: false,
      code: "GRANT_MISSING",
      reason: "No active role grant bound to session.",
    };
  }
  if (
    activeGrant.userId !== actor.id ||
    activeGrant.id !== session.activeGrantId
  ) {
    return {
      allowed: false,
      code: "GRANT_MISSING",
      reason: "Active grant mismatch.",
    };
  }
  if (activeGrant.revokedAt !== null) {
    return {
      allowed: false,
      code: "GRANT_REVOKED",
      reason: "Active role grant has been revoked.",
    };
  }
  if (!canTierHoldRole(actor.accountTier, activeGrant.role)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Active grant role exceeds account tier.",
    };
  }
  return { allowed: true };
}

export function grantCoversObjectScope(
  actorId: string,
  grant: GrantRecord,
  target?: ObjectScopeTarget,
): boolean {
  if (!target) return true;
  if (target.isOwnSelf && grant.scopeType !== "org") return true;

  switch (grant.scopeType) {
    case "org":
      return true;
    case "desk":
      return Boolean(target.deskKey && grant.scopeKey === target.deskKey);
    case "own":
      return Boolean(target.ownerId && target.ownerId === actorId);
    case "assigned":
      return Boolean(
        target.assigneeIds && target.assigneeIds.includes(actorId),
      );
    case "commercial":
      return Boolean(
        target.commercialCampaignId ||
        (target.caseAssigneeIds && target.caseAssigneeIds.includes(actorId)),
      );
    case "technical":
      return Boolean(
        target.caseAssigneeIds
          ? target.caseAssigneeIds.includes(actorId)
          : !target.ownerId,
      );
    default:
      return false;
  }
}

export function authorizeAction(params: {
  actor: AuthActor;
  session: AuthSessionState;
  activeGrant: GrantRecord | null;
  permission: Permission;
  target?: ObjectScopeTarget;
  requireStepUp?: boolean;
  now?: Date;
}): AuthzDecision {
  const now = params.now ?? new Date();
  const base = validateSessionState(
    params.actor,
    params.session,
    params.activeGrant,
    now,
  );
  if (!base.allowed) return base;

  const grant = params.activeGrant!;
  if (!roleHasPermission(grant.role, params.permission)) {
    return {
      allowed: false,
      code: "PERMISSION_DENIED",
      reason: `Active role ${grant.role} lacks permission ${params.permission}.`,
    };
  }

  if (
    params.requireStepUp &&
    !isStepUpFresh(params.session.mfaVerifiedAt, now)
  ) {
    return {
      allowed: false,
      code: "STEP_UP_REQUIRED",
      reason: "Fresh MFA step-up verification is required.",
    };
  }

  if (!grantCoversObjectScope(params.actor.id, grant, params.target)) {
    return {
      allowed: false,
      code: "SCOPE_DENIED",
      reason: "Active grant scope does not cover target object.",
    };
  }

  return { allowed: true };
}

export function evaluateRoleSwitch(params: {
  actor: AuthActor;
  session: AuthSessionState;
  currentGrant: GrantRecord | null;
  targetGrant: GrantRecord | null;
  now?: Date;
}): AuthzDecision {
  const now = params.now ?? new Date();
  const base = validateSessionState(
    params.actor,
    params.session,
    params.currentGrant,
    now,
  );
  if (!base.allowed) return base;

  if (!isAccountSwitchEligible(params.actor)) {
    return {
      allowed: false,
      code: "SWITCH_NOT_ELIGIBLE",
      reason: "Account is fixed-role and not eligible for role switching.",
    };
  }

  const target = params.targetGrant;
  if (!target || target.userId !== params.actor.id) {
    return {
      allowed: false,
      code: "GRANT_MISSING",
      reason: "Target grant does not exist for this account.",
    };
  }
  if (target.revokedAt !== null) {
    return {
      allowed: false,
      code: "GRANT_REVOKED",
      reason: "Target grant has been revoked.",
    };
  }
  if (!canTierHoldRole(params.actor.accountTier, target.role)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Target grant role is not permitted for account tier.",
    };
  }

  const current = params.currentGrant!;
  const isElevationOrAmbiguous =
    ROLE_RANK[target.role] > ROLE_RANK[current.role] ||
    (target.role === current.role && target.scopeKey !== current.scopeKey) ||
    (target.scopeType === "org" && current.scopeType !== "org");

  if (
    isElevationOrAmbiguous &&
    !isStepUpFresh(params.session.mfaVerifiedAt, now)
  ) {
    return {
      allowed: false,
      code: "STEP_UP_REQUIRED",
      reason: "Fresh MFA step-up is required before elevating active role.",
    };
  }

  return { allowed: true };
}

export interface ProposedGrantSpec {
  role: Role;
  scopeType: ScopeType;
  scopeKey: string;
}

export function normalizeGrantSpecKey(spec: ProposedGrantSpec): string {
  return `${spec.role}::${spec.scopeType}::${spec.scopeKey}`;
}

export function isGrantSetReductionOnly(
  currentGrants: readonly GrantRecord[],
  proposedGrants: readonly ProposedGrantSpec[],
): boolean {
  const currentKeys = new Set(
    currentGrants
      .filter((g) => g.revokedAt === null)
      .map((g) =>
        normalizeGrantSpecKey({
          role: g.role,
          scopeType: g.scopeType,
          scopeKey: g.scopeKey,
        }),
      ),
  );
  for (const proposed of proposedGrants) {
    if (!currentKeys.has(normalizeGrantSpecKey(proposed))) {
      return false;
    }
  }
  return true;
}

export function validateDelegatedGrantChange(params: {
  actorId: string;
  actorGrant: GrantRecord;
  targetUser: AuthActor;
  currentGrants?: readonly GrantRecord[];
  proposedGrants: readonly ProposedGrantSpec[];
}): AuthzDecision {
  if (params.actorId === params.targetUser.id) {
    return {
      allowed: false,
      code: "SELF_ACTION_DENIED",
      reason: "Actors cannot manage their own grants.",
    };
  }
  if (!roleHasPermission(params.actorGrant.role, "roles.manage")) {
    return {
      allowed: false,
      code: "PERMISSION_DENIED",
      reason: "Active role cannot manage grants.",
    };
  }

  for (const grant of params.proposedGrants) {
    if (!canTierHoldRole(params.targetUser.accountTier, grant.role)) {
      return {
        allowed: false,
        code: "TIER_VIOLATION",
        reason: `Role ${grant.role} is invalid for target tier ${params.targetUser.accountTier}.`,
      };
    }
  }

  if (params.actorGrant.role === "owner") {
    return { allowed: true };
  }

  if (params.actorGrant.role === "admin") {
    if (ROLE_RANK[params.targetUser.accountTier] >= ROLE_RANK.admin) {
      return {
        allowed: false,
        code: "DELEGATION_DENIED",
        reason: "Admin cannot manage equal or higher tier accounts.",
      };
    }

    const currentGrants = (params.currentGrants ?? []).filter(
      (g) => g.revokedAt === null,
    );
    for (const grant of currentGrants) {
      if (ROLE_RANK[grant.role] >= ROLE_RANK.chief) {
        return {
          allowed: false,
          code: "DELEGATION_DENIED",
          reason: "Admin cannot manage Owner, Chief, or Admin grants.",
        };
      }
      if (
        params.actorGrant.scopeType !== "org" &&
        grant.scopeKey !== params.actorGrant.scopeKey
      ) {
        return {
          allowed: false,
          code: "DELEGATION_DENIED",
          reason:
            "Admin cannot modify or revoke grants outside delegated scope.",
        };
      }
    }

    for (const grant of params.proposedGrants) {
      if (ROLE_RANK[grant.role] >= ROLE_RANK.chief) {
        return {
          allowed: false,
          code: "DELEGATION_DENIED",
          reason: "Admin cannot assign Owner, Chief, or Admin grants.",
        };
      }
      if (
        params.actorGrant.scopeType !== "org" &&
        grant.scopeKey !== params.actorGrant.scopeKey
      ) {
        return {
          allowed: false,
          code: "DELEGATION_DENIED",
          reason: "Admin cannot assign grants outside delegated scope.",
        };
      }
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    code: "PERMISSION_DENIED",
    reason: "Only Owner or delegated Admin can manage grants.",
  };
}

export function validateAccountPolicyProposal(params: {
  actorId: string;
  actorGrant: GrantRecord;
  targetUserId: string;
  proposedTier: AccountTier;
  proposedSwitchEligible: boolean;
}): AuthzDecision {
  if (params.actorId === params.targetUserId) {
    return {
      allowed: false,
      code: "SELF_ACTION_DENIED",
      reason:
        "Owner cannot modify their own account tier or switch eligibility.",
    };
  }
  if (params.actorGrant.role !== "owner") {
    return {
      allowed: false,
      code: "DELEGATION_DENIED",
      reason:
        "Only an active Owner can manage account tier and switch eligibility.",
    };
  }
  if (params.proposedSwitchEligible && !canTierSwitch(params.proposedTier)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: `Tier ${params.proposedTier} cannot hold switch eligibility.`,
    };
  }
  return { allowed: true };
}

export function isAccountPolicyReductionOnly(params: {
  currentTier: AccountTier;
  currentSwitchEligible: boolean;
  currentHomeGrantId: string | null;
  proposedTier: AccountTier;
  proposedSwitchEligible: boolean;
  proposedHomeGrantId: string | null;
}): boolean {
  if (ROLE_RANK[params.proposedTier] > ROLE_RANK[params.currentTier]) {
    return false;
  }
  if (!params.currentSwitchEligible && params.proposedSwitchEligible) {
    return false;
  }
  if (
    params.proposedHomeGrantId !== params.currentHomeGrantId &&
    params.proposedHomeGrantId !== null
  ) {
    return false;
  }
  return true;
}

export function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableSortValue(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = stableSortValue(record[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalProposalJson(payload: unknown): string {
  return JSON.stringify(stableSortValue(payload));
}
