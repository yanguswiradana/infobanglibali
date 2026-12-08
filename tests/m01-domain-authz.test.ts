import { describe, expect, it } from "vitest";
import {
  SESSION_ABSOLUTE_LIFETIME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  STEP_UP_FRESHNESS_WINDOW_MS,
  authorizeAction,
  canTierHoldRole,
  canTierSwitch,
  canonicalProposalJson,
  evaluateRoleSwitch,
  isGrantSetReductionOnly,
  validateAccountPolicyProposal,
  validateDelegatedGrantChange,
  type AuthActor,
  type AuthSessionState,
  type GrantRecord,
} from "../packages/domain/src/authz.js";
import {
  acceptInvitationSchema,
  createInvitationSchema,
  grantSpecSchema,
  putUserGrantsSchema,
} from "../packages/validation/src/authz.js";

const now = new Date("2026-12-08T12:00:00.000Z");

function makeActor(overrides: Partial<AuthActor> = {}): AuthActor {
  return {
    id: "user-1",
    status: "active",
    accountTier: "chief",
    switchEligible: true,
    homeGrantId: "grant-chief",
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
    activeGrantId: "grant-chief",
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
    id: "grant-chief",
    userId: "user-1",
    role: "chief",
    scopeType: "org",
    scopeKey: "org",
    revokedAt: null,
    ...overrides,
  };
}

describe("M01 pure RBAC and tier policy", () => {
  it("enforces tier role limits and switch eligibility", () => {
    expect(canTierHoldRole("owner", "owner")).toBe(true);
    expect(canTierHoldRole("owner", "marketing")).toBe(true);
    expect(canTierHoldRole("admin", "owner")).toBe(false);
    expect(canTierHoldRole("admin", "chief")).toBe(false);
    expect(canTierHoldRole("admin", "editor")).toBe(true);
    expect(canTierHoldRole("chief", "admin")).toBe(false);
    expect(canTierHoldRole("chief", "reporter")).toBe(true);
    expect(canTierHoldRole("editor", "reporter")).toBe(false);
    expect(canTierHoldRole("reporter", "reporter")).toBe(true);
    expect(canTierHoldRole("marketing", "marketing")).toBe(true);

    expect(canTierSwitch("owner")).toBe(true);
    expect(canTierSwitch("admin")).toBe(true);
    expect(canTierSwitch("chief")).toBe(true);
    expect(canTierSwitch("editor")).toBe(false);
    expect(canTierSwitch("reporter")).toBe(false);
    expect(canTierSwitch("marketing")).toBe(false);
  });

  it("enforces single active grant without permission union and checks object scope", () => {
    const actor = makeActor({ accountTier: "chief", homeGrantId: "grant-rep" });
    const reporterGrant = makeGrant({
      id: "grant-rep",
      role: "reporter",
      scopeType: "own",
      scopeKey: "own",
    });
    const session = makeSession({ activeGrantId: "grant-rep" });

    // Even though account tier is chief, active grant is reporter -> cannot approve high risk
    expect(
      authorizeAction({
        actor,
        session,
        activeGrant: reporterGrant,
        permission: "article.approve.high",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });

    // Reporter can read own article, denied another reporter's article
    expect(
      authorizeAction({
        actor,
        session,
        activeGrant: reporterGrant,
        permission: "article.read",
        target: { ownerId: "user-1" },
        now,
      }),
    ).toEqual({ allowed: true });

    expect(
      authorizeAction({
        actor,
        session,
        activeGrant: reporterGrant,
        permission: "article.read",
        target: { ownerId: "other-reporter" },
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SCOPE_DENIED" });
  });

  it("enforces session idle timeout, absolute lifetime, MFA, and epoch", () => {
    const actor = makeActor();
    const grant = makeGrant();

    expect(
      authorizeAction({
        actor: makeActor({ twoFactorEnabled: false }),
        session: makeSession(),
        activeGrant: grant,
        permission: "article.read",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "MFA_REQUIRED" });

    expect(
      authorizeAction({
        actor,
        session: makeSession({
          lastActivityAt: new Date(now.getTime() - SESSION_IDLE_TIMEOUT_MS - 1),
        }),
        activeGrant: grant,
        permission: "article.read",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SESSION_IDLE_EXPIRED" });

    expect(
      authorizeAction({
        actor,
        session: makeSession({ expiresAt: now }),
        activeGrant: grant,
        permission: "article.read",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SESSION_EXPIRED" });

    expect(
      authorizeAction({
        actor: makeActor({ authzEpoch: 2 }),
        session: makeSession({ authzEpoch: 1 }),
        activeGrant: grant,
        permission: "article.read",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "STALE_EPOCH" });
  });

  it("validates role switching, return from lower role, and fresh step-up MFA", () => {
    const chiefActor = makeActor({
      accountTier: "chief",
      switchEligible: true,
    });
    const chiefGrant = makeGrant({ id: "grant-chief", role: "chief" });
    const reporterGrant = makeGrant({
      id: "grant-rep",
      role: "reporter",
      scopeType: "own",
      scopeKey: "own",
    });

    // Drop down from chief -> reporter allowed without needing fresh step-up
    expect(
      evaluateRoleSwitch({
        actor: chiefActor,
        session: makeSession({
          activeGrantId: "grant-chief",
          mfaVerifiedAt: new Date(
            now.getTime() - STEP_UP_FRESHNESS_WINDOW_MS - 10_000,
          ),
        }),
        currentGrant: chiefGrant,
        targetGrant: reporterGrant,
        now,
      }),
    ).toEqual({ allowed: true });

    // Return from reporter -> chief denied when step-up stale
    expect(
      evaluateRoleSwitch({
        actor: chiefActor,
        session: makeSession({
          activeGrantId: "grant-rep",
          mfaVerifiedAt: new Date(
            now.getTime() - STEP_UP_FRESHNESS_WINDOW_MS - 1,
          ),
        }),
        currentGrant: reporterGrant,
        targetGrant: chiefGrant,
        now,
      }),
    ).toMatchObject({ allowed: false, code: "STEP_UP_REQUIRED" });

    // Return from reporter -> chief allowed with fresh step-up
    expect(
      evaluateRoleSwitch({
        actor: chiefActor,
        session: makeSession({
          activeGrantId: "grant-rep",
          mfaVerifiedAt: now,
        }),
        currentGrant: reporterGrant,
        targetGrant: chiefGrant,
        now,
      }),
    ).toEqual({ allowed: true });

    // Fixed reporter account denied switch
    const fixedReporter = makeActor({
      accountTier: "reporter",
      switchEligible: false,
      homeGrantId: "grant-rep",
    });
    expect(
      evaluateRoleSwitch({
        actor: fixedReporter,
        session: makeSession({ activeGrantId: "grant-rep" }),
        currentGrant: reporterGrant,
        targetGrant: chiefGrant,
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SWITCH_NOT_ELIGIBLE" });
  });

  it("enforces delegated Admin grant boundaries and Owner-only account policy", () => {
    const adminGrant = makeGrant({
      id: "grant-admin",
      userId: "admin-1",
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:bangli",
    });
    const targetReporter = makeActor({
      id: "reporter-2",
      accountTier: "reporter",
      switchEligible: false,
    });
    const targetEditor = makeActor({
      id: "editor-2",
      accountTier: "editor",
      switchEligible: false,
    });

    // Self-grant denied
    expect(
      validateDelegatedGrantChange({
        actorId: "admin-1",
        actorGrant: adminGrant,
        targetUser: makeActor({ id: "admin-1", accountTier: "admin" }),
        proposedGrants: [
          { role: "editor", scopeType: "desk", scopeKey: "desk:bangli" },
        ],
      }),
    ).toMatchObject({ allowed: false, code: "SELF_ACTION_DENIED" });

    // Admin cannot assign chief or cross-desk grant
    expect(
      validateDelegatedGrantChange({
        actorId: "admin-1",
        actorGrant: adminGrant,
        targetUser: makeActor({ id: "chief-2", accountTier: "chief" }),
        proposedGrants: [{ role: "chief", scopeType: "org", scopeKey: "org" }],
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });

    expect(
      validateDelegatedGrantChange({
        actorId: "admin-1",
        actorGrant: adminGrant,
        targetUser: targetEditor,
        proposedGrants: [
          { role: "editor", scopeType: "desk", scopeKey: "desk:kintamani" },
        ],
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });

    // Admin can propose lower role inside own desk scope
    expect(
      validateDelegatedGrantChange({
        actorId: "admin-1",
        actorGrant: adminGrant,
        targetUser: targetEditor,
        proposedGrants: [
          { role: "editor", scopeType: "desk", scopeKey: "desk:bangli" },
        ],
      }),
    ).toEqual({ allowed: true });

    // Account policy proposal rejected for non-Owner or self
    expect(
      validateAccountPolicyProposal({
        actorId: "admin-1",
        actorGrant: adminGrant,
        targetUserId: targetReporter.id,
        proposedTier: "editor",
        proposedSwitchEligible: false,
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });

    // Grant reduction check + canonical JSON determinism
    expect(
      isGrantSetReductionOnly(
        [
          makeGrant({
            role: "editor",
            scopeType: "desk",
            scopeKey: "desk:bangli",
          }),
        ],
        [],
      ),
    ).toBe(true);
    expect(
      isGrantSetReductionOnly(
        [makeGrant({ role: "reporter", scopeType: "own", scopeKey: "own" })],
        [
          { role: "reporter", scopeType: "own", scopeKey: "own" },
          { role: "editor", scopeType: "desk", scopeKey: "desk:bangli" },
        ],
      ),
    ).toBe(false);
    expect(canonicalProposalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });

  it("enforces immutable absoluteExpiresAt even when expiresAt is extended, and blocks delegated Admin removals of equal/higher or out-of-scope grants", () => {
    const actor = makeActor({
      accountTier: "chief",
      homeGrantId: "grant-chief",
    });
    const chiefGrant = makeGrant();
    expect(
      authorizeAction({
        actor,
        session: makeSession({
          absoluteExpiresAt: new Date(now.getTime() - 1000),
          expiresAt: new Date(now.getTime() + 60_000),
        }),
        activeGrant: chiefGrant,
        permission: "article.read",
        now,
      }),
    ).toMatchObject({ allowed: false, code: "SESSION_EXPIRED" });

    const deskAdminGrant = makeGrant({
      id: "grant-admin",
      userId: "admin-1",
      role: "admin",
      scopeType: "desk",
      scopeKey: "desk:bangli",
    });
    const ownerTarget = makeActor({
      id: "owner-1",
      accountTier: "owner",
      homeGrantId: "grant-owner",
    });
    expect(
      validateDelegatedGrantChange({
        actorId: "admin-1",
        actorGrant: deskAdminGrant,
        targetUser: ownerTarget,
        currentGrants: [
          makeGrant({
            id: "grant-owner",
            userId: "owner-1",
            role: "owner",
            scopeType: "org",
            scopeKey: "org",
          }),
        ],
        proposedGrants: [],
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });

    const editorTarget = makeActor({
      id: "editor-other",
      accountTier: "editor",
      switchEligible: false,
      homeGrantId: "grant-ed-kintamani",
    });
    expect(
      validateDelegatedGrantChange({
        actorId: "admin-1",
        actorGrant: deskAdminGrant,
        targetUser: editorTarget,
        currentGrants: [
          makeGrant({
            id: "grant-ed-kintamani",
            userId: "editor-other",
            role: "editor",
            scopeType: "desk",
            scopeKey: "desk:kintamani",
          }),
        ],
        proposedGrants: [],
      }),
    ).toMatchObject({ allowed: false, code: "DELEGATION_DENIED" });
  });
});

describe("M01 Zod validation schemas", () => {
  it("rejects mass assignment, malformed scope keys, and short passwords", () => {
    expect(
      grantSpecSchema.safeParse({
        role: "editor",
        scopeType: "desk",
        scopeKey: "org",
      }).success,
    ).toBe(false);

    expect(
      grantSpecSchema.safeParse({
        role: "editor",
        scopeType: "desk",
        scopeKey: "desk:bangli",
      }).success,
    ).toBe(true);

    expect(
      createInvitationSchema.safeParse({
        email: "Reporter@Example.org",
        name: "Maya",
        accountTier: "reporter",
        switchEligible: false,
        grants: [{ role: "reporter", scopeType: "own", scopeKey: "own" }],
        extraField: "mass-assign",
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
