import "server-only";

import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const privateCoreSchema = pgSchema("private_core");
export const auditSchema = pgSchema("audit");

export const users = privateCoreSchema.table("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  twoFactorEnabled: boolean("two_factor_enabled").notNull().default(false),
  status: text("status").notNull().default("invited"),
  accountTier: text("account_tier").notNull(),
  switchEligible: boolean("switch_eligible").notNull().default(false),
  homeGrantId: uuid("home_grant_id"),
  authzEpoch: bigint("authz_epoch", { mode: "number" }).notNull().default(1),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const roleGrants = privateCoreSchema.table(
  "role_grants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    role: text("role").notNull(),
    scopeType: text("scope_type").notNull(),
    scopeKey: text("scope_key").notNull(),
    grantedByUserId: uuid("granted_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    revokedByUserId: uuid("revoked_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("role_grants_user_id_idx").on(table.userId)],
);

export const sessions = privateCoreSchema.table(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp("absolute_expires_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    activeGrantId: uuid("active_grant_id").references(() => roleGrants.id, {
      onDelete: "restrict",
    }),
    authzEpoch: bigint("authz_epoch", { mode: "number" }).notNull().default(1),
    mfaVerifiedAt: timestamp("mfa_verified_at", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("sessions_user_id_idx").on(table.userId)],
);

export const authAccounts = privateCoreSchema.table(
  "auth_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("auth_accounts_user_id_idx").on(table.userId)],
);

export const authVerifications = privateCoreSchema.table(
  "auth_verifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("auth_verifications_identifier_idx").on(table.identifier)],
);

export const authTwoFactors = privateCoreSchema.table(
  "auth_two_factors",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    verified: boolean("verified").notNull().default(true),
    failedVerificationCount: integer("failed_verification_count")
      .notNull()
      .default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
  },
  (table) => [index("auth_two_factors_user_id_idx").on(table.userId)],
);

export const authRateLimits = privateCoreSchema.table("auth_rate_limits", {
  id: uuid("id").defaultRandom().primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
});

export const systemInitializationState = privateCoreSchema.table(
  "system_initialization_state",
  {
    singleton: boolean("singleton").default(true).primaryKey(),
    ownerBootstrappedAt: timestamp("owner_bootstrapped_at", {
      withTimezone: true,
    }).notNull(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, {
        onDelete: "restrict",
      }),
    firstAdminProvisionedAt: timestamp("first_admin_provisioned_at", {
      withTimezone: true,
    }),
    firstAdminUserId: uuid("first_admin_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
);

export const userInvitations = privateCoreSchema.table(
  "user_invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    invitedByUserId: uuid("invited_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    accountTier: text("account_tier").notNull(),
    switchEligible: boolean("switch_eligible").notNull().default(false),
    proposedGrants: jsonb("proposed_grants").notNull(),
    homeGrantIndex: integer("home_grant_index").notNull().default(0),
    approvalStatus: text("approval_status").notNull().default("approved"),
    proposalHash: text("proposal_hash").notNull(),
    requesterAuthzEpoch: bigint("requester_authz_epoch", { mode: "number" })
      .notNull()
      .default(1),
    approvedByUserId: uuid("approved_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    approvedByGrantId: uuid("approved_by_grant_id").references(
      () => roleGrants.id,
      { onDelete: "restrict" },
    ),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    decisionReason: text("decision_reason"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    acceptedUserId: uuid("accepted_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("user_invitations_email_idx").on(table.email)],
);

export const authorizationChanges = privateCoreSchema.table(
  "authorization_changes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    changeKind: text("change_kind").notNull(),
    targetUserId: uuid("target_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    requesterUserId: uuid("requester_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    requesterGrantId: uuid("requester_grant_id")
      .notNull()
      .references(() => roleGrants.id, { onDelete: "restrict" }),
    approverUserId: uuid("approver_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    approverGrantId: uuid("approver_grant_id").references(() => roleGrants.id, {
      onDelete: "restrict",
    }),
    proposedTier: text("proposed_tier"),
    proposedSwitchEligible: boolean("proposed_switch_eligible"),
    proposedHomeGrantId: uuid("proposed_home_grant_id").references(
      () => roleGrants.id,
      { onDelete: "restrict" },
    ),
    proposedStatus: text("proposed_status"),
    proposedGrants: jsonb("proposed_grants"),
    proposalHash: text("proposal_hash").notNull(),
    expectedUserVersion: bigint("expected_user_version", {
      mode: "number",
    }).notNull(),
    expectedAuthzEpoch: bigint("expected_authz_epoch", {
      mode: "number",
    }).notNull(),
    decision: text("decision").notNull().default("pending"),
    reason: text("reason").notNull(),
    decisionReason: text("decision_reason"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("authorization_changes_target_idx").on(
      table.targetUserId,
      table.decision,
    ),
  ],
);

export const auditEvents = auditSchema.table(
  "audit_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    actorUserId: uuid("actor_user_id"),
    actorActiveGrantId: uuid("actor_active_grant_id"),
    actorActiveRole: text("actor_active_role"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    outcome: text("outcome").notNull(),
    traceId: text("trace_id").notNull(),
    redactedDiff: jsonb("redacted_diff").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("audit_events_target_time_idx").on(
      table.targetType,
      table.targetId,
      table.createdAt,
    ),
    index("audit_events_created_at_idx").on(table.createdAt),
  ],
);
