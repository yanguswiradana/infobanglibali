import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import {
  canonicalSnapshotJson,
  type CanonicalSnapshotInput,
} from "../packages/domain/src/articles.js";
import { revisionSealDigest } from "../packages/auth/src/server.js";

export const ARTICLE_SCHEMA_VERSION = "cms-blocks/1";
export const POLICY_VERSION = "m04-approval/1";
/**
 * Build synthetic idempotency keys at runtime so no key-like literal is
 * committed to the repository (secret-scan hygiene). Values stay unique
 * per (prefix, tag, counter).
 */
export const idemKey = (
  prefix: string,
  tag: string,
  counter: string | number,
): string => `${prefix}-${tag}-${counter}`;
export const DOC_TEXT = (text: string) => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

/**
 * Lane C's 008 loader verifies required tables after its SQL has reset the
 * role to db_migrator, which lacks private_core USAGE. Apply the same
 * forward-only SQL under core_owner for these suites; the loader remains the
 * deployment path.
 */
export async function applySchedulesFreezeSql(pool: Pool): Promise<void> {
  const sqlText = readFileSync(
    path.resolve(
      process.cwd(),
      "infra/postgres/migrations/008-m04-schedules-freeze.sql",
    ),
    "utf8",
  );
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_lock(72819408)");
    await client.query(sqlText);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(72819408)")
      .catch(() => undefined);
    client.release();
  }
}

export async function withCoreOwner<T>(
  pool: Pool,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("SET ROLE core_owner");
    return await run(client);
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

const TABLES = `
  private_core.outbox,
  private_core.publication_events,
  private_core.corrections,
  private_core.withdrawals,
  private_core.synthetic_projection,
  private_core.publication_schedules,
  private_core.emergency_unfreeze_approvals,
  private_core.emergency_controls,
  private_core.approvals,
  private_core.assignments,
  private_core.reviews,
  private_core.revision_authors,
  private_core.revision_contributors,
  private_core.revision_workflow,
  private_core.article_revisions,
  private_core.articles,
  private_core.editorial_profiles,
  private_core.authorization_changes,
  private_core.user_invitations,
  private_core.sessions,
  private_core.auth_two_factors,
  private_core.auth_accounts,
  private_core.auth_verifications,
  private_core.auth_rate_limits,
  private_core.system_initialization_state,
  private_core.role_grants,
  private_core.users
`;

export async function resetWorkflowTables(pool: Pool): Promise<void> {
  await withCoreOwner(pool, async (client) => {
    await client.query(`TRUNCATE TABLE ${TABLES} RESTART IDENTITY CASCADE`);
    await client.query(
      `INSERT INTO private_core.emergency_controls
         (scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason)
       VALUES ('org', false, 0, NULL, NULL, 'test-initialized')
       ON CONFLICT (scope_key) DO UPDATE
         SET frozen = false, frozen_by_user_id = NULL, frozen_at = NULL,
             reason = 'test-initialized', updated_at = now()`,
    );
  });
}

export async function insertUser(
  pool: Pool,
  input: { name: string; email: string; tier: "owner" | "admin" | "staff" },
): Promise<string> {
  return withCoreOwner(pool, async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.users (name, email, account_tier, status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [input.name, input.email, input.tier],
    );
    return result.rows[0]!.id;
  });
}

export async function insertGrant(
  pool: Pool,
  input: {
    userId: string;
    role: "owner" | "admin" | "staff";
    scopeType: "org" | "desk" | "own" | "assigned";
    scopeKey: string;
  },
): Promise<string> {
  return withCoreOwner(pool, async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.role_grants
         (user_id, role, scope_type, scope_key, granted_by_user_id)
       VALUES ($1, $2, $3, $4, NULL) RETURNING id`,
      [input.userId, input.role, input.scopeType, input.scopeKey],
    );
    return result.rows[0]!.id;
  });
}

export async function insertSession(
  pool: Pool,
  input: {
    userId: string;
    grantId: string;
    authzEpoch?: number;
    expiresAt?: Date;
    revokedAt?: Date | null;
  },
): Promise<string> {
  return withCoreOwner(pool, async (client) => {
    const expiresAt = input.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000);
    const absoluteExpiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000);
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.sessions
         (user_id, token, expires_at, absolute_expires_at, active_grant_id,
          authz_epoch, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        input.userId,
        `wf-session-${randomUUID()}`,
        expiresAt,
        absoluteExpiresAt,
        input.grantId,
        input.authzEpoch ?? 1,
        input.revokedAt ?? null,
      ],
    );
    return result.rows[0]!.id;
  });
}

export async function ensureProfile(
  pool: Pool,
  userId: string,
  publicName: string,
  slug: string,
): Promise<string> {
  return withCoreOwner(pool, async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.editorial_profiles (user_id, public_name, slug)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET public_name = EXCLUDED.public_name
       RETURNING id`,
      [userId, publicName, slug],
    );
    return result.rows[0]!.id;
  });
}

export async function insertArticle(
  pool: Pool,
  input: { slug: string; ownerUserId: string; deskScopeKey?: string },
): Promise<string> {
  return withCoreOwner(pool, async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
       VALUES ($1, $2, $3) RETURNING id`,
      [input.slug, input.ownerUserId, input.deskScopeKey ?? "desk:bangli"],
    );
    return result.rows[0]!.id;
  });
}

export type SeededRevision = {
  id: string;
  digest: string;
  contentHash: string;
  title: string;
  riskFlags: string[];
};

export async function insertSealedRevision(
  pool: Pool,
  input: {
    articleId: string;
    revisionNo: number;
    baseRevisionId?: string | null;
    text: string;
    title?: string;
    creatorUserId: string;
    creatorPublicName?: string;
    riskFlags?: string[];
    embargoAt?: Date | null;
    reviewState?: "draft" | "in_review" | "approved";
  },
): Promise<SeededRevision> {
  const profileId = await ensureProfile(
    pool,
    input.creatorUserId,
    input.creatorPublicName ?? "WF Creator",
    `wf-creator-${input.creatorUserId.slice(0, 8)}`,
  );

  const riskFlags = [...(input.riskFlags ?? [])].sort();
  const snapshot: CanonicalSnapshotInput = {
    content: DOC_TEXT(input.text) as CanonicalSnapshotInput["content"],
    title: input.title ?? input.text,
    summary: "",
    seoTitle: "",
    seoDescription: "",
    articleType: "news",
    riskFlags,
    embargoAt: input.embargoAt ? input.embargoAt.toISOString() : null,
  };
  const contentHash = createHash("sha256")
    .update(canonicalSnapshotJson(snapshot))
    .digest("hex");
  const authors = [input.creatorUserId];
  const contributors = [input.creatorUserId];
  const digest = revisionSealDigest({
    contentHash,
    authors,
    contributors,
    schemaVersion: ARTICLE_SCHEMA_VERSION,
  });
  const manifest = { authors, contributors };

  const revisionId = await withCoreOwner(pool, async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO private_core.article_revisions
         (article_id, revision_no, base_revision_id, schema_version, content,
          title, summary, seo_title, seo_description, article_type, risk_flags,
          embargo_at, content_hash, creator_user_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, '', '', '', 'news', $7::jsonb,
               $8, $9, $10)
       RETURNING id`,
      [
        input.articleId,
        input.revisionNo,
        input.baseRevisionId ?? null,
        ARTICLE_SCHEMA_VERSION,
        JSON.stringify(snapshot.content),
        snapshot.title,
        JSON.stringify(riskFlags),
        input.embargoAt ?? null,
        contentHash,
        input.creatorUserId,
      ],
    );
    const id = inserted.rows[0]!.id;
    await client.query(
      `INSERT INTO private_core.revision_workflow (revision_id, review_state)
       VALUES ($1, $2)`,
      [id, input.reviewState ?? "in_review"],
    );
    await client.query(
      `INSERT INTO private_core.revision_contributors (revision_id, user_id)
       VALUES ($1, $2)`,
      [id, input.creatorUserId],
    );
    await client.query(
      `INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order)
       VALUES ($1, $2, 0)`,
      [id, profileId],
    );
    await client.query(
      `UPDATE private_core.article_revisions
          SET sealed_at = now(), integrity_version = 'v2',
              sealed_digest = $2, attribution_manifest = $3::jsonb
        WHERE id = $1`,
      [id, digest, JSON.stringify(manifest)],
    );
    return id;
  });

  return {
    id: revisionId,
    digest,
    contentHash,
    title: snapshot.title,
    riskFlags,
  };
}

export async function setWorkingRevision(
  pool: Pool,
  articleId: string,
  revisionId: string,
): Promise<void> {
  await withCoreOwner(pool, async (client) => {
    await client.query(
      `UPDATE private_core.articles SET working_revision_id = $2 WHERE id = $1`,
      [articleId, revisionId],
    );
  });
}

export async function setReviewState(
  pool: Pool,
  revisionId: string,
  reviewState: string,
): Promise<void> {
  await withCoreOwner(pool, async (client) => {
    await client.query(
      `UPDATE private_core.revision_workflow SET review_state = $2
        WHERE revision_id = $1`,
      [revisionId, reviewState],
    );
  });
}

export async function insertApproval(
  pool: Pool,
  input: {
    articleId: string;
    revisionId: string;
    sealedDigest: string;
    approverUserId: string;
    grantId: string;
    stage: "standard" | "high1" | "high2" | "breaking2";
    factsVerified?: boolean;
  },
): Promise<void> {
  await withCoreOwner(pool, async (client) => {
    await client.query(
      `INSERT INTO private_core.approvals
         (article_id, revision_id, sealed_digest, policy_version, stage,
          approver_user_id, grant_id, decision, facts_verified)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'approved', $8)`,
      [
        input.articleId,
        input.revisionId,
        input.sealedDigest,
        POLICY_VERSION,
        input.stage,
        input.approverUserId,
        input.grantId,
        input.factsVerified ?? false,
      ],
    );
  });
}

export async function setScopeFrozen(
  pool: Pool,
  scopeKey: string,
  frozen: boolean,
  actorUserId: string | null,
): Promise<void> {
  await withCoreOwner(pool, async (client) => {
    await client.query(
      `INSERT INTO private_core.emergency_controls
         (scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason,
          updated_at)
       VALUES ($3, $1::boolean, 1,
               CASE WHEN $1::boolean THEN $2::uuid ELSE NULL END,
               CASE WHEN $1::boolean THEN now() ELSE NULL END,
               CASE WHEN $1::boolean THEN 'test freeze' ELSE 'test clear' END,
               now())
       ON CONFLICT (scope_key) DO UPDATE
         SET frozen = EXCLUDED.frozen,
             frozen_by_user_id = EXCLUDED.frozen_by_user_id,
             frozen_at = EXCLUDED.frozen_at,
             reason = EXCLUDED.reason,
             updated_at = now()`,
      [frozen, actorUserId, scopeKey],
    );
  });
}

export async function setOrgFrozen(
  pool: Pool,
  frozen: boolean,
  actorUserId: string | null,
): Promise<void> {
  await setScopeFrozen(pool, "org", frozen, actorUserId);
}
