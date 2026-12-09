import { describe, expect, it } from "vitest";
import {
  ACCOUNT_TIERS,
  PERMISSIONS,
  ROLES,
  SESSION_ABSOLUTE_LIFETIME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  STEP_UP_FRESHNESS_WINDOW_MS,
  authorizeAction,
  canRoleHoldScope,
  canTierHoldRole,
  canTierSwitch,
  canonicalProposalJson,
  evaluateRoleSwitch,
  isAccountPolicyReductionOnly,
  isGrantSetReductionOnly,
  roleHasPermission,
  validateAccountPolicyProposal,
  validateGovernanceConfirmation,
  validateGovernanceGrantProposal,
  validateSessionState,
  type AuthActor,
  type AuthSessionState,
  type GrantRecord,
  type Permission,
  type Role,
} from "../packages/domain/src/authz.js";
import {
  acceptInvitationSchema,
  accountPolicyChangeSchema,
  accountTierSchema,
  createInvitationSchema,
  grantSpecSchema,
  putUserGrantsSchema,
  roleSchema,
} from "../packages/validation/src/authz.js";

const now = new Date("2026-12-08T12:00:00.000Z");

function makeActor(overrides: Partial<AuthActor> = {}): AuthActor {
  return {
    id: "user-1",
    status: "active",
    accountTier: "owner",
    switchEligible: true,
    homeGrantId: "grant-owner",
    authzEpoch: 1,
    twoFactorEnabled: true,
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<AuthSessionState> = {},
): AuthSessionState {
  const defaultExpiry = new Date(now.getTime() + SESSION_ABSOLUTE_LIFETIME_MS);
  return {
    id: "session-1",
    userId: "user-1",
    activeGrantId: "grant-owner",
    authzEpoch: 1,
    expiresAt: defaultExpiry,
    absoluteExpiresAt: defaultExpiry,
    lastActivityAt: now,
    mfaVerifiedAt: now,
    revokedAt: null,
    ...overrides,
  };
}

function makeGrant(overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    id: "grant-owner",
    userId: "user-1",
    role: "owner",
    scopeType: "org",
    scopeKey: "org",
    revokedAt: null,
    ...overrides,
  };
}

const EXPECTED_MATRIX: Readonly<Record<Role, readonly Permission[]>> = {
  owner: [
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
  ],
  admin: [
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
  ],
  staff: [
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
  ],
};

describe("M01-RA three-role RBAC and single-Owner policy", () => {
  it("enforces strictly three production roles and tiers, rejecting legacy roles fail-closed", () => {
    expect(ROLES).toEqual(["owner", "admin", "staff"]);
    expect(ACCOUNT_TIERS).toEqual(["owner", "admin", "staff"]);

    expect(canTierHoldRole("owner", "owner")).toBe(true);
    expect(canTierHoldRole("owner", "admin")).toBe(true);
    expect(canTierHoldRole("owner", "staff")).toBe(true);
    expect(canTierHoldRole("admin", "owner")).toBe(false);
    expect(canTierHoldRole("admin", "admin")).toBe(true);
    expect(canTierHoldRole("admin", "staff")).toBe(false);
    expect(canTierHoldRole("staff", "owner")).toBe(false);
    expect(canTierHoldRole("staff", "admin")).toBe(false);
    expect(canTierHoldRole("staff", "staff")).toBe(true);

    expect(canTierSwitch("owner")).toBe(true);
    expect(canTierSwitch("admin")).toBe(false);
    expect(canTierSwitch("staff")).toBe(false);

    for (const legacy of ["chief", "editor", "reporter", "marketing", "root"]) {
      expect(canTierHoldRole(legacy as Role, "staff")).toBe(false);
      expect(canTierHoldRole("owner", legacy as Role)).toBe(false);
      expect(canTierSwitch(legacy as Role)).toBe(false);
      expect(roleHasPermission(legacy as Role, "article.read")).toBe(false);
      expect(roleSchema.safeParse(legacy).success).toBe(false);
      expect(accountTierSchema.safeParse(legacy).success).toBe(false);
    }

    expect(canRoleHoldScope("owner", "org")).toBe(true);
    expect(canRoleHoldScope("owner", "desk")).toBe(false);
    expect(canRoleHoldScope("admin", "org")).toBe(true);
    expect(canRoleHoldScope("admin", "desk")).toBe(true);
    expect(canRoleHoldScope("admin", "own")).toBe(false);
    expect(canRoleHoldScope("staff", "own")).toBe(true);
    expect(canRoleHoldScope("staff", "assigned")).toBe(true);
    expect(canRoleHoldScope("staff", "desk")).toBe(true);
    expect(canRoleHoldScope("staff", "commercial")).toBe(true);
    expect(canRoleHoldScope("staff", "org")).toBe(false);
  });

  it("exhaustively verifies every role x permission pair against the normative M01-RA matrix", () => {
    for (const role of ROLES) {
      const expected = new Set(EXPECTED_MATRIX[role]);
      for (const permission of PERMISSIONS) {
        expect(roleHasPermission(role, permission)).toBe(
          expected.has(permission),
        );
      }
    }
  });

  it("enforces single active grant without permission union, plus case-assigned and commercial guards", () => {
    const ownerActor = makeActor({
      accountTier: "owner",
      homeGrantId: "grant-staff",
    });
    const staffGrant = makeGrant({
      id: "grant-staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "own",
    });
    const session = makeSession({ activeGrantId: "grant-staff" });

    // Owner operating as Staff does NOT retain users.invite or roles.manage (no permission union)
    for (const perm of [
      "users.invite",
      "roles.manage",
      "article.approve.high",
    ] as const) {
      expect(
        authorizeAction({
          actor: ownerActor,
          session,
          activeGrant: staffGrant,
          permission: perm,
          now,
        }),
      ).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
    }

    // Active Owner grant has NO editorial create/edit/publish permissions
    const ownerGrant = makeGrant({ id: "grant-owner", role: "owner" });
    for (const perm of [
      "article.create",
      "article.edit",
      "article.publish",
      "media.upload",
      "taxonomy.suggest",
      "governance.confirm",
    ] as const) {
      expect(
        authorizeAction({
          actor: ownerActor,
          session: makeSession({ activeGrantId: "grant-owner" }),
          activeGrant: ownerGrant,
          permission: perm,
          now,
        }),
      ).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
    }

    // Staff own article read vs another author's draft
    expect(
      authorizeAction({
        actor: ownerActor,
        session,
        activeGrant: staffGrant,
        permission: "article.read",
        target: { ownerId: "user-1" },
        now,
      }),
    ).toEqual({ allowed: true });

    expect(
      authorizeAction({
        actor: ownerActor,
        session,
        activeGrant: staffGrant,
        permission: "article.read",
        target: { ownerId: "other-staff" },
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SCOPE_DENIED" });

    // Case-assigned privacy/complaints deny even org Owner when actor is not explicitly assigned
    expect(
      authorizeAction({
        actor: ownerActor,
        session: makeSession({ activeGrantId: "grant-owner" }),
        activeGrant: ownerGrant,
        permission: "complaints.read",
        target: { caseAssigneeIds: ["admin-1"] },
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SCOPE_DENIED" });

    expect(
      authorizeAction({
        actor: ownerActor,
        session: makeSession({ activeGrantId: "grant-owner" }),
        activeGrant: ownerGrant,
        permission: "complaints.read",
        target: { caseAssigneeIds: ["user-1"] },
        now,
      }),
    ).toEqual({ allowed: true });

    // Commercial permissions remain unavailable in M01 without explicit campaign authorization
    expect(
      authorizeAction({
        actor: makeActor({
          id: "staff-1",
          accountTier: "staff",
          switchEligible: false,
          homeGrantId: "grant-s1",
        }),
        session: makeSession({ userId: "staff-1", activeGrantId: "grant-s1" }),
        activeGrant: makeGrant({
          id: "grant-s1",
          userId: "staff-1",
          role: "staff",
          scopeType: "commercial",
          scopeKey: "commercial",
        }),
        permission: "ads.activate",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SCOPE_DENIED" });
  });

  it("enforces unknown-role fail closed, session timeouts, fixed-tier non-switchability, and Owner return step-up", () => {
    const badActor = makeActor({ accountTier: "chief" as Role });
    expect(
      validateSessionState(badActor, makeSession(), makeGrant(), now),
    ).toMatchObject({ allowed: false, code: "TIER_VIOLATION" });

    // Corrupted fixed account holding switchEligible = true fails closed
    expect(
      validateSessionState(
        makeActor({ accountTier: "admin", switchEligible: true }),
        makeSession({ activeGrantId: "grant-a" }),
        makeGrant({ id: "grant-a", role: "admin" }),
        now,
      ),
    ).toMatchObject({ allowed: false, code: "TIER_VIOLATION" });

    // Session idle / absolute / epoch bounds
    const owner = makeActor();
    const ownerGrant = makeGrant();
    expect(
      authorizeAction({
        actor: owner,
        session: makeSession({
          lastActivityAt: new Date(now.getTime() - SESSION_IDLE_TIMEOUT_MS - 1),
        }),
        activeGrant: ownerGrant,
        permission: "audit.read",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SESSION_IDLE_EXPIRED" });

    expect(
      authorizeAction({
        actor: owner,
        session: makeSession({
          absoluteExpiresAt: new Date(now.getTime() - 1000),
          expiresAt: new Date(now.getTime() + 60_000),
        }),
        activeGrant: ownerGrant,
        permission: "audit.read",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SESSION_EXPIRED" });

    expect(
      authorizeAction({
        actor: makeActor({ authzEpoch: 2 }),
        session: makeSession({ authzEpoch: 1 }),
        activeGrant: ownerGrant,
        permission: "audit.read",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "STALE_EPOCH" });

    // Owner switch down Owner -> Staff without fresh step-up allowed; return Staff -> Owner denied unless fresh <= 5m step-up
    const staffGrant = makeGrant({
      id: "grant-staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "own",
    });
    expect(
      evaluateRoleSwitch({
        actor: owner,
        session: makeSession({
          activeGrantId: "grant-owner",
          mfaVerifiedAt: new Date(
            now.getTime() - STEP_UP_FRESHNESS_WINDOW_MS - 10_000,
          ),
        }),
        currentGrant: ownerGrant,
        targetGrant: staffGrant,
        now,
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateRoleSwitch({
        actor: owner,
        session: makeSession({
          activeGrantId: "grant-staff",
          mfaVerifiedAt: new Date(
            now.getTime() - STEP_UP_FRESHNESS_WINDOW_MS - 1,
          ),
        }),
        currentGrant: staffGrant,
        targetGrant: ownerGrant,
        now,
      }),
    ).toMatchObject({ allowed: false, code: "STEP_UP_REQUIRED" });

    expect(
      evaluateRoleSwitch({
        actor: owner,
        session: makeSession({
          activeGrantId: "grant-staff",
          mfaVerifiedAt: now,
        }),
        currentGrant: staffGrant,
        targetGrant: ownerGrant,
        now,
      }),
    ).toEqual({ allowed: true });

    // Fixed Admin and fixed Staff denied role switching
    const fixedAdmin = makeActor({
      accountTier: "admin",
      switchEligible: false,
      homeGrantId: "grant-admin",
    });
    const adminGrant = makeGrant({ id: "grant-admin", role: "admin" });
    expect(
      evaluateRoleSwitch({
        actor: fixedAdmin,
        session: makeSession({ activeGrantId: "grant-admin" }),
        currentGrant: adminGrant,
        targetGrant: staffGrant,
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SWITCH_NOT_ELIGIBLE" });
  });

  it("enforces Single-Owner governance, Admin independent confirmation bounds, and anti-self-approval", () => {
    const ownerGrant = makeGrant({
      id: "grant-owner",
      userId: "owner-1",
      role: "owner",
    });
    const orgAdminActor = makeActor({
      id: "admin-org",
      accountTier: "admin",
      switchEligible: false,
      homeGrantId: "grant-admin-org",
    });
    const orgAdminGrant = makeGrant({
      id: "grant-admin-org",
      userId: "admin-org",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    const deskAdminActor = makeActor({
      id: "admin-bangli",
      accountTier: "admin",
      switchEligible: false,
      homeGrantId: "grant-admin-bangli",
    });
    const deskAdminGrant = makeGrant({
      id: "grant-admin-bangli",
      userId: "admin-bangli",
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:bangli",
    });
    const targetStaff = makeActor({
      id: "staff-2",
      accountTier: "staff",
      switchEligible: false,
      homeGrantId: "grant-staff-2",
    });

    // Self-grant denied even for Owner
    expect(
      validateGovernanceGrantProposal({
        actorId: "owner-1",
        actorGrant: ownerGrant,
        targetUser: makeActor({ id: "owner-1", accountTier: "owner" }),
        proposedGrants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
      }),
    ).toMatchObject({ allowed: false, code: "SELF_ACTION_DENIED" });

    // Admin CANNOT call governance grant initiation (lacks roles.manage)
    expect(
      validateGovernanceGrantProposal({
        actorId: "admin-org",
        actorGrant: orgAdminGrant,
        targetUser: targetStaff,
        proposedGrants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
      }),
    ).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });

    // Owner CANNOT assign an Owner grant to another user or propose second Owner tier
    expect(
      validateGovernanceGrantProposal({
        actorId: "owner-1",
        actorGrant: ownerGrant,
        targetUser: targetStaff,
        proposedGrants: [{ role: "owner", scopeType: "org", scopeKey: "org" }],
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });

    expect(
      validateAccountPolicyProposal({
        actorId: "owner-1",
        actorGrant: ownerGrant,
        targetUserId: targetStaff.id,
        targetCurrentTier: "staff",
        proposedTier: "owner",
        proposedSwitchEligible: true,
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });

    // Owner cannot make Admin/Staff switch-eligible or demote sole Owner
    expect(
      validateAccountPolicyProposal({
        actorId: "owner-1",
        actorGrant: ownerGrant,
        targetUserId: targetStaff.id,
        targetCurrentTier: "staff",
        proposedTier: "admin",
        proposedSwitchEligible: true,
      }),
    ).toMatchObject({ allowed: false, code: "TIER_VIOLATION" });

    expect(
      validateAccountPolicyProposal({
        actorId: "admin-org",
        actorGrant: orgAdminGrant,
        targetUserId: "owner-1",
        targetCurrentTier: "owner",
        proposedTier: "staff",
        proposedSwitchEligible: false,
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });

    // Independent Admin confirmation checks:
    // 1. Same requester (even switched into an admin grant!) denied
    expect(
      validateGovernanceConfirmation({
        approverActor: makeActor({ id: "owner-1", accountTier: "owner" }),
        approverGrant: makeGrant({
          id: "owner-as-admin",
          userId: "owner-1",
          role: "admin",
        }),
        requesterUserId: "owner-1",
        targetUserId: targetStaff.id,
        targetTier: "staff",
        proposedTier: "admin",
        proposedGrants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
      }),
    ).toMatchObject({ allowed: false, code: "SELF_ACTION_DENIED" });

    // 2. Target user cannot approve their own elevation
    expect(
      validateGovernanceConfirmation({
        approverActor: makeActor({
          id: targetStaff.id,
          accountTier: "admin",
          switchEligible: false,
        }),
        approverGrant: makeGrant({
          userId: targetStaff.id,
          role: "admin",
          scopeType: "org",
          scopeKey: "org",
        }),
        requesterUserId: "owner-1",
        targetUserId: targetStaff.id,
        targetTier: "admin",
        proposedTier: "admin",
        proposedGrants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
      }),
    ).toMatchObject({ allowed: false, code: "SELF_ACTION_DENIED" });

    // 3. Active Owner grant lacks governance.confirm
    expect(
      validateGovernanceConfirmation({
        approverActor: makeActor({ id: "other-owner" }),
        approverGrant: makeGrant({ userId: "other-owner", role: "owner" }),
        requesterUserId: "owner-1",
        targetUserId: targetStaff.id,
        targetTier: "staff",
        proposedTier: "admin",
      }),
    ).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });

    // 4. Desk Admin (desk:bangli) CANNOT confirm org or cross-desk (desk:kintamani) proposals
    expect(
      validateGovernanceConfirmation({
        approverActor: deskAdminActor,
        approverGrant: deskAdminGrant,
        requesterUserId: "owner-1",
        targetUserId: targetStaff.id,
        targetTier: "staff",
        proposedTier: "admin",
        proposedGrants: [
          { role: "admin", scopeType: "desk", scopeKey: "desk:kintamani" },
        ],
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });

    // 5. Distinct eligible org Admin CAN confirm valid Admin/Staff proposals
    expect(
      validateGovernanceConfirmation({
        approverActor: orgAdminActor,
        approverGrant: orgAdminGrant,
        requesterUserId: "owner-1",
        targetUserId: targetStaff.id,
        targetTier: "staff",
        proposedTier: "admin",
        proposedGrants: [{ role: "admin", scopeType: "org", scopeKey: "org" }],
      }),
    ).toEqual({ allowed: true });

    // Reduction vs reactivation helpers
    expect(
      isGrantSetReductionOnly(
        [
          makeGrant({
            role: "staff",
            scopeType: "desk",
            scopeKey: "desk:bangli",
          }),
        ],
        [],
      ),
    ).toBe(true);
    expect(
      isAccountPolicyReductionOnly({
        currentTier: "admin",
        currentSwitchEligible: false,
        currentHomeGrantId: "g1",
        currentStatus: "active",
        proposedTier: "staff",
        proposedSwitchEligible: false,
        proposedHomeGrantId: null,
        proposedStatus: "suspended",
      }),
    ).toBe(true);
    expect(
      isAccountPolicyReductionOnly({
        currentTier: "staff",
        currentSwitchEligible: false,
        currentHomeGrantId: "g1",
        currentStatus: "suspended",
        proposedTier: "staff",
        proposedSwitchEligible: false,
        proposedHomeGrantId: "g1",
        proposedStatus: "active",
      }),
    ).toBe(false);
    expect(canonicalProposalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });
});

describe("M01-RA Zod validation schemas", () => {
  it("rejects legacy roles, mass assignment, malformed scope keys, and short passwords", () => {
    expect(
      grantSpecSchema.safeParse({
        role: "staff",
        scopeType: "desk",
        scopeKey: "org",
      }).success,
    ).toBe(false);

    expect(
      grantSpecSchema.safeParse({
        role: "chief",
        scopeType: "org",
        scopeKey: "org",
      }).success,
    ).toBe(false);

    expect(
      grantSpecSchema.safeParse({
        role: "admin",
        scopeType: "desk",
        scopeKey: "desk:bangli",
      }).success,
    ).toBe(true);

    expect(
      createInvitationSchema.safeParse({
        email: "Staff@Example.org",
        name: "Maya",
        accountTier: "staff",
        switchEligible: false,
        grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
        extraField: "mass-assign",
      }).success,
    ).toBe(false);

    expect(
      accountPolicyChangeSchema.safeParse({
        accountTier: "editor",
        switchEligible: false,
        homeGrantId: null,
        reason: "Attempt obsolete tier",
      }).success,
    ).toBe(false);

    expect(
      acceptInvitationSchema.safeParse({
        token: "a".repeat(32),
        password: "short",
      }).success,
    ).toBe(false);

    expect(
      putUserGrantsSchema.safeParse({
        grants: [],
        reason: "Revoking access cleanly",
      }).success,
    ).toBe(true);
  });
});
