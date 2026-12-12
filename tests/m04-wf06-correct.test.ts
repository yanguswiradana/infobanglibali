import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  applyM03ArticleMigration,
  applyM03IntegrityMigration,
  applyM04ApprovalMigration,
  applyM04AssignmentsReviewsMigration,
  applyM04PublicationMigration,
  applyM04SealMigration,
  applyM05MediaMigration,
  applyM06ClassificationMigration,
  applyM06SealMigration,
  applyM06TaxonomyMigration,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  createWorkflowPublicationService,
  verifyArticleRevisionIntegrity,
  type CorrectionSaveInput,
  type CorrectionSaveResult,
  type PublicationGate,
  type PublishIdentity,
  type WorkflowPublicationDeps,
} from "../packages/auth/src/server.js";
import {
  applySchedulesFreezeSql,
  idemKey,
  insertApproval,
  insertArticle,
  insertGrant,
  insertSealedRevision,
  insertSession,
  insertUser,
  resetWorkflowTables,
  setReviewState,
  setWorkingRevision,
  withCoreOwner,
} from "./m04-wf-support.js";

const okGate: PublicationGate = {
  async check() {
    return { ok: true };
  },
};

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;

let ownerUserId: string;
let admin1UserId: string;
let admin1GrantId: string;
let admin2UserId: string;
let admin2GrantId: string;
let admin1SessionId: string;
let admin2SessionId: string;
let editorUserId: string;

type SeededArticle = {
  articleId: string;
  revisionId: string;
  digest: string;
};

function identity(
  userId: string,
  grantId: string,
  requestId = `wf06-${randomUUID().slice(0, 8)}`,
): PublishIdentity {
  return {
    userId,
    grantId,
    role: "admin",
    requestId,
    now: new Date(),
    sessionId: userId === admin2UserId ? admin2SessionId : admin1SessionId,
  };
}

async function readArticleRow(articleId: string) {
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{
      publication_state: string;
      published_revision_id: string | null;
      working_revision_id: string | null;
      version: string;
    }>(
      `SELECT publication_state, published_revision_id, working_revision_id,
              version::text AS version
         FROM private_core.articles WHERE id = $1`,
      [articleId],
    );
    return result.rows[0]!;
  });
}

async function count(table: string, where = "TRUE", params: unknown[] = []) {
  if (table.startsWith("audit.")) {
    const result = await cmsPool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${table} WHERE ${where}`,
      params,
    );
    return Number(result.rows[0]!.count);
  }
  return withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${table} WHERE ${where}`,
      params,
    );
    return Number(result.rows[0]!.count);
  });
}

async function seedArticle(slug: string): Promise<SeededArticle> {
  const articleId = await insertArticle(migratorPool, {
    slug,
    ownerUserId: editorUserId,
  });
  const revision = await insertSealedRevision(migratorPool, {
    articleId,
    revisionNo: 1,
    text: `${slug} body`,
    creatorUserId: editorUserId,
  });
  await setWorkingRevision(migratorPool, articleId, revision.id);
  await insertApproval(migratorPool, {
    articleId,
    revisionId: revision.id,
    sealedDigest: revision.digest,
    approverUserId: admin1UserId,
    grantId: admin1GrantId,
    stage: "standard",
  });
  return { articleId, revisionId: revision.id, digest: revision.digest };
}

async function fakeSaveRevision(
  articleId: string,
  input: CorrectionSaveInput,
): Promise<CorrectionSaveResult> {
  const article = await withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{
      version: string;
      working_revision_id: string | null;
      review_state: string | null;
    }>(
      `SELECT a.version::text AS version, a.working_revision_id,
              w.review_state
         FROM private_core.articles a
         LEFT JOIN private_core.revision_workflow w
           ON w.revision_id = a.working_revision_id
        WHERE a.id = $1`,
      [articleId],
    );
    return result.rows[0]!;
  });
  if (!article || !article.working_revision_id) {
    throw new Error("article not found for correction");
  }
  if (Number(article.version) !== input.expectedVersion) {
    throw new Error("VERSION_CONFLICT");
  }
  if (article.working_revision_id !== input.baseRevisionId) {
    throw new Error("STALE_REVISION");
  }

  const working = await withCoreOwner(migratorPool, async (client) => {
    const result = await client.query<{
      revision_no: string;
      title: string;
    }>(
      `SELECT revision_no::text AS revision_no, title
         FROM private_core.article_revisions WHERE id = $1`,
      [article.working_revision_id],
    );
    return result.rows[0]!;
  });

  // No-op path mirrors saveRevision: unchanged content returns the working
  // revision, which makes a repeated correction hit the unique link.
  if (working.title === input.metadata.title) {
    return {
      id: article.working_revision_id,
      revisionNo: Number(working.revision_no),
      version: Number(article.version),
      reviewState: article.review_state ?? "draft",
    };
  }

  const revision = await insertSealedRevision(migratorPool, {
    articleId,
    revisionNo: Number(working.revision_no) + 1,
    baseRevisionId: article.working_revision_id,
    text: input.metadata.title,
    title: input.metadata.title,
    creatorUserId: editorUserId,
    riskFlags: input.metadata.riskFlags ?? [],
    reviewState: "draft",
  });
  const nextVersion = Number(article.version) + 1;
  await withCoreOwner(migratorPool, async (client) => {
    await client.query(
      `UPDATE private_core.articles
          SET working_revision_id = $2, version = $3
        WHERE id = $1`,
      [articleId, revision.id, nextVersion],
    );
  });
  return {
    id: revision.id,
    revisionNo: Number(working.revision_no) + 1,
    version: nextVersion,
    reviewState: "draft",
  };
}

function service(overrides: Partial<WorkflowPublicationDeps> = {}) {
  return createWorkflowPublicationService({
    db,
    saveRevision: fakeSaveRevision,
    mediaGate: okGate,
    taxonomyGate: okGate,
    ...overrides,
  });
}

async function publish(
  seeded: SeededArticle,
  key: string,
): Promise<ReturnType<ReturnType<typeof service>["publishArticle"]>> {
  const article = await readArticleRow(seeded.articleId);
  return service().publishArticle(
    identity(admin1UserId, admin1GrantId),
    seeded.articleId,
    {
      expectedVersion: Number(article.version),
      revisionId: seeded.revisionId,
      idempotencyKey: key,
    },
  );
}

async function createActiveSchedule(
  seeded: SeededArticle,
  key: string,
): Promise<void> {
  await withCoreOwner(migratorPool, async (client) => {
    await client.query(
      `INSERT INTO private_core.publication_schedules
         (article_id, revision_id, sealed_digest, requester_user_id, grant_id,
          policy_version, run_at, idempotency_key, state)
       VALUES ($1, $2, $3, $4, $5, 'm04-approval/1',
               now() + interval '1 hour', $6, 'active')`,
      [
        seeded.articleId,
        seeded.revisionId,
        seeded.digest,
        admin1UserId,
        admin1GrantId,
        key,
      ],
    );
  });
}

describe("M04 WF-06 with withdrawal and corrections", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M04 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 4 });
    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await applyM04AssignmentsReviewsMigration(migratorPool);
    await applyM04ApprovalMigration(migratorPool);
    await applySchedulesFreezeSql(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    // Batch 2 gates read the v3 manifest columns; 011-013 tables must
    // exist before 014 (seal triggers reference them).
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);
    await resetWorkflowTables(migratorPool);

    const cms = createServerDatabasePool(cmsUrl);
    cmsPool = cms.pool;
    db = cms.db;

    ownerUserId = await insertUser(migratorPool, {
      name: "WF6 Owner",
      email: "wf6.owner@infobanglibali.test",
      tier: "owner",
    });
    await insertGrant(migratorPool, {
      userId: ownerUserId,
      role: "owner",
      scopeType: "org",
      scopeKey: "org",
    });
    admin1UserId = await insertUser(migratorPool, {
      name: "WF6 Admin One",
      email: "wf6.admin1@infobanglibali.test",
      tier: "admin",
    });
    admin1GrantId = await insertGrant(migratorPool, {
      userId: admin1UserId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    admin2UserId = await insertUser(migratorPool, {
      name: "WF6 Admin Two",
      email: "wf6.admin2@infobanglibali.test",
      tier: "admin",
    });
    admin2GrantId = await insertGrant(migratorPool, {
      userId: admin2UserId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    admin1SessionId = await insertSession(migratorPool, {
      userId: admin1UserId,
      grantId: admin1GrantId,
    });
    admin2SessionId = await insertSession(migratorPool, {
      userId: admin2UserId,
      grantId: admin2GrantId,
    });
    editorUserId = await insertUser(migratorPool, {
      name: "WF6 Editor",
      email: "wf6.editor@infobanglibali.test",
      tier: "staff",
    });
    await insertGrant(migratorPool, {
      userId: editorUserId,
      role: "staff",
      scopeType: "own",
      scopeKey: editorUserId,
    });
  }, 180_000);

  afterAll(async () => {
    try {
      await resetWorkflowTables(migratorPool).catch(() => undefined);
    } finally {
      await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
    }
  }, 120_000);

  it("withdraws with reason and dated notice, preserving published history and cancelling schedules", async () => {
    const seeded = await seedArticle("wf06-withdraw");
    await createActiveSchedule(seeded, "wf06-withdraw-schedule");
    await publish(seeded, "wf06-withdraw-publish");

    const before = await readArticleRow(seeded.articleId);
    expect(before.publication_state).toBe("published");

    const id = identity(admin1UserId, admin1GrantId);
    const result = await service().withdrawArticle(id, seeded.articleId, {
      expectedVersion: Number(before.version),
      reason: "Faktual tidak akurat",
      noticeText: "Artikel ditarik pada 11 Desember 2026.",
      idempotencyKey: idemKey("wf06", "wd", 1),
    });
    expect(result.toState).toBe("withdrawn");

    const after = await readArticleRow(seeded.articleId);
    expect(after.publication_state).toBe("withdrawn");
    expect(after.published_revision_id).toBe(seeded.revisionId);
    expect(Number(after.version)).toBe(Number(before.version) + 1);

    const withdrawal = await withCoreOwner(migratorPool, async (client) => {
      const row = await client.query<{
        revision_id: string;
        reason: string;
        notice_text: string;
        actor_user_id: string;
        withdrawn_at: Date;
      }>(
        `SELECT revision_id, reason, notice_text, actor_user_id, withdrawn_at
           FROM private_core.withdrawals WHERE article_id = $1`,
        [seeded.articleId],
      );
      return row.rows[0]!;
    });
    expect(withdrawal.revision_id).toBe(seeded.revisionId);
    expect(withdrawal.reason).toBe("Faktual tidak akurat");
    expect(withdrawal.notice_text).toContain("11 Desember 2026");
    expect(withdrawal.actor_user_id).toBe(admin1UserId);
    expect(withdrawal.withdrawn_at).toBeInstanceOf(Date);

    expect(
      await count("private_core.synthetic_projection", "article_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(0);
    expect(
      await count(
        "private_core.publication_schedules",
        "article_id = $1 AND state = 'cancelled'",
        [seeded.articleId],
      ),
    ).toBe(1);
    expect(
      await count(
        "private_core.publication_events",
        "article_id = $1 AND to_state = 'withdrawn'",
        [seeded.articleId],
      ),
    ).toBe(1);
    expect(
      await count(
        "private_core.outbox",
        "aggregate_id = $1 AND event_type = 'article.withdrawn'",
        [seeded.articleId],
      ),
    ).toBe(1);

    const audit = await cmsPool
      .query<{
        actor_user_id: string;
        actor_active_grant_id: string;
        redacted_diff: { reason?: string };
      }>(
        `SELECT actor_user_id, actor_active_grant_id, redacted_diff
           FROM audit.audit_events
          WHERE target_id = $1 AND action = 'article.withdraw'`,
        [seeded.articleId],
      )
      .then((result) => result.rows[0]!);
    expect(audit.actor_user_id).toBe(admin1UserId);
    expect(audit.actor_active_grant_id).toBe(admin1GrantId);
    expect(audit.redacted_diff.reason).toBe("Faktual tidak akurat");

    const replay = await service().withdrawArticle(id, seeded.articleId, {
      // Retry uses the ORIGINAL If-Match; replay wins over the state bump.
      expectedVersion: Number(before.version),
      reason: "Faktual tidak akurat",
      noticeText: "Artikel ditarik pada 11 Desember 2026.",
      idempotencyKey: idemKey("wf06", "wd", 1),
    });
    expect(replay.replay).toBe(true);
    expect(
      await count("private_core.withdrawals", "article_id = $1", [
        seeded.articleId,
      ]),
    ).toBe(1);
    expect(
      await count(
        "private_core.publication_events",
        "article_id = $1 AND to_state = 'withdrawn'",
        [seeded.articleId],
      ),
    ).toBe(1);
  }, 120_000);

  it("creates a correction draft linked to published history without overwriting or exposing it publicly", async () => {
    const seeded = await seedArticle("wf06-correction");
    await createActiveSchedule(seeded, "wf06-correction-schedule");
    await publish(seeded, "wf06-correction-publish-1");

    const before = await readArticleRow(seeded.articleId);
    const id = identity(admin1UserId, admin1GrantId);
    const correction = await service().requestCorrection(id, seeded.articleId, {
      expectedVersion: Number(before.version),
      baseRevisionId: before.working_revision_id!,
      content: { version: 1, blocks: [] },
      metadata: { title: "wf06-correction corrected" },
      reason: "Koreksi faktual",
      noticeText: "Dokumen koreksi tersimpan internal.",
    });
    expect(correction.supersedesRevisionId).toBe(seeded.revisionId);
    expect(correction.revisionId).not.toBe(seeded.revisionId);

    const after = await readArticleRow(seeded.articleId);
    expect(after.publication_state).toBe("published");
    expect(after.published_revision_id).toBe(seeded.revisionId);
    expect(after.working_revision_id).toBe(correction.revisionId);
    expect(Number(after.version)).toBe(Number(before.version) + 1);

    const projection = await withCoreOwner(migratorPool, async (client) => {
      const row = await client.query<{ revision_id: string }>(
        `SELECT revision_id FROM private_core.synthetic_projection WHERE article_id = $1`,
        [seeded.articleId],
      );
      return row.rows[0]!;
    });
    // A correction is a draft: the published projection is untouched and no
    // public correction notice is exposed before M07.
    expect(projection.revision_id).toBe(seeded.revisionId);
    expect(
      await count(
        "private_core.publication_events",
        "article_id = $1 AND revision_id = $2",
        [seeded.articleId, correction.revisionId],
      ),
    ).toBe(0);

    const audit = await cmsPool
      .query<{
        actor_user_id: string;
        actor_active_grant_id: string;
      }>(
        `SELECT actor_user_id, actor_active_grant_id
           FROM audit.audit_events
          WHERE target_id = $1 AND action = 'article.correction.request'`,
        [seeded.articleId],
      )
      .then((result) => result.rows[0]!);
    expect(audit.actor_user_id).toBe(admin1UserId);
    expect(audit.actor_active_grant_id).toBe(admin1GrantId);

    // The correction revision is still draft and cannot publish without
    // independent approval.
    await expect(
      service().publishArticle(id, seeded.articleId, {
        expectedVersion: Number(after.version),
        revisionId: correction.revisionId,
        idempotencyKey: idemKey("wf06", "corr", 0),
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_INCOMPLETE" });

    // Repeating the same correction request hits the unique revision link.
    await expect(
      service().requestCorrection(id, seeded.articleId, {
        expectedVersion: Number(
          (await readArticleRow(seeded.articleId)).version,
        ),
        baseRevisionId: correction.revisionId,
        content: { version: 1, blocks: [] },
        metadata: { title: "wf06-correction corrected" },
        reason: "Koreksi faktual",
        noticeText: "Dokumen koreksi tersimpan internal.",
      }),
    ).rejects.toMatchObject({ code: "CORRECTION_REPLAY" });
  }, 120_000);

  it("requires high-risk approvals before a high-risk correction can publish", async () => {
    const seeded = await seedArticle("wf06-highrisk");
    await publish(seeded, "wf06-highrisk-publish-1");

    const before = await readArticleRow(seeded.articleId);
    const id = identity(admin1UserId, admin1GrantId);
    const correction = await service().requestCorrection(id, seeded.articleId, {
      expectedVersion: Number(before.version),
      baseRevisionId: before.working_revision_id!,
      content: { version: 1, blocks: [] },
      metadata: { title: "wf06-highrisk corrected", riskFlags: ["high-risk"] },
      reason: "Koreksi berisiko tinggi",
      noticeText: "Memerlukan dua persetujuan.",
    });

    await setReviewState(migratorPool, correction.revisionId, "in_review");
    await insertApproval(migratorPool, {
      articleId: seeded.articleId,
      revisionId: correction.revisionId,
      sealedDigest: await withCoreOwner(migratorPool, async (client) => {
        const row = await client.query<{ sealed_digest: string }>(
          `SELECT sealed_digest FROM private_core.article_revisions WHERE id = $1`,
          [correction.revisionId],
        );
        return row.rows[0]!.sealed_digest;
      }),
      approverUserId: admin2UserId,
      grantId: admin2GrantId,
      stage: "high1",
    });

    const article = await readArticleRow(seeded.articleId);
    await expect(
      service().publishArticle(id, seeded.articleId, {
        expectedVersion: Number(article.version),
        revisionId: correction.revisionId,
        idempotencyKey: idemKey("wf06", "hr", 0),
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_INCOMPLETE" });

    await insertApproval(migratorPool, {
      articleId: seeded.articleId,
      revisionId: correction.revisionId,
      sealedDigest: await withCoreOwner(migratorPool, async (client) => {
        const row = await client.query<{ sealed_digest: string }>(
          `SELECT sealed_digest FROM private_core.article_revisions WHERE id = $1`,
          [correction.revisionId],
        );
        return row.rows[0]!.sealed_digest;
      }),
      approverUserId: admin1UserId,
      grantId: admin1GrantId,
      stage: "high2",
      factsVerified: true,
    });

    const result = await service().publishArticle(id, seeded.articleId, {
      expectedVersion: Number(article.version),
      revisionId: correction.revisionId,
      idempotencyKey: idemKey("wf06", "hr", 2),
    });
    expect(result.revisionId).toBe(correction.revisionId);

    // History is additive: both the original and correction publication events
    // remain recorded.
    expect(
      await count(
        "private_core.publication_events",
        "article_id = $1 AND to_state = 'published'",
        [seeded.articleId],
      ),
    ).toBe(2);
  }, 120_000);
});
