export const ROLES = ["owner", "admin", "staff"] as const;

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
  "governance.confirm",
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
  owner: 30,
  admin: 20,
  staff: 10,
});

const TIER_ALLOWED_ROLES: Readonly<Record<AccountTier, readonly Role[]>> =
  Object.freeze({
    owner: ["owner", "admin", "staff"],
    admin: ["admin"],
    staff: ["staff"],
  });

const SWITCH_ELIGIBLE_TIERS: ReadonlySet<AccountTier> = new Set(["owner"]);

const ROLE_ALLOWED_SCOPE_TYPES: Readonly<Record<Role, ReadonlySet<ScopeType>>> =
  Object.freeze({
    owner: new Set<ScopeType>(["org"]),
    admin: new Set<ScopeType>(["org", "desk"]),
    staff: new Set<ScopeType>(["own", "assigned", "desk", "commercial"]),
  });

const CASE_ASSIGNED_PERMISSIONS: ReadonlySet<Permission> = new Set([
  "complaints.read",
  "complaints.manage",
  "privacy.manage",
]);

const COMMERCIAL_PERMISSIONS: ReadonlySet<Permission> = new Set([
  "ads.edit",
  "ads.approve",
  "ads.activate",
]);

const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> =
  Object.freeze({
    owner: new Set<Permission>([
      "users.invite",
      "roles.manage",
      "article.read",
      "media.read",
      "taxonomy.read",
      "layout.read",
      "ads.approve",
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
    ]),
    admin: new Set<Permission>([
      "governance.confirm",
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
    staff: new Set<Permission>([
      "article.read",
      "article.create",
      "article.edit",
      "article.submit",
      "correction.manage",
      "media.read",
      "media.upload",
      "media.edit",
      "taxonomy.read",
      "taxonomy.suggest",
      "ads.edit",
      "ads.activate",
      "legal.read",
      "complaints.read",
      "complaints.manage",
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
  commercialAuthorized?: boolean;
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

export function isValidRole(value: unknown): value is Role {
  return (
    typeof value === "string" && (ROLES as readonly string[]).includes(value)
  );
}

export function isValidAccountTier(value: unknown): value is AccountTier {
  return isValidRole(value);
}

export function isValidScopeType(value: unknown): value is ScopeType {
  return (
    typeof value === "string" &&
    (SCOPE_TYPES as readonly string[]).includes(value)
  );
}

export function isValidUserStatus(value: unknown): value is UserStatus {
  return (
    typeof value === "string" &&
    (USER_STATUSES as readonly string[]).includes(value)
  );
}

export function canTierHoldRole(tier: AccountTier, role: Role): boolean {
  if (!isValidAccountTier(tier) || !isValidRole(role)) {
    return false;
  }
  return TIER_ALLOWED_ROLES[tier].includes(role);
}

export function canRoleHoldScope(role: Role, scopeType: ScopeType): boolean {
  if (!isValidRole(role) || !isValidScopeType(scopeType)) {
    return false;
  }
  return ROLE_ALLOWED_SCOPE_TYPES[role].has(scopeType);
}

export function canTierSwitch(tier: AccountTier): boolean {
  if (!isValidAccountTier(tier)) {
    return false;
  }
  return SWITCH_ELIGIBLE_TIERS.has(tier);
}

export function isAccountSwitchEligible(actor: {
  accountTier: AccountTier;
  switchEligible: boolean;
}): boolean {
  return actor.switchEligible && canTierSwitch(actor.accountTier);
}

export function roleHasPermission(role: Role, permission: Permission): boolean {
  if (!isValidRole(role)) {
    return false;
  }
  return Object.hasOwn(ROLE_PERMISSIONS, role)
    ? ROLE_PERMISSIONS[role].has(permission)
    : false;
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
  if (!isValidUserStatus(actor.status) || actor.status !== "active") {
    return {
      allowed: false,
      code: "ACCOUNT_INACTIVE",
      reason: "User account is not active.",
    };
  }
  if (!isValidAccountTier(actor.accountTier)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Invalid or unrecognized account tier.",
    };
  }
  if (actor.switchEligible && !canTierSwitch(actor.accountTier)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Fixed-role account cannot hold switch eligibility.",
    };
  }
  if (!actor.twoFactorEnabled) {
    return {
      allowed: false,
      code: "MFA_REQUIRED",
      reason: "Mandatory MFA enrollment is required.",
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
  if (
    !isValidRole(activeGrant.role) ||
    !isValidScopeType(activeGrant.scopeType)
  ) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Active grant role or scope is invalid.",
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
  if (!canRoleHoldScope(activeGrant.role, activeGrant.scopeType)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Active grant scope type is invalid for grant role.",
    };
  }
  return { allowed: true };
}

export function grantCoversObjectScope(
  actorId: string,
  grant: GrantRecord,
  target?: ObjectScopeTarget,
  permission?: Permission,
): boolean {
  if (!isValidRole(grant.role) || !isValidScopeType(grant.scopeType)) {
    return false;
  }

  // Case-assigned sensitive modules (complaints, privacy) never fall back to org/desk grants.
  if (permission && CASE_ASSIGNED_PERMISSIONS.has(permission)) {
    return Boolean(target?.caseAssigneeIds?.includes(actorId));
  }

  // Future commercial module permissions require explicit campaign assignment & commercial authorization.
  if (permission && COMMERCIAL_PERMISSIONS.has(permission)) {
    return Boolean(
      target?.commercialCampaignId &&
      target?.commercialAuthorized === true &&
      (grant.scopeType === "commercial" || grant.role === "owner"),
    );
  }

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

  if (
    !grantCoversObjectScope(
      params.actor.id,
      grant,
      params.target,
      params.permission,
    )
  ) {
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
      reason: "Account is fixed-role and only Owner may switch roles.",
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
  if (!isValidRole(target.role) || !isValidScopeType(target.scopeType)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Target grant role or scope is invalid.",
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
  if (!canRoleHoldScope(target.role, target.scopeType)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Target grant scope type is invalid for target role.",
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

export function validateGovernanceGrantProposal(params: {
  actorId: string;
  actorGrant: GrantRecord;
  targetUser: AuthActor;
  proposedGrants: readonly ProposedGrantSpec[];
}): AuthzDecision {
  if (params.actorId === params.targetUser.id) {
    return {
      allowed: false,
      code: "SELF_ACTION_DENIED",
      reason: "Actors cannot manage their own grants via ordinary CMS APIs.",
    };
  }
  if (
    !isValidRole(params.actorGrant.role) ||
    params.actorGrant.role !== "owner" ||
    !roleHasPermission(params.actorGrant.role, "roles.manage")
  ) {
    return {
      allowed: false,
      code: "PERMISSION_DENIED",
      reason: "Only an active Owner holding roles.manage can manage grants.",
    };
  }
  if (!isValidAccountTier(params.targetUser.accountTier)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Target account tier is invalid.",
    };
  }
  if (params.targetUser.accountTier === "owner") {
    return {
      allowed: false,
      code: "DELEGATION_DENIED",
      reason:
        "Sole Owner account grants cannot be altered via normal CMS APIs.",
    };
  }

  for (const grant of params.proposedGrants) {
    if (!isValidRole(grant.role) || !isValidScopeType(grant.scopeType)) {
      return {
        allowed: false,
        code: "TIER_VIOLATION",
        reason: "Proposed grant role or scope is invalid.",
      };
    }
    if (grant.role === "owner") {
      return {
        allowed: false,
        code: "DELEGATION_DENIED",
        reason: "Assigning an Owner grant to another account is prohibited.",
      };
    }
    if (!canTierHoldRole(params.targetUser.accountTier, grant.role)) {
      return {
        allowed: false,
        code: "TIER_VIOLATION",
        reason: `Role ${grant.role} is invalid for target tier ${params.targetUser.accountTier}.`,
      };
    }
    if (!canRoleHoldScope(grant.role, grant.scopeType)) {
      return {
        allowed: false,
        code: "TIER_VIOLATION",
        reason: `Scope ${grant.scopeType} is invalid for role ${grant.role}.`,
      };
    }
  }

  return { allowed: true };
}

export function validateGovernanceConfirmation(params: {
  approverActor: AuthActor;
  approverGrant: GrantRecord;
  requesterUserId: string;
  targetUserId?: string;
  targetTier: AccountTier;
  proposedTier?: AccountTier | null;
  targetCurrentGrants?: readonly GrantRecord[];
  proposedGrants?: readonly ProposedGrantSpec[] | null;
}): AuthzDecision {
  if (params.approverActor.id === params.requesterUserId) {
    return {
      allowed: false,
      code: "SELF_ACTION_DENIED",
      reason:
        "Requester cannot confirm or reject their own governance proposal, even after switching roles.",
    };
  }
  if (params.targetUserId && params.approverActor.id === params.targetUserId) {
    return {
      allowed: false,
      code: "SELF_ACTION_DENIED",
      reason:
        "Target user cannot confirm or reject their own authorization change.",
    };
  }
  if (
    !isValidRole(params.approverGrant.role) ||
    params.approverGrant.role !== "admin" ||
    !roleHasPermission(params.approverGrant.role, "governance.confirm")
  ) {
    return {
      allowed: false,
      code: "PERMISSION_DENIED",
      reason:
        "Only a distinct active Admin with governance.confirm can decide proposals.",
    };
  }
  if (
    !isValidAccountTier(params.targetTier) ||
    params.targetTier === "owner" ||
    params.proposedTier === "owner"
  ) {
    return {
      allowed: false,
      code: "DELEGATION_DENIED",
      reason: "Owner-tier or second-Owner governance proposals are prohibited.",
    };
  }
  for (const grant of params.proposedGrants ?? []) {
    if (grant.role === "owner") {
      return {
        allowed: false,
        code: "DELEGATION_DENIED",
        reason: "Owner grant proposals cannot be approved.",
      };
    }
  }

  if (params.approverGrant.scopeType === "org") {
    return { allowed: true };
  }

  if (params.approverGrant.scopeType === "desk") {
    const activeTargetGrants = (params.targetCurrentGrants ?? []).filter(
      (g) => g.revokedAt === null,
    );
    for (const grant of activeTargetGrants) {
      if (grant.scopeKey !== params.approverGrant.scopeKey) {
        return {
          allowed: false,
          code: "DELEGATION_DENIED",
          reason:
            "Desk-scoped Admin cannot confirm or reject proposals affecting another desk or organization scope.",
        };
      }
    }
    const candidateGrants = params.proposedGrants ?? [];
    if (params.proposedTier === "admin" && candidateGrants.length === 0) {
      return {
        allowed: false,
        code: "DELEGATION_DENIED",
        reason:
          "Desk-scoped Admin cannot confirm or reject Admin policy changes without explicit matching desk grants.",
      };
    }
    for (const grant of candidateGrants) {
      if (grant.scopeKey !== params.approverGrant.scopeKey) {
        return {
          allowed: false,
          code: "DELEGATION_DENIED",
          reason:
            "Desk-scoped Admin cannot confirm or reject grants outside their delegated desk scope.",
        };
      }
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    code: "DELEGATION_DENIED",
    reason: "Admin confirmation requires org or matching desk scope.",
  };
}

export function validateAccountPolicyProposal(params: {
  actorId: string;
  actorGrant: GrantRecord;
  targetUserId: string;
  targetCurrentTier: AccountTier;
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
  if (
    !isValidRole(params.actorGrant.role) ||
    params.actorGrant.role !== "owner" ||
    !roleHasPermission(params.actorGrant.role, "roles.manage")
  ) {
    return {
      allowed: false,
      code: "DELEGATION_DENIED",
      reason:
        "Only an active Owner can manage account tier and switch eligibility.",
    };
  }
  if (
    !isValidAccountTier(params.targetCurrentTier) ||
    params.targetCurrentTier === "owner"
  ) {
    return {
      allowed: false,
      code: "DELEGATION_DENIED",
      reason:
        "Sole Owner account cannot be demoted, suspended, or altered via normal APIs.",
    };
  }
  if (!isValidAccountTier(params.proposedTier)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: "Invalid proposed account tier.",
    };
  }
  if (params.proposedTier === "owner") {
    return {
      allowed: false,
      code: "DELEGATION_DENIED",
      reason:
        "Promoting an account to Owner is prohibited (single-Owner invariant).",
    };
  }
  if (params.proposedSwitchEligible && !canTierSwitch(params.proposedTier)) {
    return {
      allowed: false,
      code: "TIER_VIOLATION",
      reason: `Tier ${params.proposedTier} is fixed-role and cannot hold switch eligibility.`,
    };
  }
  return { allowed: true };
}

export function isAccountPolicyReductionOnly(params: {
  currentTier: AccountTier;
  currentSwitchEligible: boolean;
  currentHomeGrantId: string | null;
  currentStatus?: UserStatus;
  proposedTier: AccountTier;
  proposedSwitchEligible: boolean;
  proposedHomeGrantId: string | null;
  proposedStatus?: UserStatus;
}): boolean {
  if (
    !isValidAccountTier(params.currentTier) ||
    !isValidAccountTier(params.proposedTier)
  ) {
    return false;
  }
  const currentStatus = params.currentStatus ?? "active";
  const proposedStatus = params.proposedStatus ?? currentStatus;
  if (currentStatus !== "active" && proposedStatus === "active") {
    return false;
  }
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
