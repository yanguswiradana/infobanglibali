import "server-only";

import { createHash, randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { APIError } from "better-auth/api";
import type { ZodError } from "zod";
import {
  bootstrapOwnerSchema,
  boundedZodFieldErrors,
  canonicalDocSchema,
  createArticleSchema,
  inspectArticlePayloadBounds,
  provisionFirstAdminSchema,
  saveRevisionSchema,
  type RevisionReferencesInput,
} from "@ibb/validation";
import {
  articleRevisions,
  articles,
  auditEvents,
  authAccounts,
  authTwoFactors,
  authorizationChanges,
  categories,
  editorialProfiles,
  mediaAssets,
  mediaVariants,
  recordAuthAuditEvent,
  regions,
  revisionAuthors,
  revisionCategories,
  revisionContributors,
  revisionMedia,
  revisionRegions,
  revisionTags,
  revisionWorkflow,
  roleGrants,
  sessions,
  systemInitializationState,
  tags,
  userInvitations,
  users,
  type CmsDatabase,
} from "@ibb/db";
import {
  ARTICLE_SCHEMA_VERSION,
  ROLE_RANK,
  SEALED_REVISION_INTEGRITY_VERSION,
  authorizeAction,
  buildRevisionAttributionManifest,
  canRoleHoldScope,
  canTierHoldRole,
  canonicalJson,
  canonicalSnapshotJson,
  evaluateRoleSwitch,
  isAccountPolicyReductionOnly,
  isAccountSwitchEligible,
  isGrantSetReductionOnly,
  isStepUpFresh,
  normalizeGrantSpecKey,
  revisionSealPayload,
  roleHasPermission,
  validateAccountPolicyProposal,
  validateGovernanceConfirmation,
  validateGovernanceGrantProposal,
  validateSessionState,
  type AccountTier,
  type AuthActor,
  type AuthSessionState,
  type AuthzDecision,
  type CanonicalDoc,
  type CanonicalSnapshotInput,
  type GrantRecord,
  type ObjectScopeTarget,
  type Permission,
  type ProposedGrantSpec,
  type RevisionAttributionManifest,
  type Role,
  type ScopeType,
  type UserStatus,
} from "@ibb/domain";
import { hashPassword, symmetricEncrypt } from "better-auth/crypto";
import type { CmsAuth } from "./better-auth.js";
import { validateMediaReference } from "./media-assets.js";
import {
  buildSealV3,
  verifyRevisionSealV3WithDeps,
  type RevisionMediaSource,
  type RevisionTaxonomySource,
  type SealV3Deps,
  type TaxonomyTermKind,
} from "./seal-v3.js";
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
  /**
   * M04-00 staff own-or-assigned access. Returns the user ids with a live
   * assignment for an article. Empty until WF-02 wires real assignments; it is
   * an interface seam so the service never infers assignment from desk alone.
   */
  listAssignmentsForArticle?: (articleId: string) => Promise<readonly string[]>;
}

interface ArticleRow {
  id: string;
  slug: string;
  ownerUserId: string;
  deskScopeKey: string;
  workingRevisionId: string | null;
  version: number;
}

export interface ArticleMetaDto {
  id: string;
  slug: string;
  deskScopeKey: string;
  ownerUserId: string;
  workingRevisionId: string | null;
  workingRevisionNo: number | null;
  version: number;
  publicationState: string;
  updatedAt: string;
}

export interface RevisionAuthorDto {
  profileId: string;
  publicName: string;
  slug: string;
  order: number;
}

export interface RevisionDto {
  id: string;
  articleId: string;
  revisionNo: number;
  baseRevisionId: string | null;
  schemaVersion: string;
  title: string;
  summary: string;
  seoTitle: string;
  seoDescription: string;
  articleType: string;
  riskFlags: string[];
  embargoAt: string | null;
  contentHash: string;
  creatorUserId: string;
  createdAt: string;
  authors: RevisionAuthorDto[];
  contributorUserIds: string[];
  content?: unknown;
}

export interface DiffChange {
  field: string;
  kind: "added" | "removed" | "modified";
  before?: unknown;
  after?: unknown;
}

// ---- M03 article revision integrity (Gate A item 2) ----
// Reads re-derive the canonical hash from the stored row and re-validate the
// stored document before serving it. Any divergence means the row was mutated
// outside the immutable application path, so callers must fail closed.

export type RevisionIntegrityFailure =
  | "HASH_MISMATCH"
  | "UNSUPPORTED_SCHEMA_VERSION"
  | "INVALID_CONTENT"
  | "SEAL_INCOMPLETE"
  | "UNSUPPORTED_INTEGRITY_VERSION"
  | "INVALID_ATTRIBUTION"
  | "INVALID_MANIFEST"
  | "MANIFEST_MISMATCH"
  | "DIGEST_MISMATCH";

export interface StoredRevisionIntegrityInput {
  schemaVersion: string;
  content: unknown;
  title: string;
  summary: string;
  seoTitle: string;
  seoDescription: string;
  articleType: string;
  riskFlags: unknown;
  embargoAt: Date | string | null;
  contentHash: string;
}

export interface SealedRevisionIntegrityInput extends StoredRevisionIntegrityInput {
  integrityVersion?: string | null;
  sealedAt?: Date | string | null;
  sealedDigest?: string | null;
  attributionManifest?: unknown;
}

export interface RevisionAttributionSnapshot {
  authors: string[];
  contributors: string[];
}

export function verifyArticleRevisionIntegrity(
  row: StoredRevisionIntegrityInput,
): { ok: true } | { ok: false; reason: RevisionIntegrityFailure } {
  const riskFlags = Array.isArray(row.riskFlags)
    ? row.riskFlags.filter((flag): flag is string => typeof flag === "string")
    : [];
  const embargoAt =
    row.embargoAt instanceof Date ? row.embargoAt.toISOString() : row.embargoAt;
  const expectedHash = createHash("sha256")
    .update(
      canonicalSnapshotJson({
        content: row.content as CanonicalDoc,
        title: row.title,
        summary: row.summary,
        seoTitle: row.seoTitle,
        seoDescription: row.seoDescription,
        articleType: row.articleType as CanonicalSnapshotInput["articleType"],
        riskFlags,
        embargoAt,
      }),
    )
    .digest("hex");

  if (expectedHash !== row.contentHash) {
    return { ok: false, reason: "HASH_MISMATCH" };
  }
  if (row.schemaVersion !== ARTICLE_SCHEMA_VERSION) {
    return { ok: false, reason: "UNSUPPORTED_SCHEMA_VERSION" };
  }
  if (!canonicalDocSchema.safeParse(row.content).success) {
    return { ok: false, reason: "INVALID_CONTENT" };
  }
  return { ok: true };
}

/**
 * Single v2 digest decision (M04-00 contract §3):
 * `sha256(stableStringify({ v: 2, contentHash, authors, contributors, schemaVersion }))`.
 */
export function revisionSealDigest(input: {
  contentHash: string;
  authors: readonly string[];
  contributors: readonly string[];
  schemaVersion: string;
}): string {
  return createHash("sha256").update(revisionSealPayload(input)).digest("hex");
}

export function parseRevisionAttributionManifest(
  value: unknown,
): RevisionAttributionManifest | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const { authors, contributors } = record;
  if (!Array.isArray(authors) || !Array.isArray(contributors)) return null;
  if (!authors.every((entry) => typeof entry === "string")) return null;
  if (!contributors.every((entry) => typeof entry === "string")) return null;
  return {
    authors: authors as string[],
    contributors: contributors as string[],
  };
}

function manifestsMatch(
  stored: RevisionAttributionManifest,
  live: RevisionAttributionManifest,
): boolean {
  if (stored.authors.length !== live.authors.length) return false;
  if (stored.contributors.length !== live.contributors.length) return false;
  for (let index = 0; index < stored.authors.length; index += 1) {
    if (stored.authors[index] !== live.authors[index]) return false;
  }
  for (let index = 0; index < stored.contributors.length; index += 1) {
    if (stored.contributors[index] !== live.contributors[index]) return false;
  }
  return true;
}

/**
 * Read-time integrity for persisted revisions.
 *
 * - `v1` (legacy): content-only verification, no seal fields.
 * - `v2`: verify content, then recompute the digest from live attribution and
 *   compare it with the frozen `sealed_digest`; the stored manifest must equal
 *   the recomputed manifest as well.
 *
 * Any divergence fails closed. Corrupt snapshots are never returned.
 */
export function verifyArticleRevisionSealIntegrity(
  row: SealedRevisionIntegrityInput,
  attribution: RevisionAttributionSnapshot,
): { ok: true } | { ok: false; reason: RevisionIntegrityFailure } {
  const contentVerdict = verifyArticleRevisionIntegrity(row);
  if (!contentVerdict.ok) return contentVerdict;

  const integrityVersion = row.integrityVersion ?? "v1";
  if (integrityVersion === "v1") {
    // Legacy rows are still only served once the one-way seal ran.
    return row.sealedAt
      ? { ok: true }
      : { ok: false, reason: "SEAL_INCOMPLETE" };
  }
  if (integrityVersion !== SEALED_REVISION_INTEGRITY_VERSION) {
    return { ok: false, reason: "UNSUPPORTED_INTEGRITY_VERSION" };
  }
  if (!row.sealedAt || !row.sealedDigest) {
    return { ok: false, reason: "SEAL_INCOMPLETE" };
  }
  const storedManifest = parseRevisionAttributionManifest(
    row.attributionManifest,
  );
  if (!storedManifest) {
    return { ok: false, reason: "SEAL_INCOMPLETE" };
  }
  const liveManifest = buildRevisionAttributionManifest({
    authors: attribution.authors,
    contributors: attribution.contributors,
  });
  const expectedDigest = revisionSealDigest({
    contentHash: row.contentHash,
    authors: liveManifest.authors,
    contributors: liveManifest.contributors,
    schemaVersion: row.schemaVersion,
  });
  if (expectedDigest !== row.sealedDigest) {
    return { ok: false, reason: "DIGEST_MISMATCH" };
  }
  if (!manifestsMatch(storedManifest, liveManifest)) {
    return { ok: false, reason: "MANIFEST_MISMATCH" };
  }
  return { ok: true };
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
      extraUserIds?: readonly string[];
      extraGrantIds?: readonly string[];
      requireStepUp?: boolean;
      target?: ObjectScopeTarget;
      auditAction?: string;
      auditTargetType?: string;
      auditTargetId?: string;
    },
  ) {
    const userIds = Array.from(
      new Set([
        ctx.actor.id,
        ...(options?.targetUserId ? [options.targetUserId] : []),
        ...(options?.extraUserIds ?? []),
      ]),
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

      const [initRow] = await tx
        .select()
        .from(systemInitializationState)
        .where(eq(systemInitializationState.singleton, true))
        .for("update")
        .limit(1);

      const existingUsers = await tx
        .select({ id: users.id })
        .from(users)
        .limit(1);
      if (initRow?.ownerBootstrappedAt || existingUsers.length > 0) {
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

      const bootstrapNow = nowFn();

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

      await tx.insert(systemInitializationState).values({
        singleton: true,
        ownerBootstrappedAt: bootstrapNow,
        ownerUserId: userRow.id,
        updatedAt: bootstrapNow,
      });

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

  async function provisionFirstAdmin(input: {
    ownerUserId?: string;
    email: string;
    name: string;
    password: string;
    totpSecret: string;
    backupCodes: string[];
    grant: ProposedGrantSpec;
    requestId?: string;
  }) {
    const requestId = input.requestId ?? randomUUID();
    const parsedInput = provisionFirstAdminSchema.safeParse({
      ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
      email: input.email,
      name: input.name,
      password: input.password,
      totpSecret: input.totpSecret,
      backupCodes: input.backupCodes,
      grant: input.grant,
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
        "First Admin provisioning input failed validation.",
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
      await tx.execute(sql`SELECT pg_advisory_xact_lock(72819402)`);

      const [initRow] = await tx
        .select()
        .from(systemInitializationState)
        .where(eq(systemInitializationState.singleton, true))
        .for("update")
        .limit(1);

      const [ownerRow] = initRow?.ownerUserId
        ? await tx
            .select()
            .from(users)
            .where(eq(users.id, initRow.ownerUserId))
            .for("update")
            .limit(1)
        : [];

      if (
        !initRow?.ownerBootstrappedAt ||
        !ownerRow ||
        ownerRow.accountTier !== "owner" ||
        ownerRow.status !== "active" ||
        (validInput.ownerUserId && validInput.ownerUserId !== ownerRow.id)
      ) {
        return {
          initialized: false as const,
          error: new AuthHttpError(
            409,
            "OWNER_BOOTSTRAP_REQUIRED",
            "Active bootstrapped Owner is required before provisioning the first Admin.",
          ),
          audit: {
            actorUserId: ownerRow?.id ?? null,
            actorActiveGrantId: null,
            actorActiveRole: null,
            action: "user.provision_first_admin",
            targetType: "user",
            targetId: validInput.email,
            outcome: "denied" as const,
            traceId: requestId,
            redactedDiff: { code: "OWNER_BOOTSTRAP_REQUIRED" },
          },
        };
      }

      const existingAdmin = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.accountTier, "admin"))
        .limit(1);

      if (
        initRow.firstAdminProvisionedAt !== null ||
        existingAdmin.length > 0
      ) {
        return {
          initialized: false as const,
          error: new AuthHttpError(
            409,
            "FIRST_ADMIN_ALREADY_INITIALIZED",
            "First Admin initial provisioning ceremony is strictly one-time.",
          ),
          audit: {
            actorUserId: ownerRow.id,
            actorActiveGrantId: null,
            actorActiveRole: null,
            action: "user.provision_first_admin",
            targetType: "user",
            targetId: validInput.email,
            outcome: "denied" as const,
            traceId: requestId,
            redactedDiff: { code: "FIRST_ADMIN_ALREADY_INITIALIZED" },
          },
        };
      }

      const existingEmail = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, validInput.email))
        .limit(1);
      if (existingEmail.length > 0) {
        return {
          initialized: false as const,
          error: new AuthHttpError(
            409,
            "USER_EXISTS",
            "Email is already registered.",
          ),
          audit: {
            actorUserId: ownerRow.id,
            actorActiveGrantId: null,
            actorActiveRole: null,
            action: "user.provision_first_admin",
            targetType: "user",
            targetId: validInput.email,
            outcome: "denied" as const,
            traceId: requestId,
            redactedDiff: { code: "USER_EXISTS" },
          },
        };
      }

      const ceremonyNow = nowFn();

      const [adminRow] = await tx
        .insert(users)
        .values({
          email: validInput.email,
          name: validInput.name,
          emailVerified: true,
          twoFactorEnabled: true,
          status: "active",
          accountTier: "admin",
          switchEligible: false,
          authzEpoch: 1,
          version: 1,
        })
        .returning();

      if (!adminRow) {
        throw new Error("Failed to create first Admin.");
      }

      const [grantRow] = await tx
        .insert(roleGrants)
        .values({
          userId: adminRow.id,
          role: "admin",
          scopeType: validInput.grant.scopeType,
          scopeKey: validInput.grant.scopeKey,
          grantedByUserId: ownerRow.id,
        })
        .returning();

      if (!grantRow) {
        throw new Error("Failed to create first Admin grant.");
      }

      await tx
        .update(users)
        .set({ homeGrantId: grantRow.id })
        .where(eq(users.id, adminRow.id));

      await tx
        .update(systemInitializationState)
        .set({
          firstAdminProvisionedAt: ceremonyNow,
          firstAdminUserId: adminRow.id,
          updatedAt: ceremonyNow,
        })
        .where(eq(systemInitializationState.singleton, true));

      await tx.insert(authAccounts).values({
        accountId: adminRow.id,
        providerId: "credential",
        userId: adminRow.id,
        password: passwordHash,
      });

      await tx.insert(authTwoFactors).values({
        userId: adminRow.id,
        secret: encryptedSecret,
        backupCodes: encryptedBackupCodes,
        verified: true,
        failedVerificationCount: 0,
      });

      await recordAuditFailClosed(tx, {
        actorUserId: ownerRow.id,
        actorActiveGrantId: null,
        actorActiveRole: null,
        action: "user.provision_first_admin",
        targetType: "user",
        targetId: adminRow.id,
        outcome: "allowed",
        traceId: requestId,
        redactedDiff: {
          accountTier: "admin",
          switchEligible: false,
          grantRole: "admin",
          scopeKey: validInput.grant.scopeKey,
        },
      });

      return {
        initialized: true as const,
        userId: adminRow.id,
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

    const normalizedEmail = input.email.trim().toLowerCase();
    const invitationId = randomUUID();
    const pendingPlaceholderToken = `pending:${invitationId}:${generateOpaqueToken(32)}`;
    const issuedStaffToken =
      input.accountTier === "staff" ? generateOpaqueToken(32) : null;
    const tokenHash = hashToken(issuedStaffToken ?? pendingPlaceholderToken);

    const txResult = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, "users.invite", {
        requireStepUp: true,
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

      if (authz.activeGrant.role !== "owner") {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Only an active Owner can create invitations.",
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

      if (
        input.accountTier === "owner" ||
        input.grants.some((grant) => grant.role === "owner")
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Owner tier and Owner role grants cannot be provisioned via invitation (single-Owner invariant).",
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
            "Admin and Staff accounts are fixed-role and cannot receive switch eligibility.",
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

      for (const grant of input.grants) {
        if (
          !canTierHoldRole(input.accountTier, grant.role) ||
          !canRoleHoldScope(grant.role, grant.scopeType)
        ) {
          return {
            ok: false as const,
            error: new AuthHttpError(
              422,
              "TIER_VIOLATION",
              `Grant ${grant.role} (${grant.scopeType}) is invalid for tier ${input.accountTier}.`,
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
                code: "TIER_VIOLATION",
                accountTier: input.accountTier,
              },
            },
          };
        }
      }

      const expiresAt = new Date(
        authz.now.getTime() + input.expiresInHours * 60 * 60 * 1000,
      );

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

      const trimmedName = input.name.trim();
      const proposalHash = hashProposal({
        kind: "user_invitation",
        invitationId,
        email: normalizedEmail,
        name: trimmedName,
        accountTier: input.accountTier,
        switchEligible: false,
        proposedGrants: input.grants,
        homeGrantIndex: input.homeGrantIndex,
        expiresAt: expiresAt.toISOString(),
        requesterAuthzEpoch: authz.actor.authzEpoch,
      });

      const approvalRequired = input.accountTier === "admin";
      const approvalStatus = approvalRequired ? "pending" : "approved";

      const [invitation] = await tx
        .insert(userInvitations)
        .values({
          id: invitationId,
          email: normalizedEmail,
          name: trimmedName,
          tokenHash,
          invitedByUserId: authz.actor.id,
          accountTier: input.accountTier,
          switchEligible: false,
          proposedGrants: input.grants,
          homeGrantIndex: input.homeGrantIndex,
          approvalStatus,
          proposalHash,
          requesterAuthzEpoch: authz.actor.authzEpoch,
          approvedByUserId: approvalRequired ? null : authz.actor.id,
          approvedByGrantId: approvalRequired ? null : authz.activeGrant.id,
          approvedAt: approvalRequired ? null : authz.now,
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
          switchEligible: false,
          approvalStatus,
          proposalHash,
          grantCount: input.grants.length,
        },
      });

      return { ok: true as const, invitation, approvalRequired, proposalHash };
    });

    if (!txResult.ok) {
      if (txResult.audit) {
        await recordAuditFailClosed(deps.db, txResult.audit);
      }
      throw txResult.error;
    }

    if (txResult.approvalRequired) {
      return {
        invitationId: txResult.invitation.id,
        email: txResult.invitation.email,
        expiresAt: txResult.invitation.expiresAt.toISOString(),
        approvalRequired: true as const,
        approvalStatus: "pending" as const,
        proposalHash: txResult.proposalHash,
      };
    }

    return {
      invitationId: txResult.invitation.id,
      token: issuedStaffToken!,
      email: txResult.invitation.email,
      expiresAt: txResult.invitation.expiresAt.toISOString(),
      approvalRequired: false as const,
      approvalStatus: "approved" as const,
      proposalHash: txResult.proposalHash,
    };
  }

  async function confirmAdminInvitation(
    ctx: AuthenticatedContext,
    input: {
      invitationId: string;
      proposalHash: string;
      decision: "approved" | "rejected";
      reason?: string;
    },
  ) {
    const decisionAuditAction =
      input.decision === "rejected"
        ? "user.invitation.reject"
        : "user.invitation.confirm";
    const generatedToken =
      input.decision === "approved" ? generateOpaqueToken(32) : null;

    const txResult = await deps.db.transaction(async (tx) => {
      const [invSnapshot] = await tx
        .select({
          invitedByUserId: userInvitations.invitedByUserId,
        })
        .from(userInvitations)
        .where(eq(userInvitations.id, input.invitationId))
        .limit(1);

      const authz = await lockAndAuthorizeInTx(tx, ctx, "governance.confirm", {
        ...(invSnapshot ? { extraUserIds: [invSnapshot.invitedByUserId] } : {}),
        requireStepUp: true,
        auditAction: decisionAuditAction,
        auditTargetType: "invitation",
        auditTargetId: input.invitationId,
      });
      if (!authz.allowed) {
        return { ok: false as const, error: authz.error, audit: authz.audit };
      }

      const [invitation] = await tx
        .select()
        .from(userInvitations)
        .where(eq(userInvitations.id, input.invitationId))
        .for("update")
        .limit(1);

      if (!invitation) {
        return {
          ok: false as const,
          error: new AuthHttpError(404, "NOT_FOUND", "Invitation not found."),
          audit: null,
        };
      }

      if (
        invitation.accountTier !== "admin" ||
        invitation.approvalStatus !== "pending" ||
        invitation.revokedAt !== null ||
        invitation.acceptedAt !== null
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "APPROVAL_REPLAY",
            `Invitation cannot be decided in status ${invitation.approvalStatus}.`,
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "invitation",
            targetId: invitation.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "APPROVAL_REPLAY" },
          },
        };
      }

      const decisionNow = nowFn();
      const postLockDecision = authorizeAction({
        actor: authz.actor,
        session: authz.session,
        activeGrant: authz.activeGrant,
        permission: "governance.confirm",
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
            targetType: "invitation",
            targetId: invitation.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: postLockDecision.code },
          },
        };
      }

      if (invitation.proposalHash !== input.proposalHash) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "HASH_MISMATCH",
            "Invitation confirmation hash does not match stored invitation.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "invitation",
            targetId: invitation.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "HASH_MISMATCH" },
          },
        };
      }

      if (invitation.expiresAt.getTime() <= decisionNow.getTime()) {
        await tx
          .update(userInvitations)
          .set({
            approvalStatus: "rejected",
            revokedAt: decisionNow,
            decisionReason: "Invitation expired prior to confirmation.",
            updatedAt: decisionNow,
            version: invitation.version + 1,
          })
          .where(eq(userInvitations.id, invitation.id));
        await recordAuditFailClosed(tx, {
          actorUserId: authz.actor.id,
          actorActiveGrantId: authz.activeGrant.id,
          actorActiveRole: authz.activeGrant.role,
          action: decisionAuditAction,
          targetType: "invitation",
          targetId: invitation.id,
          outcome: "denied",
          traceId: ctx.requestId,
          redactedDiff: { code: "PROPOSAL_EXPIRED" },
        });
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "PROPOSAL_EXPIRED",
            "Admin invitation has expired before confirmation.",
          ),
          audit: null,
        };
      }

      if (authz.actor.email.toLowerCase() === invitation.email.toLowerCase()) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "SELF_ACTION_DENIED",
            "Approver cannot confirm an invitation addressed to their own email.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "invitation",
            targetId: invitation.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "SELF_ACTION_DENIED" },
          },
        };
      }

      const requesterRow = authz.usersById.get(invitation.invitedByUserId);
      const requesterLiveGrants = await tx
        .select()
        .from(roleGrants)
        .where(
          and(
            eq(roleGrants.userId, invitation.invitedByUserId),
            eq(roleGrants.role, "owner"),
            isNull(roleGrants.revokedAt),
          ),
        )
        .for("update");
      if (
        !requesterRow ||
        requesterRow.status !== "active" ||
        requesterRow.accountTier !== "owner" ||
        requesterRow.authzEpoch !== invitation.requesterAuthzEpoch ||
        requesterLiveGrants.length === 0
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "REQUESTER_AUTHORITY_INVALID",
            "Requester Owner authority or epoch is no longer valid for this invitation.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "invitation",
            targetId: invitation.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "REQUESTER_AUTHORITY_INVALID" },
          },
        };
      }

      const proposedGrants = (invitation.proposedGrants ??
        []) as ProposedGrantSpec[];
      const governanceCheck = validateGovernanceConfirmation({
        approverActor: authz.actor,
        approverGrant: authz.activeGrant,
        requesterUserId: invitation.invitedByUserId,
        targetTier: "admin",
        proposedTier: "admin",
        proposedGrants,
      });
      if (!governanceCheck.allowed) {
        return {
          ok: false as const,
          error: mapDenyDecisionToHttp(governanceCheck),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "invitation",
            targetId: invitation.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: governanceCheck.code },
          },
        };
      }

      if (input.decision === "rejected") {
        await tx
          .update(userInvitations)
          .set({
            approvalStatus: "rejected",
            revokedAt: decisionNow,
            approvedByUserId: authz.actor.id,
            approvedByGrantId: authz.activeGrant.id,
            approvedAt: decisionNow,
            decisionReason: input.reason ?? "Rejected by independent Admin.",
            updatedAt: decisionNow,
            version: invitation.version + 1,
          })
          .where(eq(userInvitations.id, invitation.id));

        await recordAuditFailClosed(tx, {
          actorUserId: authz.actor.id,
          actorActiveGrantId: authz.activeGrant.id,
          actorActiveRole: authz.activeGrant.role,
          action: "user.invitation.reject",
          targetType: "invitation",
          targetId: invitation.id,
          outcome: "allowed",
          traceId: ctx.requestId,
          redactedDiff: {
            accountTier: "admin",
            requesterUserId: invitation.invitedByUserId,
          },
        });

        return {
          ok: true as const,
          data: {
            invitationId: invitation.id,
            approvalStatus: "rejected" as const,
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
          audit: null,
        };
      }

      const nextTokenHash = hashToken(generatedToken!);
      await tx
        .update(userInvitations)
        .set({
          tokenHash: nextTokenHash,
          approvalStatus: "approved",
          approvedByUserId: authz.actor.id,
          approvedByGrantId: authz.activeGrant.id,
          approvedAt: decisionNow,
          decisionReason: input.reason ?? "Confirmed by independent Admin.",
          updatedAt: decisionNow,
          version: invitation.version + 1,
        })
        .where(eq(userInvitations.id, invitation.id));

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "user.invitation.confirm",
        targetType: "invitation",
        targetId: invitation.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          accountTier: "admin",
          requesterUserId: invitation.invitedByUserId,
          proposalHash: invitation.proposalHash,
        },
      });

      return {
        ok: true as const,
        data: {
          invitationId: invitation.id,
          approvalStatus: "approved" as const,
          email: invitation.email,
          token: generatedToken!,
          expiresAt: invitation.expiresAt.toISOString(),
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
        invitation.approvalStatus !== "approved" ||
        invitation.expiresAt.getTime() <= txNow.getTime()
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            400,
            "INVALID_INVITATION",
            "Invitation token is invalid, unapproved, expired, or already used.",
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
      const expectedProposalHash = hashProposal({
        kind: "user_invitation",
        invitationId: invitation.id,
        email: invitation.email,
        name: invitation.name,
        accountTier: invitation.accountTier,
        switchEligible: invitation.switchEligible,
        proposedGrants: invitationGrants,
        homeGrantIndex: invitation.homeGrantIndex,
        expiresAt: invitation.expiresAt.toISOString(),
        requesterAuthzEpoch: invitation.requesterAuthzEpoch,
      });
      if (invitation.proposalHash !== expectedProposalHash) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "INVITATION_INTEGRITY_MISMATCH",
            "Stored invitation payload does not match confirmed proposal hash.",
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
            redactedDiff: { code: "INVITATION_INTEGRITY_MISMATCH" },
          },
        };
      }

      if (
        invitation.accountTier === "owner" ||
        invitationGrants.some((grant) => grant.role === "owner") ||
        invitation.switchEligible ||
        invitationGrants.some(
          (grant) =>
            !canTierHoldRole(
              invitation.accountTier as AccountTier,
              grant.role,
            ) || !canRoleHoldScope(grant.role, grant.scopeType),
        )
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "APPROVAL_REQUIRED",
            "Privileged owner or switch-eligible accounts cannot be provisioned via invitation.",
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
        requireStepUp: true,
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
      const delegation = validateGovernanceGrantProposal({
        actorId: authz.actor.id,
        actorGrant: authz.activeGrant,
        targetUser: targetActor,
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
      status?: "active" | "suspended" | "revoked";
      grants?: ProposedGrantSpec[];
      reason: string;
      expectedVersion: number;
    },
  ) {
    if (input.grants) {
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
    }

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
        targetCurrentTier: targetActor.accountTier,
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

      if (targetActor.status === "revoked" && input.status === "active") {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Permanently revoked accounts cannot be reactivated via account policy.",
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
            redactedDiff: { code: "DELEGATION_DENIED" },
          },
        };
      }

      if (input.grants) {
        for (const grant of input.grants) {
          if (grant.role === "owner") {
            return {
              ok: false as const,
              error: new AuthHttpError(
                403,
                "DELEGATION_DENIED",
                "Owner grants cannot be assigned via account policy changes.",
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
                redactedDiff: { code: "DELEGATION_DENIED" },
              },
            };
          }
          if (
            !canTierHoldRole(input.accountTier, grant.role) ||
            !canRoleHoldScope(grant.role, grant.scopeType)
          ) {
            return {
              ok: false as const,
              error: new AuthHttpError(
                422,
                "TIER_VIOLATION",
                `Grant ${grant.role} (${grant.scopeType}) is invalid for proposed tier ${input.accountTier}.`,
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
                redactedDiff: { code: "TIER_VIOLATION" },
              },
            };
          }
        }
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
      const liveGrants = liveGrantRows.map(toGrantRecord);

      const grantsCompatibleWithReduction =
        !input.grants ||
        ROLE_RANK[input.accountTier] < ROLE_RANK[targetActor.accountTier] ||
        isGrantSetReductionOnly(liveGrants, input.grants);

      const proposedStatus = input.status ?? targetActor.status;
      const isReduction =
        isAccountPolicyReductionOnly({
          currentTier: targetActor.accountTier,
          currentSwitchEligible: targetActor.switchEligible,
          currentHomeGrantId: targetActor.homeGrantId,
          currentStatus: targetActor.status,
          proposedTier: input.accountTier,
          proposedSwitchEligible: input.switchEligible,
          proposedHomeGrantId: input.homeGrantId,
          proposedStatus,
        }) && grantsCompatibleWithReduction;

      if (isReduction) {
        const validGrantIds: string[] = [];
        const desiredKeys = input.grants
          ? new Set(input.grants.map(normalizeGrantSpecKey))
          : null;

        for (const grantRow of liveGrantRows) {
          const specKey = normalizeGrantSpecKey({
            role: grantRow.role as Role,
            scopeType: grantRow.scopeType as ScopeType,
            scopeKey: grantRow.scopeKey,
          });
          const keep =
            canTierHoldRole(input.accountTier, grantRow.role as Role) &&
            (desiredKeys === null || desiredKeys.has(specKey));
          if (!keep) {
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

        const nextEpoch = targetActor.authzEpoch + 1;
        const nextVersion = targetActor.version + 1;

        await tx
          .update(users)
          .set({
            accountTier: input.accountTier,
            switchEligible: false,
            homeGrantId: null,
            authzEpoch: nextEpoch,
            version: nextVersion,
            updatedAt: authz.now,
          })
          .where(eq(users.id, targetActor.id));

        if (input.grants) {
          const existingKeys = new Set(
            liveGrantRows
              .filter((r) => validGrantIds.includes(r.id))
              .map((r) =>
                normalizeGrantSpecKey({
                  role: r.role as Role,
                  scopeType: r.scopeType as ScopeType,
                  scopeKey: r.scopeKey,
                }),
              ),
          );
          for (const spec of input.grants) {
            if (!existingKeys.has(normalizeGrantSpecKey(spec))) {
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
              if (inserted) validGrantIds.push(inserted.id);
            }
          }
        }

        const nextHomeGrantId =
          input.homeGrantId && validGrantIds.includes(input.homeGrantId)
            ? input.homeGrantId
            : input.grants && validGrantIds.length > 0
              ? validGrantIds[0]!
              : null;
        const nextStatus: UserStatus =
          input.status !== undefined
            ? input.status
            : nextHomeGrantId === null
              ? "suspended"
              : targetActor.status;

        await tx
          .update(users)
          .set({
            homeGrantId: nextHomeGrantId,
            status: nextStatus,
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
            priorStatus: targetActor.status,
            newStatus: nextStatus,
            priorSwitchEligible: targetActor.switchEligible,
            newSwitchEligible: false,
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
            switchEligible: false,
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
        ...(input.status ? { proposedStatus: input.status } : {}),
        ...(input.grants ? { proposedGrants: input.grants } : {}),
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
          proposedStatus: input.status ?? null,
          proposedGrants: input.grants ?? null,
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
          proposedStatus: input.status ?? null,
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

  async function revokeUserSessions(
    ctx: AuthenticatedContext,
    input: {
      targetUserId: string;
      reason: string;
      expectedVersion: number;
    },
  ) {
    const txResult = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, "roles.manage", {
        targetUserId: input.targetUserId,
        requireStepUp: true,
        auditAction: "user.sessions.revoke",
        auditTargetType: "user",
        auditTargetId: input.targetUserId,
      });
      if (!authz.allowed) {
        return { ok: false as const, error: authz.error, audit: authz.audit };
      }

      if (authz.activeGrant.role !== "owner") {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Only an active Owner can revoke another user's sessions.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "user.sessions.revoke",
            targetType: "user",
            targetId: input.targetUserId,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "DELEGATION_DENIED" },
          },
        };
      }

      if (authz.actor.id === input.targetUserId) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "SELF_ACTION_DENIED",
            "Owner cannot use administrative target revocation on themselves; use sign-out.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "user.sessions.revoke",
            targetType: "user",
            targetId: input.targetUserId,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "SELF_ACTION_DENIED" },
          },
        };
      }

      const targetRow = authz.usersById.get(input.targetUserId);
      if (!targetRow) {
        return {
          ok: false as const,
          error: new AuthHttpError(404, "NOT_FOUND", "Target user not found."),
          audit: null,
        };
      }
      if (targetRow.accountTier === "owner") {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "DELEGATION_DENIED",
            "Sole Owner account sessions cannot be revoked via normal target admin API.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "user.sessions.revoke",
            targetType: "user",
            targetId: targetRow.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "DELEGATION_DENIED" },
          },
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

      const revokedRows = await tx
        .update(sessions)
        .set({ revokedAt: authz.now, updatedAt: authz.now })
        .where(
          and(eq(sessions.userId, targetRow.id), isNull(sessions.revokedAt)),
        )
        .returning({ id: sessions.id });

      const nextEpoch = targetRow.authzEpoch + 1;
      const nextVersion = targetRow.version + 1;
      await tx
        .update(users)
        .set({
          authzEpoch: nextEpoch,
          version: nextVersion,
          updatedAt: authz.now,
        })
        .where(eq(users.id, targetRow.id));

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "user.sessions.revoke",
        targetType: "user",
        targetId: targetRow.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          revokedSessionCount: revokedRows.length,
          authzEpoch: nextEpoch,
          reason: input.reason,
        },
      });

      return {
        ok: true as const,
        data: {
          targetUserId: targetRow.id,
          revokedSessionCount: revokedRows.length,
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
      const [changeSnapshot] = await tx
        .select({
          requesterUserId: authorizationChanges.requesterUserId,
          requesterGrantId: authorizationChanges.requesterGrantId,
        })
        .from(authorizationChanges)
        .where(eq(authorizationChanges.id, input.changeId))
        .limit(1);

      const authz = await lockAndAuthorizeInTx(tx, ctx, "governance.confirm", {
        targetUserId: input.targetUserId,
        ...(changeSnapshot
          ? {
              extraUserIds: [changeSnapshot.requesterUserId],
              extraGrantIds: [changeSnapshot.requesterGrantId],
            }
          : {}),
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

      const targetRow = authz.usersById.get(changeRow.targetUserId);
      if (!targetRow) {
        return {
          ok: false as const,
          error: new AuthHttpError(404, "NOT_FOUND", "Target user not found."),
          audit: null,
        };
      }

      const requesterRow = authz.usersById.get(changeRow.requesterUserId);
      const requesterGrantRow = authz.grantsById.get(
        changeRow.requesterGrantId,
      );
      if (
        !requesterRow ||
        requesterRow.status !== "active" ||
        requesterRow.accountTier !== "owner" ||
        !requesterGrantRow ||
        requesterGrantRow.userId !== changeRow.requesterUserId ||
        requesterGrantRow.role !== "owner" ||
        requesterGrantRow.revokedAt !== null
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "REQUESTER_AUTHORITY_INVALID",
            "Requester Owner authority is no longer active for this proposal.",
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
            redactedDiff: { code: "REQUESTER_AUTHORITY_INVALID" },
          },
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
        permission: "governance.confirm",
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

      const confirmationDecision = validateGovernanceConfirmation({
        approverActor: authz.actor,
        approverGrant: authz.activeGrant,
        requesterUserId: changeRow.requesterUserId,
        targetUserId: changeRow.targetUserId,
        targetTier: targetActor.accountTier,
        proposedTier: changeRow.proposedTier as AccountTier | null,
        targetCurrentGrants: liveGrants,
        proposedGrants:
          changeRow.proposedGrants !== null ? proposedSpecs : null,
      });
      if (!confirmationDecision.allowed) {
        return {
          ok: false as const,
          error: mapDenyDecisionToHttp(confirmationDecision),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: decisionAuditAction,
            targetType: "authorization_change",
            targetId: changeRow.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: confirmationDecision.code },
          },
        };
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
                grantedByUserId: changeRow.requesterUserId,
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
        const hasProposedGrants = changeRow.proposedGrants !== null;
        const desiredKeys = hasProposedGrants
          ? new Set(proposedSpecs.map(normalizeGrantSpecKey))
          : null;

        const validGrantIds: string[] = [];
        for (const row of liveGrantRows) {
          const specKey = normalizeGrantSpecKey({
            role: row.role as Role,
            scopeType: row.scopeType as ScopeType,
            scopeKey: row.scopeKey,
          });
          const keep =
            canTierHoldRole(nextTier, row.role as Role) &&
            (desiredKeys === null || desiredKeys.has(specKey));
          if (!keep) {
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

        await tx
          .update(users)
          .set({
            accountTier: nextTier,
            switchEligible: false,
            homeGrantId: null,
            authzEpoch: nextEpoch,
            version: nextVersion,
            updatedAt: decisionNow,
          })
          .where(eq(users.id, targetActor.id));

        if (hasProposedGrants) {
          const existingKeptKeys = new Set(
            liveGrantRows
              .filter((r) => validGrantIds.includes(r.id))
              .map((r) =>
                normalizeGrantSpecKey({
                  role: r.role as Role,
                  scopeType: r.scopeType as ScopeType,
                  scopeKey: r.scopeKey,
                }),
              ),
          );
          for (const spec of proposedSpecs) {
            if (!existingKeptKeys.has(normalizeGrantSpecKey(spec))) {
              const [inserted] = await tx
                .insert(roleGrants)
                .values({
                  userId: targetActor.id,
                  role: spec.role,
                  scopeType: spec.scopeType,
                  scopeKey: spec.scopeKey,
                  grantedByUserId: changeRow.requesterUserId,
                })
                .returning();
              if (inserted) validGrantIds.push(inserted.id);
            }
          }
        }

        const requestedHome =
          changeRow.proposedHomeGrantId ?? targetActor.homeGrantId;
        const nextHomeGrantId =
          requestedHome && validGrantIds.includes(requestedHome)
            ? requestedHome
            : (validGrantIds[0] ?? null);
        const nextStatus: UserStatus =
          (changeRow.proposedStatus as UserStatus | null) ??
          (nextHomeGrantId === null ? "suspended" : targetActor.status);

        await tx
          .update(users)
          .set({
            homeGrantId: nextHomeGrantId,
            status: nextStatus,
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

      await tx
        .update(authorizationChanges)
        .set({
          decision: "cancelled",
          decisionReason: "Superseded by approved authorization change.",
          decidedAt: decisionNow,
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

    const isOwnOnly = ctx.activeGrant.role === "staff";

    let rows;
    if (isOwnOnly) {
      rows = await deps.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.actorUserId, ctx.actor.id))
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
    } else if (ctx.activeGrant.role === "admin") {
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

  // ---- M03 Article Studio (ART-01/ART-03/ART-04 service surface) ----
  // Lock order inside article mutations: articles (by id) -> users (sorted)
  // -> sessions -> grants (sorted), matching lockAndAuthorizeInTx. Article
  // mutations never require step-up; the login-time MFA session plus
  // post-lock authorization is the gate (autosave compatibility).

  type ArticleTx = AuditTx;

  function toArticleScopeTarget(row: {
    ownerUserId: string;
    deskScopeKey: string;
  }): ObjectScopeTarget {
    return { ownerId: row.ownerUserId, deskKey: row.deskScopeKey };
  }

  function articleHash(input: CanonicalSnapshotInput): string {
    return createHash("sha256")
      .update(canonicalSnapshotJson(input))
      .digest("hex");
  }

  async function loadRevisionAttribution(
    revisionId: string,
  ): Promise<RevisionAttributionSnapshot | null> {
    const authorRows = await deps.db
      .select({ userId: editorialProfiles.userId })
      .from(revisionAuthors)
      .innerJoin(
        editorialProfiles,
        eq(revisionAuthors.profileId, editorialProfiles.id),
      )
      .where(eq(revisionAuthors.revisionId, revisionId))
      .orderBy(asc(revisionAuthors.authorOrder));
    const authorUserIds: string[] = [];
    for (const row of authorRows) {
      // A legacy-free v2 author profile must always resolve to a user; a null
      // user means the attribution rows were mutated outside the service.
      if (row.userId === null) return null;
      authorUserIds.push(row.userId);
    }
    const contributorRows = await deps.db
      .select({ userId: revisionContributors.userId })
      .from(revisionContributors)
      .where(eq(revisionContributors.revisionId, revisionId));
    return buildRevisionAttributionManifest({
      authors: authorUserIds,
      contributors: contributorRows.map((row) => row.userId),
    });
  }

  async function assertRevisionIntegrity(
    ctx: AuthenticatedContext,
    articleId: string,
    revisionRow: typeof articleRevisions.$inferSelect,
  ): Promise<void> {
    let verdict: { ok: true } | { ok: false; reason: RevisionIntegrityFailure };
    // F1-SVC: only sealed revisions may ever be served. A v1/v2 row with
    // sealed_at IS NULL is still in its creation window (or was tampered) and
    // must fail closed instead of falling back to the legacy content check.
    if (!revisionRow.sealedAt) {
      verdict = { ok: false, reason: "SEAL_INCOMPLETE" };
    } else if (revisionRow.integrityVersion === "v1") {
      // Legacy rows keep the content-only check, but must be sealed first.
      verdict = verifyArticleRevisionIntegrity(revisionRow);
    } else if (
      revisionRow.integrityVersion === SEALED_REVISION_INTEGRITY_VERSION
    ) {
      const attribution = await loadRevisionAttribution(revisionRow.id);
      verdict = attribution
        ? verifyArticleRevisionSealIntegrity(revisionRow, attribution)
        : { ok: false, reason: "INVALID_ATTRIBUTION" };
    } else if (revisionRow.integrityVersion === "v3") {
      // Batch 2 — v3 revisions bind media/taxonomy manifests against live
      // rows. Legacy v1/v2 rows keep their paths above.
      const attribution = await loadRevisionAttribution(revisionRow.id);
      if (!attribution) {
        verdict = { ok: false, reason: "INVALID_ATTRIBUTION" };
      } else {
        const row = revisionRow as typeof revisionRow & {
          mediaManifest?: unknown;
          taxonomyManifest?: unknown;
        };
        const v3 = await verifyRevisionSealV3WithDeps(
          createSealV3Deps(deps.db),
          revisionRow.id,
          {
            contentHash: revisionRow.contentHash,
            schemaVersion: revisionRow.schemaVersion,
            integrityVersion: revisionRow.integrityVersion,
            sealedAt: revisionRow.sealedAt,
            sealedDigest: revisionRow.sealedDigest,
            mediaManifest: row.mediaManifest,
            taxonomyManifest: row.taxonomyManifest,
          },
          {
            authors: attribution.authors,
            contributors: attribution.contributors,
          },
        );
        // LEGACY cannot occur here (this branch only runs for v3 rows);
        // map it defensively so the failure taxonomy stays closed.
        verdict = v3.ok
          ? { ok: true }
          : {
              ok: false,
              reason:
                v3.reason === "LEGACY_INTEGRITY_VERSION"
                  ? "INVALID_MANIFEST"
                  : v3.reason,
            };
      }
    } else {
      // F5: never degrade an unknown version to the legacy path.
      verdict = { ok: false, reason: "UNSUPPORTED_INTEGRITY_VERSION" };
    }
    if (verdict.ok) return;
    await recordAuditFailClosed(deps.db, {
      actorUserId: ctx.actor.id,
      actorActiveGrantId: ctx.activeGrant.id,
      actorActiveRole: ctx.activeGrant.role,
      action: "article.revision.integrity",
      targetType: "article",
      targetId: articleId,
      outcome: "denied",
      traceId: ctx.requestId,
      redactedDiff: { code: "ARTICLE_CORRUPT", reason: verdict.reason },
    });
    throw new AuthHttpError(
      503,
      "ARTICLE_CORRUPT",
      "Article revision failed integrity verification.",
    );
  }

  function mapAuthorUserIds(
    orderedProfileIds: readonly string[],
    profileRows: ReadonlyArray<{ id: string; userId: string | null }>,
  ): string[] | null {
    const userIdByProfile = new Map(
      profileRows.map((row) => [row.id, row.userId]),
    );
    const userIds: string[] = [];
    for (const profileId of orderedProfileIds) {
      const userId = userIdByProfile.get(profileId);
      if (!userId) return null;
      userIds.push(userId);
    }
    return userIds;
  }

  /**
   * Batch 2 — live-row loaders for v3 verification. Read-only; the verifier
   * never mutates. Works on the pooled database (read paths) and inside a
   * creation transaction (the membership rows are already inserted there).
   */
  function createSealV3Deps(executor: Pick<CmsDatabase, "select">): SealV3Deps {
    return {
      async loadRevisionMediaBindings(revisionId: string) {
        return executor
          .select({
            assetId: revisionMedia.assetId,
            variantId: revisionMedia.variantId,
          })
          .from(revisionMedia)
          .where(eq(revisionMedia.revisionId, revisionId));
      },
      async loadMediaAsset(assetId: string) {
        const [row] = await executor
          .select({
            id: mediaAssets.id,
            version: mediaAssets.version,
            license: mediaAssets.license,
            credit: mediaAssets.credit,
            altText: mediaAssets.altText,
          })
          .from(mediaAssets)
          .where(eq(mediaAssets.id, assetId))
          .limit(1);
        return row ?? null;
      },
      async loadMediaVariant(assetId: string, variantId: string) {
        const [row] = await executor
          .select({
            id: mediaVariants.id,
            assetId: mediaVariants.assetId,
            checksum: mediaVariants.checksum,
          })
          .from(mediaVariants)
          .where(
            and(
              eq(mediaVariants.id, variantId),
              eq(mediaVariants.assetId, assetId),
            ),
          )
          .limit(1);
        if (!row || !row.checksum) return null;
        return { id: row.id, assetId: row.assetId, checksum: row.checksum };
      },
      async loadRevisionTaxonomyBindings(revisionId: string) {
        const [cats, regs, tagRows] = await Promise.all([
          executor
            .select({ termId: revisionCategories.categoryId })
            .from(revisionCategories)
            .where(eq(revisionCategories.revisionId, revisionId)),
          executor
            .select({ termId: revisionRegions.regionId })
            .from(revisionRegions)
            .where(eq(revisionRegions.revisionId, revisionId)),
          executor
            .select({ termId: revisionTags.tagId })
            .from(revisionTags)
            .where(eq(revisionTags.revisionId, revisionId)),
        ]);
        return [
          ...cats.map((row) => ({
            kind: "category" as const,
            termId: row.termId,
          })),
          ...regs.map((row) => ({
            kind: "region" as const,
            termId: row.termId,
          })),
          ...tagRows.map((row) => ({
            kind: "tag" as const,
            termId: row.termId,
          })),
        ];
      },
      async loadTaxonomyTerm(kind: TaxonomyTermKind, termId: string) {
        if (kind === "category") {
          const [row] = await executor
            .select({
              id: categories.id,
              version: categories.version,
              slug: categories.slug,
            })
            .from(categories)
            .where(eq(categories.id, termId))
            .limit(1);
          return row ? { ...row, kind } : null;
        }
        if (kind === "region") {
          const [row] = await executor
            .select({
              id: regions.id,
              version: regions.version,
              slug: regions.slug,
            })
            .from(regions)
            .where(eq(regions.id, termId))
            .limit(1);
          return row ? { ...row, kind } : null;
        }
        const [row] = await executor
          .select({ id: tags.id, version: tags.version, slug: tags.slug })
          .from(tags)
          .where(eq(tags.id, termId))
          .limit(1);
        return row ? { ...row, kind } : null;
      },
    };
  }

  /**
   * Batch 2 — insert validated media + taxonomy memberships for a new
   * revision, then return the manifest sources for the v3 seal. Must run
   * after attribution inserts and before `sealRevisionInTx` in the same
   * transaction; the one-way seal freezes every membership row.
   */
  async function insertRevisionReferences(
    tx: ArticleTx,
    ctx: AuthenticatedContext,
    article: { id: string; deskScopeKey: string },
    revisionId: string,
    references: RevisionReferencesInput | undefined,
  ): Promise<{
    media: RevisionMediaSource[];
    taxonomy: RevisionTaxonomySource[];
  }> {
    const empty = { media: [], taxonomy: [] } as {
      media: RevisionMediaSource[];
      taxonomy: RevisionTaxonomySource[];
    };
    if (!references) return empty;
    const mediaRefs = references.media ?? [];
    const classification = references.taxonomy;
    const hasTaxonomy =
      !!classification &&
      (classification.categories.length > 0 ||
        classification.regions.length > 0 ||
        classification.tags.length > 0);
    if (mediaRefs.length === 0 && !hasTaxonomy) return empty;

    const seenMedia = new Set<string>();
    const media: RevisionMediaSource[] = [];
    for (const [position, ref] of mediaRefs.entries()) {
      const bindingKey = `${ref.asset}\u0000${ref.variant}`;
      if (seenMedia.has(bindingKey)) {
        throw new AuthHttpError(
          409,
          "MEDIA_DUPLICATE_REFERENCE",
          "The same asset variant is referenced twice.",
        );
      }
      seenMedia.add(bindingKey);
      const verdict = await validateMediaReference(tx, {
        assetId: ref.asset,
        variantId: ref.variant,
      });
      if (!verdict.ok) {
        throw new AuthHttpError(
          409,
          verdict.code,
          "Media reference is not eligible.",
        );
      }
      const [assetRow] = await tx
        .select({
          ownerUserId: mediaAssets.ownerUserId,
          deskScopeKey: mediaAssets.deskScopeKey,
          version: mediaAssets.version,
          license: mediaAssets.license,
          credit: mediaAssets.credit,
          altText: mediaAssets.altText,
        })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, ref.asset))
        .limit(1);
      const [variantRow] = await tx
        .select({
          checksum: mediaVariants.checksum,
          assetId: mediaVariants.assetId,
        })
        .from(mediaVariants)
        .where(
          and(
            eq(mediaVariants.id, ref.variant),
            eq(mediaVariants.assetId, ref.asset),
          ),
        )
        .limit(1);
      if (!assetRow || !variantRow || !variantRow.checksum) {
        throw new AuthHttpError(
          409,
          "MEDIA_ASSET_MISSING",
          "Media reference is not eligible.",
        );
      }
      // Ownership: staff may attach only their own assets; Admins may attach
      // in-scope assets (org grant covers all desks, desk grant its desk).
      // Owners never hold article.edit so they cannot reach this path.
      const grant = ctx.activeGrant;
      const ownAsset = assetRow.ownerUserId === ctx.actor.id;
      const adminScopeOk =
        grant.role === "admin" &&
        (grant.scopeType === "org" || grant.scopeKey === article.deskScopeKey);
      if (!ownAsset && !adminScopeOk) {
        throw new AuthHttpError(
          403,
          "MEDIA_SCOPE_DENIED",
          "Media asset is outside the active scope.",
        );
      }
      // The snapshot binds live values; a stale client snapshot fails closed
      // instead of silently binding different rights or checksums.
      if (
        ref.version !== assetRow.version ||
        ref.checksum !== variantRow.checksum ||
        ref.license !== assetRow.license ||
        ref.credit !== assetRow.credit ||
        ref.alt !== assetRow.altText
      ) {
        throw new AuthHttpError(
          409,
          "MEDIA_SNAPSHOT_MISMATCH",
          "Media snapshot does not match the live asset.",
        );
      }
      await tx.insert(revisionMedia).values({
        revisionId,
        assetId: ref.asset,
        variantId: ref.variant,
        role: "inline",
        position,
      });
      media.push({
        assetId: ref.asset,
        assetVersion: assetRow.version,
        variantId: ref.variant,
        variantChecksum: variantRow.checksum,
        license: assetRow.license,
        credit: assetRow.credit,
        alt: assetRow.altText,
      });
    }

    const taxonomy: RevisionTaxonomySource[] = [];
    if (hasTaxonomy && classification) {
      const seenTerms = new Set<string>();
      for (const entry of classification.categories) {
        const key = `category\u0000${entry.termId}`;
        if (seenTerms.has(key)) {
          throw new AuthHttpError(
            409,
            "TAXONOMY_DUPLICATE_REFERENCE",
            "The same term is classified twice.",
          );
        }
        seenTerms.add(key);
      }
      for (const entry of classification.regions) {
        const key = `region\u0000${entry.termId}`;
        if (seenTerms.has(key)) {
          throw new AuthHttpError(
            409,
            "TAXONOMY_DUPLICATE_REFERENCE",
            "The same term is classified twice.",
          );
        }
        seenTerms.add(key);
      }
      if (new Set(classification.tags).size !== classification.tags.length) {
        throw new AuthHttpError(
          409,
          "TAXONOMY_DUPLICATE_REFERENCE",
          "The same term is classified twice.",
        );
      }
      for (const entry of classification.categories) {
        const [term] = await tx
          .select({
            id: categories.id,
            version: categories.version,
            slug: categories.slug,
            state: categories.state,
          })
          .from(categories)
          .where(eq(categories.id, entry.termId))
          .limit(1);
        if (!term || term.state !== "active") {
          throw new AuthHttpError(
            409,
            "TAXONOMY_TERM_UNKNOWN",
            "A category reference is unknown or inactive.",
          );
        }
        await tx.insert(revisionCategories).values({
          revisionId,
          categoryId: entry.termId,
          isPrimary: entry.isPrimary,
        });
        taxonomy.push({
          kind: "category",
          termId: term.id,
          version: term.version,
          slug: term.slug,
        });
      }
      for (const entry of classification.regions) {
        const [term] = await tx
          .select({
            id: regions.id,
            version: regions.version,
            slug: regions.slug,
            state: regions.state,
          })
          .from(regions)
          .where(eq(regions.id, entry.termId))
          .limit(1);
        if (!term || term.state !== "active") {
          throw new AuthHttpError(
            409,
            "TAXONOMY_TERM_UNKNOWN",
            "A region reference is unknown or inactive.",
          );
        }
        await tx.insert(revisionRegions).values({
          revisionId,
          regionId: entry.termId,
          isPrimary: entry.isPrimary,
        });
        taxonomy.push({
          kind: "region",
          termId: term.id,
          version: term.version,
          slug: term.slug,
        });
      }
      for (const termId of classification.tags) {
        const [term] = await tx
          .select({
            id: tags.id,
            version: tags.version,
            slug: tags.slug,
            state: tags.state,
          })
          .from(tags)
          .where(eq(tags.id, termId))
          .limit(1);
        if (!term || term.state !== "active") {
          throw new AuthHttpError(
            409,
            "TAXONOMY_TERM_UNKNOWN",
            "A tag reference is unknown or inactive.",
          );
        }
        await tx.insert(revisionTags).values({ revisionId, tagId: termId });
        taxonomy.push({
          kind: "tag",
          termId: term.id,
          version: term.version,
          slug: term.slug,
        });
      }
    }
    return { media, taxonomy };
  }

  /**
   * Seal a freshly created revision in the creation transaction. Must run after
   * attribution inserts and before moving `articles.working_revision_id`
   * (the DB trigger only accepts a sealed target for the working pointer).
   */
  async function sealRevisionInTx(
    tx: ArticleTx,
    input: {
      revisionId: string;
      contentHash: string;
      schemaVersion: string;
      authors: readonly string[];
      contributors: readonly string[];
      media?: readonly RevisionMediaSource[];
      taxonomy?: readonly RevisionTaxonomySource[];
      requireV3?: boolean;
    },
  ): Promise<RevisionAttributionManifest> {
    const manifest = buildRevisionAttributionManifest({
      authors: input.authors,
      contributors: input.contributors,
    });
    const media = input.media ?? [];
    const taxonomy = input.taxonomy ?? [];
    // Sticky v3 lineage: a revision whose base sealed as v3 can never
    // downgrade to v2 by saving without references. Fail closed instead of
    // sealing a reference-free v2 that would bypass the media/taxonomy
    // publication gates.
    if (
      input.requireV3 === true &&
      media.length === 0 &&
      taxonomy.length === 0
    ) {
      throw new AuthHttpError(
        503,
        "ARTICLE_CORRUPT",
        "v3 revision lineage cannot seal without references.",
      );
    }
    if (media.length > 0 || taxonomy.length > 0) {
      // Batch 2 — v3 seal binds content + attribution + media/taxonomy
      // manifests. Empty references keep the M04 v2 path unchanged.
      const sealed = buildSealV3({
        contentHash: input.contentHash,
        authors: manifest.authors,
        contributors: manifest.contributors,
        schemaVersion: input.schemaVersion,
        media,
        taxonomy,
      });
      const [sealedRow] = await tx
        .update(articleRevisions)
        .set({
          integrityVersion: "v3",
          // F4: use the database clock so sealed_at can never precede created_at
          // because of app-host clock skew.
          sealedAt: sql`now()`,
          sealedDigest: sealed.sealedDigest,
          attributionManifest: manifest,
          mediaManifest: sealed.mediaManifest,
          taxonomyManifest: sealed.taxonomyManifest,
        })
        .where(eq(articleRevisions.id, input.revisionId))
        .returning({ id: articleRevisions.id });
      if (!sealedRow) {
        throw new AuthHttpError(
          503,
          "ARTICLE_UNAVAILABLE",
          "Revision sealing failed.",
        );
      }
      return manifest;
    }
    const sealedDigest = revisionSealDigest({
      contentHash: input.contentHash,
      authors: manifest.authors,
      contributors: manifest.contributors,
      schemaVersion: input.schemaVersion,
    });
    const [sealed] = await tx
      .update(articleRevisions)
      .set({
        integrityVersion: SEALED_REVISION_INTEGRITY_VERSION,
        // F4: use the database clock so sealed_at can never precede created_at
        // because of app-host clock skew.
        sealedAt: sql`now()`,
        sealedDigest,
        attributionManifest: manifest,
      })
      .where(eq(articleRevisions.id, input.revisionId))
      .returning({ id: articleRevisions.id });
    if (!sealed) {
      throw new AuthHttpError(
        503,
        "ARTICLE_UNAVAILABLE",
        "Revision sealing failed.",
      );
    }
    return manifest;
  }

  /**
   * Staff access = own-or-assigned under the active grant. Desk membership
   * alone is never sufficient: the actor must be the article owner, the
   * working revision creator/contributor/author, or hold a live assignment.
   */
  async function staffCanReachArticle(
    ctx: AuthenticatedContext,
    row: {
      id: string;
      ownerUserId: string;
      workingRevisionId: string | null;
    },
  ): Promise<boolean> {
    const assignments = deps.listAssignmentsForArticle
      ? await deps.listAssignmentsForArticle(row.id)
      : [];
    if (assignments.includes(ctx.actor.id)) return true;
    if (row.ownerUserId === ctx.actor.id) return true;
    if (!row.workingRevisionId) return false;
    const [working] = await deps.db
      .select({ creatorUserId: articleRevisions.creatorUserId })
      .from(articleRevisions)
      .where(eq(articleRevisions.id, row.workingRevisionId))
      .limit(1);
    if (!working) return false;
    if (working.creatorUserId === ctx.actor.id) return true;
    const [contributor] = await deps.db
      .select({ userId: revisionContributors.userId })
      .from(revisionContributors)
      .where(
        and(
          eq(revisionContributors.revisionId, row.workingRevisionId),
          eq(revisionContributors.userId, ctx.actor.id),
        ),
      )
      .limit(1);
    if (contributor) return true;
    const [author] = await deps.db
      .select({ profileId: revisionAuthors.profileId })
      .from(revisionAuthors)
      .innerJoin(
        editorialProfiles,
        eq(revisionAuthors.profileId, editorialProfiles.id),
      )
      .where(
        and(
          eq(revisionAuthors.revisionId, row.workingRevisionId),
          eq(editorialProfiles.userId, ctx.actor.id),
        ),
      )
      .limit(1);
    return Boolean(author);
  }

  async function assertStaffArticleAccess(
    ctx: AuthenticatedContext,
    action: string,
    row: {
      id: string;
      ownerUserId: string;
      workingRevisionId: string | null;
    },
  ): Promise<void> {
    if (ctx.activeGrant.role !== "staff") return;
    const allowed = await staffCanReachArticle(ctx, row);
    if (!allowed) {
      await denyArticle(ctx, action, row.id, "SCOPE_DENIED");
    }
  }

  function slugifyPublicName(name: string): string {
    const base = name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    return base.length >= 3 ? base : "kontributor";
  }

  async function ensureEditorialProfile(
    tx: ArticleTx,
    userId: string,
    publicName: string,
  ): Promise<{ id: string }> {
    const [existing] = await tx
      .select({ id: editorialProfiles.id })
      .from(editorialProfiles)
      .where(eq(editorialProfiles.userId, userId))
      .limit(1);
    if (existing) return { id: existing.id };
    let candidate = slugifyPublicName(publicName);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const slug = attempt === 0 ? candidate : `${candidate}-${attempt + 1}`;
      try {
        const [created] = await tx
          .insert(editorialProfiles)
          .values({ userId, publicName, slug })
          .returning({ id: editorialProfiles.id });
        if (created) return { id: created.id };
      } catch {
        candidate = `${slugifyPublicName(publicName)}-${attempt + 2}`;
      }
    }
    throw new AuthHttpError(
      503,
      "PROFILE_UNAVAILABLE",
      "Author profile is unavailable.",
    );
  }

  function invalidInput(fieldErrors: Record<string, string[]>): AuthHttpError {
    const error = new AuthHttpError(
      422,
      "INVALID_INPUT",
      "Article input is invalid.",
    );
    (error as { fieldErrors?: Record<string, string[]> }).fieldErrors =
      fieldErrors;
    return error;
  }

  function zodFieldErrors(error: ZodError): Record<string, string[]> {
    return boundedZodFieldErrors(error);
  }

  async function denyArticle(
    ctx: AuthenticatedContext,
    action: string,
    targetId: string,
    code: string,
    status: 401 | 403 | 404 | 409 = 403,
  ): Promise<never> {
    await recordAuditFailClosed(deps.db, {
      actorUserId: ctx.actor.id,
      actorActiveGrantId: ctx.activeGrant.id,
      actorActiveRole: ctx.activeGrant.role,
      action,
      targetType: "article",
      targetId,
      outcome: "denied",
      traceId: ctx.requestId,
      redactedDiff: { code },
    });
    throw new AuthHttpError(status, code, "Article access is not available.");
  }

  async function createArticle(
    ctx: AuthenticatedContext,
    input: {
      slug: string;
      deskScopeKey: string;
      title: string;
      summary?: string;
      articleType?: "news" | "feature" | "opinion" | "interview" | "analysis";
      authorProfileIds?: string[];
      content?: unknown;
    },
  ) {
    const parsed = createArticleSchema.safeParse({
      slug: input.slug,
      deskScopeKey: input.deskScopeKey,
      title: input.title,
      summary: input.summary ?? "",
      articleType: input.articleType ?? "news",
      authorProfileIds: input.authorProfileIds ?? [],
      requestId: ctx.requestId,
    });
    if (!parsed.success) throw invalidInput(zodFieldErrors(parsed.error));

    const outcome = await deps.db.transaction(async (tx) => {
      const authz = await lockAndAuthorizeInTx(tx, ctx, "article.create", {
        targetUserId: ctx.actor.id,
        target: { ownerId: ctx.actor.id, deskKey: parsed.data.deskScopeKey },
        auditAction: "article.create",
        auditTargetType: "article",
        auditTargetId: parsed.data.slug,
      });
      if (!authz.allowed)
        return { ok: false as const, error: authz.error, audit: authz.audit };

      const [slugTaken] = await tx
        .select({ id: articles.id })
        .from(articles)
        .where(eq(articles.slug, parsed.data.slug))
        .limit(1);
      if (slugTaken) {
        return {
          ok: false as const,
          error: (() => {
            const error = new AuthHttpError(
              409,
              "SLUG_TAKEN",
              "Article slug is already used.",
            );
            (error as { fieldErrors?: Record<string, string[]> }).fieldErrors =
              { slug: ["Slug is already used."] };
            return error;
          })(),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "article.create",
            targetType: "article",
            targetId: parsed.data.slug,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "SLUG_TAKEN" },
          },
        };
      }

      const creatorProfile = await ensureEditorialProfile(
        tx,
        ctx.actor.id,
        authz.actor.name,
      );
      const requestedAuthors = Array.from(
        new Set(
          parsed.data.authorProfileIds.length > 0
            ? parsed.data.authorProfileIds
            : [creatorProfile.id],
        ),
      );
      if (requestedAuthors.length > 8) {
        return {
          ok: false as const,
          error: invalidInput({ authorProfileIds: ["Too many authors."] }),
          audit: null,
        };
      }
      const profileRows =
        requestedAuthors.length > 0
          ? await tx
              .select({
                id: editorialProfiles.id,
                userId: editorialProfiles.userId,
              })
              .from(editorialProfiles)
              .where(inArray(editorialProfiles.id, requestedAuthors))
          : [];
      const foundIds = new Set(profileRows.map((row) => row.id));
      const missing = requestedAuthors.filter((id) => !foundIds.has(id));
      if (missing.length > 0) {
        return {
          ok: false as const,
          error: invalidInput({
            authorProfileIds: ["Unknown author profile."],
          }),
          audit: null,
        };
      }
      const foreign = profileRows.filter(
        (row) => row.userId === null || row.userId !== ctx.actor.id,
      );
      if (foreign.length > 0) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "ATTRIBUTION_DENIED",
            "Author attribution is not permitted.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "article.create",
            targetType: "article",
            targetId: parsed.data.slug,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "ATTRIBUTION_DENIED" },
          },
        };
      }

      let articleRow:
        | {
            id: string;
            slug: string;
            ownerUserId: string;
            deskScopeKey: string;
            workingRevisionId: string | null;
            version: number;
          }
        | undefined;
      try {
        [articleRow] = await tx
          .insert(articles)
          .values({
            slug: parsed.data.slug,
            ownerUserId: ctx.actor.id,
            deskScopeKey: parsed.data.deskScopeKey,
          })
          .returning({
            id: articles.id,
            slug: articles.slug,
            ownerUserId: articles.ownerUserId,
            deskScopeKey: articles.deskScopeKey,
            workingRevisionId: articles.workingRevisionId,
            version: articles.version,
          });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return {
            ok: false as const,
            error: (() => {
              const taken = new AuthHttpError(
                409,
                "SLUG_TAKEN",
                "Article slug is already used.",
              );
              (
                taken as { fieldErrors?: Record<string, string[]> }
              ).fieldErrors = { slug: ["Slug is already used."] };
              return taken;
            })(),
            audit: {
              actorUserId: authz.actor.id,
              actorActiveGrantId: authz.activeGrant.id,
              actorActiveRole: authz.activeGrant.role,
              action: "article.create",
              targetType: "article",
              targetId: parsed.data.slug,
              outcome: "denied" as const,
              traceId: ctx.requestId,
              redactedDiff: { code: "SLUG_TAKEN" },
            },
          };
        }
        throw error;
      }
      if (!articleRow) {
        throw new AuthHttpError(
          503,
          "ARTICLE_UNAVAILABLE",
          "Article creation failed.",
        );
      }

      const initialContent: CanonicalDoc = {
        version: 1,
        blocks: [{ type: "paragraph", text: [] }],
      };
      const snapshot = {
        title: parsed.data.title,
        summary: parsed.data.summary,
        seoTitle: "",
        seoDescription: "",
        articleType: parsed.data.articleType,
        riskFlags: [] as string[],
        embargoAt: null as string | null,
        content: initialContent,
      };
      const schemaVersion = "cms-blocks/1";
      const initialHash = articleHash(snapshot);
      const [revisionRow] = await tx
        .insert(articleRevisions)
        .values({
          articleId: articleRow.id,
          revisionNo: 1,
          schemaVersion,
          content: snapshot.content,
          title: snapshot.title,
          summary: snapshot.summary,
          seoTitle: snapshot.seoTitle,
          seoDescription: snapshot.seoDescription,
          articleType: snapshot.articleType,
          riskFlags: snapshot.riskFlags,
          embargoAt: null,
          contentHash: initialHash,
          creatorUserId: ctx.actor.id,
        })
        .returning({
          id: articleRevisions.id,
          revisionNo: articleRevisions.revisionNo,
        });
      if (!revisionRow) {
        throw new AuthHttpError(
          503,
          "ARTICLE_UNAVAILABLE",
          "Initial revision failed.",
        );
      }

      await tx.insert(revisionWorkflow).values({ revisionId: revisionRow.id });
      await tx
        .insert(revisionContributors)
        .values({ revisionId: revisionRow.id, userId: ctx.actor.id });
      for (let order = 0; order < requestedAuthors.length; order += 1) {
        await tx.insert(revisionAuthors).values({
          revisionId: revisionRow.id,
          profileId: requestedAuthors[order]!,
          authorOrder: order,
        });
      }
      const authorUserIds = mapAuthorUserIds(requestedAuthors, profileRows);
      if (!authorUserIds) {
        throw new AuthHttpError(
          403,
          "ATTRIBUTION_DENIED",
          "Author attribution is not permitted.",
        );
      }
      // Seal last: attribution is frozen, then the working pointer may move.
      await sealRevisionInTx(tx, {
        revisionId: revisionRow.id,
        contentHash: initialHash,
        schemaVersion,
        authors: authorUserIds,
        contributors: [ctx.actor.id],
      });
      await tx
        .update(articles)
        .set({ workingRevisionId: revisionRow.id, updatedAt: authz.now })
        .where(eq(articles.id, articleRow.id));

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "article.create",
        targetType: "article",
        targetId: articleRow.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: { slug: parsed.data.slug, revisionNo: 1 },
      });

      return {
        ok: true as const,
        value: {
          id: articleRow.id,
          slug: articleRow.slug,
          deskScopeKey: articleRow.deskScopeKey,
          workingRevisionId: revisionRow.id,
          workingRevisionNo: 1,
          version: 1,
        },
      };
    });

    if (!outcome.ok) {
      if (outcome.audit) await recordAuditFailClosed(deps.db, outcome.audit);
      throw outcome.error;
    }
    return outcome.value;
  }

  async function saveRevision(
    ctx: AuthenticatedContext,
    articleId: string,
    input: {
      expectedVersion: number;
      baseRevisionId: string;
      content: unknown;
      metadata: {
        title: string;
        summary?: string;
        seoTitle?: string;
        seoDescription?: string;
        articleType?: "news" | "feature" | "opinion" | "interview" | "analysis";
        riskFlags?: string[];
        embargoAt?: string | null;
      };
      authorProfileIds?: string[];
      references?: RevisionReferencesInput | undefined;
    },
  ) {
    const boundsIssue = inspectArticlePayloadBounds({
      content: input.content,
      metadata: input.metadata,
      authorProfileIds: input.authorProfileIds ?? [],
    });
    if (boundsIssue) {
      if (boundsIssue.code === "PAYLOAD_TOO_LARGE") {
        throw new AuthHttpError(
          413,
          "PAYLOAD_TOO_LARGE",
          "Article payload is too large.",
        );
      }
      throw new AuthHttpError(
        422,
        "PAYLOAD_TOO_COMPLEX",
        "Article payload exceeds structural limits.",
      );
    }
    const parsed = saveRevisionSchema.safeParse({
      expectedVersion: input.expectedVersion,
      baseRevisionId: input.baseRevisionId,
      content: input.content,
      metadata: {
        title: input.metadata.title,
        summary: input.metadata.summary ?? "",
        seoTitle: input.metadata.seoTitle ?? "",
        seoDescription: input.metadata.seoDescription ?? "",
        articleType: input.metadata.articleType ?? "news",
        riskFlags: input.metadata.riskFlags ?? [],
        embargoAt: input.metadata.embargoAt ?? null,
      },
      authorProfileIds: input.authorProfileIds ?? [],
      references: input.references,
      requestId: ctx.requestId,
    });
    if (!parsed.success) throw invalidInput(zodFieldErrors(parsed.error));

    const outcome = await deps.db.transaction(async (tx) => {
      const [lockedArticle] = await tx
        .select()
        .from(articles)
        .where(eq(articles.id, articleId))
        .for("update")
        .limit(1);
      if (!lockedArticle) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            404,
            "NOT_FOUND",
            "Article is not available.",
          ),
          audit: null,
        };
      }

      const authz = await lockAndAuthorizeInTx(tx, ctx, "article.edit", {
        targetUserId: lockedArticle.ownerUserId,
        target: toArticleScopeTarget(lockedArticle),
        auditAction: "article.revision.create",
        auditTargetType: "article",
        auditTargetId: lockedArticle.id,
      });
      if (!authz.allowed)
        return { ok: false as const, error: authz.error, audit: authz.audit };

      // M04-00: Staff access is own-or-assigned; the desk grant alone is not
      // enough. Admins keep org/desk scope; Owner never holds article.edit.
      if (
        authz.activeGrant.role === "staff" &&
        !(await staffCanReachArticle(ctx, lockedArticle))
      ) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "SCOPE_DENIED",
            "Article access is not available.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "article.revision.create",
            targetType: "article",
            targetId: lockedArticle.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "SCOPE_DENIED" },
          },
        };
      }

      if (lockedArticle.version !== parsed.data.expectedVersion) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "VERSION_CONFLICT",
            "Article version mismatch.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "article.revision.create",
            targetType: "article",
            targetId: lockedArticle.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "VERSION_CONFLICT" },
          },
        };
      }
      if (lockedArticle.workingRevisionId !== parsed.data.baseRevisionId) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            409,
            "STALE_REVISION",
            "Base revision is no longer current.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "article.revision.create",
            targetType: "article",
            targetId: lockedArticle.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "STALE_REVISION" },
          },
        };
      }

      const [working] = await tx
        .select()
        .from(articleRevisions)
        .where(eq(articleRevisions.id, lockedArticle.workingRevisionId!))
        .limit(1);
      if (!working) {
        throw new AuthHttpError(
          503,
          "ARTICLE_UNAVAILABLE",
          "Working revision is missing.",
        );
      }
      // Save-base read: a corrupt base must never seed a new revision.
      await assertRevisionIntegrity(ctx, lockedArticle.id, working);

      const embargoAt = parsed.data.metadata.embargoAt
        ? new Date(parsed.data.metadata.embargoAt).toISOString()
        : null;
      const snapshot = {
        title: parsed.data.metadata.title,
        summary: parsed.data.metadata.summary,
        seoTitle: parsed.data.metadata.seoTitle,
        seoDescription: parsed.data.metadata.seoDescription,
        articleType: parsed.data.metadata.articleType,
        riskFlags: [...parsed.data.metadata.riskFlags].sort(),
        embargoAt,
        content: parsed.data.content as CanonicalSnapshotInput["content"],
      };
      const nextHash = articleHash(snapshot);
      const sameContent =
        working.contentHash === nextHash &&
        working.title === snapshot.title &&
        working.summary === snapshot.summary &&
        working.seoTitle === snapshot.seoTitle &&
        working.seoDescription === snapshot.seoDescription &&
        working.articleType === snapshot.articleType &&
        JSON.stringify([...(working.riskFlags as string[])].sort()) ===
          JSON.stringify(snapshot.riskFlags) &&
        (working.embargoAt?.toISOString() ?? null) === snapshot.embargoAt;

      const baseContributorRows = await tx
        .select({ userId: revisionContributors.userId })
        .from(revisionContributors)
        .where(eq(revisionContributors.revisionId, working.id));
      const contributorIds = Array.from(
        new Set([
          ...baseContributorRows.map((row) => row.userId),
          ctx.actor.id,
        ]),
      ).sort();

      const baseAuthorRows = await tx
        .select({ profileId: revisionAuthors.profileId })
        .from(revisionAuthors)
        .where(eq(revisionAuthors.revisionId, working.id))
        .orderBy(asc(revisionAuthors.authorOrder));
      const baseAuthorIds = baseAuthorRows.map((row) => row.profileId);
      const requestedAuthors = Array.from(
        new Set(parsed.data.authorProfileIds),
      );
      // Attribution is stored per revision, so an explicit author list that
      // differs from the base revision is a real edit even when content is
      // unchanged; otherwise the request would be silently discarded. Order is
      // part of attribution, so a pure reorder also creates a new revision.
      const authorsUnchanged =
        requestedAuthors.length === 0 ||
        (requestedAuthors.length === baseAuthorIds.length &&
          requestedAuthors.every(
            (profileId, index) => profileId === baseAuthorIds[index],
          ));

      // Reference-only changes must also create a new revision: media and
      // taxonomy bindings are part of the v3 seal, so a changed reference set
      // (or a changed snapshot, e.g. edited asset metadata) is a real edit
      // even when content and attribution are unchanged. Binding keys are
      // compared; snapshot drift is caught again at seal time.
      // Sticky v3 lineage (v3-to-v2 downgrade guard). The `references` field
      // is optional for M04 back-compat, so a content-only save on a v3
      // article would previously seal a reference-free v2 that defers past
      // both publication gates. A v3 base now carries its bindings forward
      // when the field is absent; an explicitly emptied set on a v3 base is
      // rejected fail-closed.
      const baseIsV3Lineage =
        (working as { integrityVersion?: unknown }).integrityVersion === "v3";
      let requestedRefs = parsed.data.references;
      if (baseIsV3Lineage) {
        const explicitlyEmptied =
          !!requestedRefs &&
          requestedRefs.media.length === 0 &&
          requestedRefs.taxonomy.categories.length === 0 &&
          requestedRefs.taxonomy.regions.length === 0 &&
          requestedRefs.taxonomy.tags.length === 0;
        if (explicitlyEmptied) {
          return {
            ok: false as const,
            error: new AuthHttpError(
              409,
              "REFERENCE_REMOVAL_DENIED",
              "References cannot be removed from a sealed revision lineage.",
            ),
            audit: {
              actorUserId: authz.actor.id,
              actorActiveGrantId: authz.activeGrant.id,
              actorActiveRole: authz.activeGrant.role,
              action: "article.revision.create",
              targetType: "article",
              targetId: lockedArticle.id,
              outcome: "denied" as const,
              traceId: ctx.requestId,
              redactedDiff: { code: "REFERENCE_REMOVAL_DENIED" },
            },
          };
        }
        if (!requestedRefs) {
          const [baseMediaRows, baseCats, baseRegs, baseTagRows] =
            await Promise.all([
              tx
                .select({
                  assetId: revisionMedia.assetId,
                  variantId: revisionMedia.variantId,
                })
                .from(revisionMedia)
                .where(eq(revisionMedia.revisionId, working.id)),
              tx
                .select({
                  termId: revisionCategories.categoryId,
                  isPrimary: revisionCategories.isPrimary,
                })
                .from(revisionCategories)
                .where(eq(revisionCategories.revisionId, working.id)),
              tx
                .select({
                  termId: revisionRegions.regionId,
                  isPrimary: revisionRegions.isPrimary,
                })
                .from(revisionRegions)
                .where(eq(revisionRegions.revisionId, working.id)),
              tx
                .select({ termId: revisionTags.tagId })
                .from(revisionTags)
                .where(eq(revisionTags.revisionId, working.id)),
            ]);
          const carriedMedia: Array<{
            asset: string;
            variant: string;
            version: number;
            checksum: string;
            license: string;
            credit: string;
            alt: string;
            caption: string;
            sourceNote: string;
          }> = [];
          for (const row of baseMediaRows) {
            const [liveAsset] = await tx
              .select({
                version: mediaAssets.version,
                license: mediaAssets.license,
                credit: mediaAssets.credit,
                altText: mediaAssets.altText,
              })
              .from(mediaAssets)
              .where(eq(mediaAssets.id, row.assetId))
              .limit(1);
            const [liveVariant] = await tx
              .select({ checksum: mediaVariants.checksum })
              .from(mediaVariants)
              .where(
                and(
                  eq(mediaVariants.id, row.variantId),
                  eq(mediaVariants.assetId, row.assetId),
                ),
              )
              .limit(1);
            if (!liveAsset || !liveVariant || !liveVariant.checksum) {
              throw new AuthHttpError(
                409,
                "MEDIA_ASSET_MISSING",
                "Carried media reference is no longer eligible.",
              );
            }
            carriedMedia.push({
              asset: row.assetId,
              variant: row.variantId,
              version: liveAsset.version,
              checksum: liveVariant.checksum,
              license: liveAsset.license,
              credit: liveAsset.credit,
              alt: liveAsset.altText,
              caption: "",
              sourceNote: "",
            });
          }
          requestedRefs = {
            media: carriedMedia,
            taxonomy: {
              categories: baseCats.map((entry) => ({
                termId: entry.termId,
                isPrimary: entry.isPrimary,
              })),
              regions: baseRegs.map((entry) => ({
                termId: entry.termId,
                isPrimary: entry.isPrimary,
              })),
              tags: baseTagRows.map((entry) => entry.termId),
            },
          };
        }
      }
      let referencesUnchanged = true;
      if (
        requestedRefs &&
        (requestedRefs.media.length > 0 ||
          requestedRefs.taxonomy.categories.length > 0 ||
          requestedRefs.taxonomy.regions.length > 0 ||
          requestedRefs.taxonomy.tags.length > 0)
      ) {
        const requestedMediaKeys = requestedRefs.media.map(
          (entry) => `${entry.asset}\\u0000${entry.variant}`,
        );
        const liveMediaRows = await tx
          .select({
            assetId: revisionMedia.assetId,
            variantId: revisionMedia.variantId,
          })
          .from(revisionMedia)
          .where(eq(revisionMedia.revisionId, working.id));
        const liveMediaKeys = liveMediaRows.map(
          (row) => `${row.assetId}\\u0000${row.variantId}`,
        );
        const requestedTaxonomyKeys = [
          ...requestedRefs.taxonomy.categories.map(
            (entry) =>
              `category\\u0000${entry.termId}\\u0000${entry.isPrimary ? "1" : "0"}`,
          ),
          ...requestedRefs.taxonomy.regions.map(
            (entry) =>
              `region\\u0000${entry.termId}\\u0000${entry.isPrimary ? "1" : "0"}`,
          ),
          ...requestedRefs.taxonomy.tags.map((termId) => `tag\\u0000${termId}`),
        ];
        const [liveCats, liveRegs, liveTags] = await Promise.all([
          tx
            .select({
              termId: revisionCategories.categoryId,
              isPrimary: revisionCategories.isPrimary,
            })
            .from(revisionCategories)
            .where(eq(revisionCategories.revisionId, working.id)),
          tx
            .select({
              termId: revisionRegions.regionId,
              isPrimary: revisionRegions.isPrimary,
            })
            .from(revisionRegions)
            .where(eq(revisionRegions.revisionId, working.id)),
          tx
            .select({ termId: revisionTags.tagId })
            .from(revisionTags)
            .where(eq(revisionTags.revisionId, working.id)),
        ]);
        const liveTaxonomyKeys = [
          ...liveCats.map(
            (entry) =>
              `category\\u0000${entry.termId}\\u0000${entry.isPrimary ? "1" : "0"}`,
          ),
          ...liveRegs.map(
            (entry) =>
              `region\\u0000${entry.termId}\\u0000${entry.isPrimary ? "1" : "0"}`,
          ),
          ...liveTags.map((entry) => `tag\\u0000${entry.termId}`),
        ];
        const sameKeys = (left: string[], right: string[]): boolean => {
          if (left.length !== right.length) return false;
          const missing = new Set(right);
          return left.every((key) => missing.has(key));
        };
        referencesUnchanged =
          sameKeys(requestedMediaKeys, liveMediaKeys) &&
          sameKeys(requestedTaxonomyKeys, liveTaxonomyKeys);
      }

      if (sameContent && authorsUnchanged && referencesUnchanged) {
        const [workflowRow] = await tx
          .select()
          .from(revisionWorkflow)
          .where(eq(revisionWorkflow.revisionId, working.id))
          .limit(1);
        return {
          ok: true as const,
          value: {
            id: working.id,
            articleId: lockedArticle.id,
            revisionNo: working.revisionNo,
            version: lockedArticle.version,
            noop: true,
            reviewState: workflowRow?.reviewState ?? "draft",
          },
        };
      }

      const creatorProfile = await ensureEditorialProfile(
        tx,
        ctx.actor.id,
        authz.actor.name,
      );
      const nextAuthors =
        requestedAuthors.length > 0
          ? requestedAuthors
          : baseAuthorIds.length > 0
            ? baseAuthorIds
            : [creatorProfile.id];
      if (nextAuthors.length > 8) {
        return {
          ok: false as const,
          error: invalidInput({ authorProfileIds: ["Too many authors."] }),
          audit: null,
        };
      }
      const profileRows = await tx
        .select({ id: editorialProfiles.id, userId: editorialProfiles.userId })
        .from(editorialProfiles)
        .where(inArray(editorialProfiles.id, nextAuthors));
      if (profileRows.length !== nextAuthors.length) {
        return {
          ok: false as const,
          error: invalidInput({
            authorProfileIds: ["Unknown author profile."],
          }),
          audit: null,
        };
      }
      const contributorSet = new Set(contributorIds);
      const foreignAuthor = profileRows.find(
        (row) => row.userId === null || !contributorSet.has(row.userId),
      );
      if (foreignAuthor) {
        return {
          ok: false as const,
          error: new AuthHttpError(
            403,
            "ATTRIBUTION_DENIED",
            "Author attribution is not permitted.",
          ),
          audit: {
            actorUserId: authz.actor.id,
            actorActiveGrantId: authz.activeGrant.id,
            actorActiveRole: authz.activeGrant.role,
            action: "article.revision.create",
            targetType: "article",
            targetId: lockedArticle.id,
            outcome: "denied" as const,
            traceId: ctx.requestId,
            redactedDiff: { code: "ATTRIBUTION_DENIED" },
          },
        };
      }

      const nextRevisionNo = working.revisionNo + 1;
      const [revisionRow] = await tx
        .insert(articleRevisions)
        .values({
          articleId: lockedArticle.id,
          revisionNo: nextRevisionNo,
          baseRevisionId: working.id,
          schemaVersion: "cms-blocks/1",
          content: snapshot.content,
          title: snapshot.title,
          summary: snapshot.summary,
          seoTitle: snapshot.seoTitle,
          seoDescription: snapshot.seoDescription,
          articleType: snapshot.articleType,
          riskFlags: snapshot.riskFlags,
          embargoAt: snapshot.embargoAt ? new Date(snapshot.embargoAt) : null,
          contentHash: nextHash,
          creatorUserId: ctx.actor.id,
        })
        .returning({ id: articleRevisions.id });
      if (!revisionRow) {
        throw new AuthHttpError(
          503,
          "ARTICLE_UNAVAILABLE",
          "Revision creation failed.",
        );
      }

      await tx.insert(revisionWorkflow).values({ revisionId: revisionRow.id });
      for (const userId of contributorIds) {
        await tx
          .insert(revisionContributors)
          .values({ revisionId: revisionRow.id, userId });
      }
      for (let order = 0; order < nextAuthors.length; order += 1) {
        await tx.insert(revisionAuthors).values({
          revisionId: revisionRow.id,
          profileId: nextAuthors[order]!,
          authorOrder: order,
        });
      }
      const authorUserIds = mapAuthorUserIds(nextAuthors, profileRows);
      if (!authorUserIds) {
        throw new AuthHttpError(
          403,
          "ATTRIBUTION_DENIED",
          "Author attribution is not permitted.",
        );
      }
      // Memberships are inserted before the one-way seal: media and
      // taxonomy references are frozen with the revision. Empty references
      // keep the M04 v2 path for pre-Batch-2 lineages; v3 lineages carry
      // forward (or supply) references and can never downgrade.
      const { media: mediaSources, taxonomy: taxonomySources } =
        await insertRevisionReferences(
          tx,
          ctx,
          lockedArticle,
          revisionRow.id,
          requestedRefs,
        );
      // Seal last: freeze attribution and content, then move the working
      // pointer (the DB only accepts a sealed working revision).
      await sealRevisionInTx(tx, {
        revisionId: revisionRow.id,
        contentHash: nextHash,
        schemaVersion: "cms-blocks/1",
        authors: authorUserIds,
        contributors: contributorIds,
        media: mediaSources,
        taxonomy: taxonomySources,
        requireV3: baseIsV3Lineage,
      });
      const nextVersion = lockedArticle.version + 1;
      await tx
        .update(articles)
        .set({
          workingRevisionId: revisionRow.id,
          version: nextVersion,
          updatedAt: authz.now,
        })
        .where(eq(articles.id, lockedArticle.id));

      await recordAuditFailClosed(tx, {
        actorUserId: authz.actor.id,
        actorActiveGrantId: authz.activeGrant.id,
        actorActiveRole: authz.activeGrant.role,
        action: "article.revision.create",
        targetType: "article",
        targetId: lockedArticle.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: { revisionNo: nextRevisionNo },
      });

      return {
        ok: true as const,
        value: {
          id: revisionRow.id,
          articleId: lockedArticle.id,
          revisionNo: nextRevisionNo,
          version: nextVersion,
          noop: false,
          reviewState: "draft",
        },
      };
    });

    if (!outcome.ok) {
      if (outcome.audit) await recordAuditFailClosed(deps.db, outcome.audit);
      throw outcome.error;
    }
    return outcome.value;
  }

  function encodeCursor(value: { createdAt: string; id: string }): string {
    return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  }

  function decodeCursor(
    raw: string | undefined,
  ): { createdAt: string; id: string } | null {
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        Buffer.from(raw, "base64url").toString("utf8"),
      ) as unknown;
    } catch {
      return null;
    }
    if (parsed === null || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const { createdAt, id } = record;
    if (typeof createdAt !== "string" || typeof id !== "string") return null;
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        id,
      )
    ) {
      return null;
    }
    if (Number.isNaN(Date.parse(createdAt))) return null;
    return { createdAt, id };
  }

  async function loadArticleMeta(
    articleId: string,
  ): Promise<(ArticleRow & { updatedAt: Date }) | null> {
    const [row] = await deps.db
      .select()
      .from(articles)
      .where(eq(articles.id, articleId))
      .limit(1);
    return row ?? null;
  }

  async function describeArticle(
    row: ArticleRow & { updatedAt: Date },
  ): Promise<ArticleMetaDto> {
    let workingRevisionNo: number | null = null;
    if (row.workingRevisionId) {
      const [working] = await deps.db
        .select({ revisionNo: articleRevisions.revisionNo })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, row.workingRevisionId))
        .limit(1);
      workingRevisionNo = working?.revisionNo ?? null;
    }
    return {
      id: row.id,
      slug: row.slug,
      deskScopeKey: row.deskScopeKey,
      ownerUserId: row.ownerUserId,
      workingRevisionId: row.workingRevisionId,
      workingRevisionNo,
      version: row.version,
      publicationState: "draft",
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async function listArticles(
    ctx: AuthenticatedContext,
    input: { limit: number; cursor?: string; scope: "own" | "desk" | "all" },
  ): Promise<{ items: ArticleMetaDto[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(input.limit, 1), 50);
    const cursor = decodeCursor(input.cursor);
    if (input.cursor && !cursor) {
      throw new AuthHttpError(
        422,
        "INVALID_CURSOR",
        "Pagination cursor is invalid.",
      );
    }
    const grant = ctx.activeGrant;
    const conditions = [];
    if (grant.role === "owner") {
      // Owner oversight: metadata-only listing over every article.
    } else if (grant.role === "staff") {
      // M04-00 R0-4: Staff listing is own-or-assigned. Desk membership alone
      // never widens the set; relations are bound to the working revision.
      conditions.push(sql`(
        ${articles.ownerUserId} = ${ctx.actor.id}
        OR EXISTS (
          SELECT 1 FROM private_core.revision_contributors rc
          WHERE rc.revision_id = ${articles.workingRevisionId}
            AND rc.user_id = ${ctx.actor.id}
        )
        OR EXISTS (
          SELECT 1 FROM private_core.article_revisions r
          WHERE r.id = ${articles.workingRevisionId}
            AND r.creator_user_id = ${ctx.actor.id}
        )
        OR EXISTS (
          SELECT 1
          FROM private_core.revision_authors ra
          JOIN private_core.editorial_profiles ep ON ep.id = ra.profile_id
          WHERE ra.revision_id = ${articles.workingRevisionId}
            AND ep.user_id = ${ctx.actor.id}
        )
      )`);
    } else if (grant.scopeType === "org" && input.scope === "all") {
      // Org-wide admin listing: no row filter.
    } else if (grant.scopeType === "desk") {
      if (input.scope === "own") {
        conditions.push(eq(articles.ownerUserId, ctx.actor.id));
      } else {
        conditions.push(eq(articles.deskScopeKey, grant.scopeKey));
      }
    } else if (grant.scopeType === "own") {
      conditions.push(eq(articles.ownerUserId, ctx.actor.id));
    } else {
      return { items: [], nextCursor: null };
    }
    if (cursor) {
      conditions.push(
        or(
          lt(articles.updatedAt, new Date(cursor.createdAt)),
          and(
            eq(articles.updatedAt, new Date(cursor.createdAt)),
            lt(articles.id, cursor.id),
          ),
        )!,
      );
    }
    const rows = await deps.db
      .select()
      .from(articles)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(articles.updatedAt), desc(articles.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const items: ArticleMetaDto[] = [];
    for (const row of page) {
      const decision = await (async () => {
        const d = authorizeAction({
          actor: ctx.actor,
          session: ctx.session,
          activeGrant: ctx.activeGrant,
          permission: "article.read",
          // Staff scope is resolved by the own-or-assigned SQL filter above;
          // applying grant scope again would deny legitimate own/contributor
          // rows for `assigned`/`commercial` grants.
          ...(grant.role === "staff"
            ? {}
            : { target: toArticleScopeTarget(row) }),
          now: ctx.now,
        });
        return d;
      })();
      if (!decision.allowed) {
        await denyArticle(ctx, "article.list", row.id, decision.code);
      }
      if (grant.role === "staff" && !(await staffCanReachArticle(ctx, row))) {
        await denyArticle(ctx, "article.list", row.id, "SCOPE_DENIED");
      }
      items.push(await describeArticle(row));
    }
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? encodeCursor({ createdAt: last.updatedAt.toISOString(), id: last.id })
        : null;
    return { items, nextCursor };
  }

  async function getArticle(
    ctx: AuthenticatedContext,
    articleId: string,
  ): Promise<ArticleMetaDto> {
    const row = await loadArticleMeta(articleId);
    if (!row) {
      throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
    }
    const decision = authorizeAction({
      actor: ctx.actor,
      session: ctx.session,
      activeGrant: ctx.activeGrant,
      permission: "article.read",
      ...(ctx.activeGrant.role === "staff"
        ? {}
        : { target: toArticleScopeTarget(row) }),
      now: ctx.now,
    });
    if (!decision.allowed) {
      await denyArticle(ctx, "article.read", row.id, decision.code);
    }
    await assertStaffArticleAccess(ctx, "article.read", row);
    return describeArticle(row);
  }

  async function loadRevisionDto(
    revisionRow: typeof articleRevisions.$inferSelect,
    includeContent: boolean,
  ): Promise<RevisionDto> {
    const authorRows = await deps.db
      .select({
        profileId: revisionAuthors.profileId,
        publicName: editorialProfiles.publicName,
        slug: editorialProfiles.slug,
        order: revisionAuthors.authorOrder,
      })
      .from(revisionAuthors)
      .innerJoin(
        editorialProfiles,
        eq(revisionAuthors.profileId, editorialProfiles.id),
      )
      .where(eq(revisionAuthors.revisionId, revisionRow.id))
      .orderBy(asc(revisionAuthors.authorOrder));
    const contributorRows = await deps.db
      .select({ userId: revisionContributors.userId })
      .from(revisionContributors)
      .where(eq(revisionContributors.revisionId, revisionRow.id));
    return {
      id: revisionRow.id,
      articleId: revisionRow.articleId,
      revisionNo: revisionRow.revisionNo,
      baseRevisionId: revisionRow.baseRevisionId,
      schemaVersion: revisionRow.schemaVersion,
      title: revisionRow.title,
      summary: revisionRow.summary,
      seoTitle: revisionRow.seoTitle,
      seoDescription: revisionRow.seoDescription,
      articleType: revisionRow.articleType,
      riskFlags: (revisionRow.riskFlags as string[]) ?? [],
      embargoAt: revisionRow.embargoAt
        ? revisionRow.embargoAt.toISOString()
        : null,
      contentHash: revisionRow.contentHash,
      creatorUserId: revisionRow.creatorUserId,
      createdAt: revisionRow.createdAt.toISOString(),
      authors: authorRows.map((row) => ({
        profileId: row.profileId,
        publicName: row.publicName,
        slug: row.slug,
        order: row.order,
      })),
      contributorUserIds: contributorRows.map((row) => row.userId),
      ...(includeContent ? { content: revisionRow.content } : {}),
    };
  }

  async function requireReadableArticle(
    ctx: AuthenticatedContext,
    articleId: string,
    action: string,
  ): Promise<ArticleRow & { updatedAt: Date }> {
    const row = await loadArticleMeta(articleId);
    if (!row) {
      throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
    }
    const decision = authorizeAction({
      actor: ctx.actor,
      session: ctx.session,
      activeGrant: ctx.activeGrant,
      permission: "article.read",
      ...(ctx.activeGrant.role === "staff"
        ? {}
        : { target: toArticleScopeTarget(row) }),
      now: ctx.now,
    });
    if (!decision.allowed) {
      await denyArticle(ctx, action, row.id, decision.code);
    }
    if (ctx.activeGrant.role === "owner") {
      await denyArticle(ctx, action, row.id, "SCOPE_DENIED");
    }
    await assertStaffArticleAccess(ctx, action, row);
    return row;
  }

  async function getRevision(
    ctx: AuthenticatedContext,
    articleId: string,
    revisionNo: number,
  ): Promise<RevisionDto> {
    await requireReadableArticle(ctx, articleId, "article.revision.read");
    const [revisionRow] = await deps.db
      .select()
      .from(articleRevisions)
      .where(
        and(
          eq(articleRevisions.articleId, articleId),
          eq(articleRevisions.revisionNo, revisionNo),
        ),
      )
      .limit(1);
    if (!revisionRow) {
      throw new AuthHttpError(404, "NOT_FOUND", "Revision is not available.");
    }
    await assertRevisionIntegrity(ctx, articleId, revisionRow);
    return loadRevisionDto(revisionRow, true);
  }

  async function listRevisions(
    ctx: AuthenticatedContext,
    articleId: string,
    input: { limit: number; cursor?: string },
  ): Promise<{ items: RevisionDto[]; nextCursor: string | null }> {
    await requireReadableArticle(ctx, articleId, "article.revision.list");
    const limit = Math.min(Math.max(input.limit, 1), 50);
    const rawCursor = input.cursor;
    const after =
      rawCursor !== undefined && /^[1-9][0-9]{0,9}$/.test(rawCursor)
        ? Number.parseInt(rawCursor, 10)
        : Number.NaN;
    if (input.cursor && (!Number.isInteger(after) || after < 1)) {
      throw new AuthHttpError(
        422,
        "INVALID_CURSOR",
        "Pagination cursor is invalid.",
      );
    }
    const rows = await deps.db
      .select()
      .from(articleRevisions)
      .where(
        and(
          eq(articleRevisions.articleId, articleId),
          Number.isInteger(after)
            ? lt(articleRevisions.revisionNo, after)
            : undefined,
        ),
      )
      .orderBy(desc(articleRevisions.revisionNo))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const items: RevisionDto[] = [];
    for (const row of page) {
      await assertRevisionIntegrity(ctx, articleId, row);
      items.push(await loadRevisionDto(row, false));
    }
    const last = page[page.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? String(last.revisionNo) : null,
    };
  }

  async function getPreview(
    ctx: AuthenticatedContext,
    articleId: string,
    revisionNo?: number,
  ): Promise<RevisionDto & { reviewState: string; draftState: true }> {
    const row = await requireReadableArticle(ctx, articleId, "article.preview");
    let revisionRow: typeof articleRevisions.$inferSelect | undefined;
    if (revisionNo === undefined) {
      if (!row.workingRevisionId) {
        throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
      }
      [revisionRow] = await deps.db
        .select()
        .from(articleRevisions)
        .where(eq(articleRevisions.id, row.workingRevisionId))
        .limit(1);
    } else {
      [revisionRow] = await deps.db
        .select()
        .from(articleRevisions)
        .where(
          and(
            eq(articleRevisions.articleId, articleId),
            eq(articleRevisions.revisionNo, revisionNo),
          ),
        )
        .limit(1);
    }
    if (!revisionRow || revisionRow.articleId !== articleId) {
      throw new AuthHttpError(404, "NOT_FOUND", "Revision is not available.");
    }
    await assertRevisionIntegrity(ctx, articleId, revisionRow);
    const [workflowRow] = await deps.db
      .select()
      .from(revisionWorkflow)
      .where(eq(revisionWorkflow.revisionId, revisionRow.id))
      .limit(1);
    const dto = await loadRevisionDto(revisionRow, true);
    return {
      ...dto,
      reviewState: workflowRow?.reviewState ?? "draft",
      draftState: true,
    };
  }

  async function diffRevisions(
    ctx: AuthenticatedContext,
    articleId: string,
    fromRevisionNo: number,
    toRevisionNo: number,
  ): Promise<{
    fromRevisionNo: number;
    toRevisionNo: number;
    changes: DiffChange[];
  }> {
    await requireReadableArticle(ctx, articleId, "article.diff");
    const fetchRevision = async (revisionNo: number) => {
      const [revisionRow] = await deps.db
        .select()
        .from(articleRevisions)
        .where(
          and(
            eq(articleRevisions.articleId, articleId),
            eq(articleRevisions.revisionNo, revisionNo),
          ),
        )
        .limit(1);
      if (!revisionRow) {
        throw new AuthHttpError(404, "NOT_FOUND", "Revision is not available.");
      }
      await assertRevisionIntegrity(ctx, articleId, revisionRow);
      return revisionRow;
    };
    const fromRow = await fetchRevision(fromRevisionNo);
    const toRow = await fetchRevision(toRevisionNo);
    const changes: DiffChange[] = [];
    const pushScalar = (field: string, before: unknown, after: unknown) => {
      if (canonicalJson(before) !== canonicalJson(after)) {
        changes.push({ field, kind: "modified", before, after });
      }
    };
    pushScalar("title", fromRow.title, toRow.title);
    pushScalar("summary", fromRow.summary, toRow.summary);
    pushScalar("seoTitle", fromRow.seoTitle, toRow.seoTitle);
    pushScalar("seoDescription", fromRow.seoDescription, toRow.seoDescription);
    pushScalar("articleType", fromRow.articleType, toRow.articleType);
    pushScalar("riskFlags", fromRow.riskFlags, toRow.riskFlags);
    pushScalar(
      "embargoAt",
      fromRow.embargoAt?.toISOString() ?? null,
      toRow.embargoAt?.toISOString() ?? null,
    );
    const fromBlocks = ((fromRow.content as { blocks?: unknown[] }).blocks ??
      []) as unknown[];
    const toBlocks = ((toRow.content as { blocks?: unknown[] }).blocks ??
      []) as unknown[];
    const maxIndex = Math.max(fromBlocks.length, toBlocks.length);
    for (let index = 0; index < maxIndex && changes.length < 200; index += 1) {
      const before = fromBlocks[index];
      const after = toBlocks[index];
      if (before === undefined) {
        changes.push({ field: `blocks[${index}]`, kind: "added", after });
      } else if (after === undefined) {
        changes.push({ field: `blocks[${index}]`, kind: "removed", before });
      } else if (canonicalJson(before) !== canonicalJson(after)) {
        changes.push({
          field: `blocks[${index}]`,
          kind: "modified",
          before,
          after,
        });
      }
    }
    return { fromRevisionNo, toRevisionNo, changes };
  }

  return {
    requireAuthenticatedSession,
    authorizeCmsOperation,
    authorizeScopedObjectAccess,
    bootstrapOwner,
    provisionFirstAdmin,
    createInvitation,
    confirmAdminInvitation,
    acceptInvitation,
    verifyStepUpMfa,
    getMe,
    switchActiveRole,
    proposeOrApplyGrantChange,
    proposeOrApplyAccountPolicyChange,
    revokeUserSessions,
    approveAuthorizationChange,
    listAuditEvents,
    createArticle,
    saveRevision,
    listArticles,
    getArticle,
    getRevision,
    listRevisions,
    getPreview,
    diffRevisions,
  };
}

export type M01AuthService = ReturnType<typeof createM01AuthService>;

export { roleHasPermission };
