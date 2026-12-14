import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Pool } from "pg";
import {
  applyMigrationsToLatest,
  cmsSchema,
  homepageSections,
  publishedArticles,
  roleGrants,
  sessions,
  users,
} from "../packages/db/src/server.js";
import {
  canonicalPublicPayloadJson,
  type CanonicalDoc,
} from "../packages/domain/src/public-payload.js";
import {
  buildSealV3,
  compareRenderedPublicSnapshot,
  createBreakingService,
  createLayoutApprovalService,
  IncidentSinkUnavailableError,
  redactIncidentDetail,
  reportBoundedServeIncident,
  resolvePublishedArticle,
  resolveSectionFeed,
} from "../packages/auth/src/server.js";

const WORKSPACE_ROOT = process.cwd();

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makeDoc(text: string): CanonicalDoc {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
}

describe("Batch 4-00 entry gates (00-01 to 00-12)", () => {
  let migratorPool: Pool;
  let cmsPool: Pool;
  let portalPool: Pool;
  let integrityPool: Pool;
  let cmsDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let portalDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let integrityDb: ReturnType<typeof drizzle<typeof cmsSchema>>;

  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    const portalUrl = process.env.PORTAL_READER_DATABASE_URL;
    const integrityUrl = process.env.INTEGRITY_READER_DATABASE_URL;
    if (!migratorUrl || !cmsUrl || !portalUrl || !integrityUrl) {
      throw new Error("Missing required database URLs in test environment");
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    cmsPool = new Pool({ connectionString: cmsUrl, max: 2 });
    portalPool = new Pool({ connectionString: portalUrl, max: 2 });
    integrityPool = new Pool({ connectionString: integrityUrl, max: 2 });

    await applyMigrationsToLatest(migratorPool, {
      workspaceRoot: WORKSPACE_ROOT,
    });

    cmsDb = drizzle(cmsPool, { schema: cmsSchema });
    portalDb = drizzle(portalPool, { schema: cmsSchema });
    integrityDb = drizzle(integrityPool, { schema: cmsSchema });
  });

  afterAll(async () => {
    await Promise.all([
      migratorPool?.end(),
      cmsPool?.end(),
      portalPool?.end(),
      integrityPool?.end(),
    ]);
  });

  it("00-01 / 00-10: enforces independent layout approval, live grant recheck, and navigation digest at activation", async () => {
    const requesterId = randomUUID();
    const approverId = randomUUID();
    const reqGrantId = randomUUID();
    const appGrantId = randomUUID();
    const sectionKey = `b4-sec-${randomUUID().slice(0, 8)}`;

    await cmsDb.insert(users).values([
      {
        id: requesterId,
        email: `req-${requesterId.slice(0, 8)}@example.test`,
        name: "Requester",
        status: "active",
        accountTier: "admin",
      },
      {
        id: approverId,
        email: `app-${approverId.slice(0, 8)}@example.test`,
        name: "Approver",
        status: "active",
        accountTier: "admin",
      },
    ]);
    await cmsDb.insert(roleGrants).values([
      {
        id: reqGrantId,
        userId: requesterId,
        role: "admin",
        scopeType: "org",
        scopeKey: "org",
        grantedByUserId: requesterId,
      },
      {
        id: appGrantId,
        userId: approverId,
        role: "admin",
        scopeType: "org",
        scopeKey: "org",
        grantedByUserId: requesterId,
      },
    ]);

    const reqSessionId = randomUUID();
    const appSessionId = randomUUID();
    await cmsDb.insert(sessions).values([
      {
        id: reqSessionId,
        userId: requesterId,
        token: `tok-${reqSessionId}`,
        expiresAt: new Date(Date.now() + 3600_000),
        absoluteExpiresAt: new Date(Date.now() + 7200_000),
        lastActivityAt: new Date(),
        mfaVerifiedAt: new Date(),
        activeGrantId: reqGrantId,
        activeRole: "admin",
      },
      {
        id: appSessionId,
        userId: approverId,
        token: `tok-${appSessionId}`,
        expiresAt: new Date(Date.now() + 3600_000),
        absoluteExpiresAt: new Date(Date.now() + 7200_000),
        lastActivityAt: new Date(),
        mfaVerifiedAt: new Date(),
        activeGrantId: appGrantId,
        activeRole: "admin",
      },
    ]);

    const svc = createLayoutApprovalService({ db: cmsDb });
    const reqCtx = {
      actor: {
        id: requesterId,
        email: "req@example.test",
        name: "Req",
        status: "active" as const,
        accountTier: "admin" as const,
        switchEligible: false,
        homeGrantId: reqGrantId,
        twoFactorEnabled: true,
        authzEpoch: 1,
      },
      session: {
        id: reqSessionId,
        userId: requesterId,
        expiresAt: new Date(Date.now() + 3600_000),
        absoluteExpiresAt: new Date(Date.now() + 7200_000),
        lastActivityAt: new Date(),
        mfaVerifiedAt: new Date(),
        activeGrantId: reqGrantId,
        activeRole: "admin" as const,
        authzEpoch: 1,
        revokedAt: null,
      },
      activeGrant: {
        id: reqGrantId,
        userId: requesterId,
        role: "admin" as const,
        scopeType: "org" as const,
        scopeKey: "org",
        revokedAt: null,
      },
      requestId: randomUUID(),
      now: new Date(),
    };
    const appCtx = {
      ...reqCtx,
      actor: {
        ...reqCtx.actor,
        id: approverId,
        email: "app@example.test",
        name: "App",
        homeGrantId: appGrantId,
      },
      session: {
        ...reqCtx.session,
        id: appSessionId,
        userId: approverId,
        activeGrantId: appGrantId,
      },
      activeGrant: {
        ...reqCtx.activeGrant,
        id: appGrantId,
        userId: approverId,
      },
    };

    const proposed = await svc.proposeRevision(reqCtx as never, {
      sectionKey,
      sectionVersion: 1,
      title: "Berita Utama",
      querySpec: { limit: 10 },
      manualPicks: [],
    });

    // Self-approval must fail closed
    await expect(
      svc.approveRevision(reqCtx as never, proposed.id),
    ).rejects.toMatchObject({ code: "SELF_APPROVAL_FORBIDDEN" });

    // Independent approval succeeds
    const approved = await svc.approveRevision(appCtx as never, proposed.id);
    expect(approved.status).toBe("approved");

    // Wrong expected digest fails closed
    await expect(
      svc.activateRevision(reqCtx as never, approved.id, "0".repeat(64)),
    ).rejects.toMatchObject({ code: "LAYOUT_DIGEST_MISMATCH" });

    // Valid activation succeeds and populates homepage_sections
    const activated = await svc.activateRevision(
      reqCtx as never,
      approved.id,
      approved.layoutDigest,
    );
    expect(activated.status).toBe("activated");

    const [secRow] = await portalDb
      .select()
      .from(homepageSections)
      .where(sql`section_key = ${sectionKey}`);
    expect(secRow?.title).toBe("Berita Utama");

    // Revoking approver grant blocks subsequent activation
    const proposed2 = await svc.proposeRevision(reqCtx as never, {
      sectionKey,
      sectionVersion: 2,
      title: "Berita Utama v2",
      querySpec: { limit: 10 },
      manualPicks: [],
    });
    const approved2 = await svc.approveRevision(appCtx as never, proposed2.id);
    await cmsDb
      .update(roleGrants)
      .set({ revokedAt: new Date() })
      .where(sql`id = ${appGrantId}::uuid`);

    await expect(
      svc.activateRevision(
        reqCtx as never,
        approved2.id,
        approved2.layoutDigest,
      ),
    ).rejects.toMatchObject({ code: "APPROVER_AUTHORITY_REVOKED" });
  });

  it("00-02 / 00-04: isolates manifest from CMS, runs independent comparator, and persists redacted durable receipts across rollback", async () => {
    const sectionKey = `b4-cmp-${randomUUID().slice(0, 8)}`;
    const navDigest = "a".repeat(64);
    const layoutDigest = "b".repeat(64);

    // CMS runtime and portal reader must NOT be able to read or write ops.approved_render_manifests,
    // ops.comparator_incidents, or public_read.serve_incidents directly.
    await expect(
      cmsDb.execute(sql`SELECT * FROM ops.approved_render_manifests LIMIT 1`),
    ).rejects.toThrow();
    await expect(
      cmsDb.execute(
        sql`INSERT INTO public_read.serve_incidents (code) VALUES ('TAMPER')`,
      ),
    ).rejects.toThrow();
    await expect(
      portalDb.execute(
        sql`INSERT INTO public_read.serve_incidents (code) VALUES ('TAMPER')`,
      ),
    ).rejects.toThrow();
    await expect(
      portalDb.execute(sql`DELETE FROM ops.comparator_incidents WHERE true`),
    ).rejects.toThrow();

    // Seed manifest as ops_owner via migratorPool
    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ops_owner");
      await client.query(
        `INSERT INTO ops.approved_render_manifests
          (section_key, version, navigation_digest, layout_digest, manifest, approved_by)
         VALUES ($1, 1, $2, $3, $4::jsonb, $5::uuid)`,
        [
          sectionKey,
          navDigest,
          layoutDigest,
          JSON.stringify({
            title: "Bangli Terkini",
            expectedSlugs: ["berita-satu"],
            expectedNavLinks: [{ label: "Beranda", targetPath: "/" }],
          }),
          randomUUID(),
        ],
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    // Clean comparison as integrity_reader
    const okResult = await compareRenderedPublicSnapshot({
      integrityDb,
      targetUrl: "/",
      snapshot: {
        sectionKey,
        title: "Bangli Terkini",
        articleSlugs: ["berita-satu"],
        navLinks: [{ label: "Beranda", targetPath: "/" }],
      },
    });
    expect(okResult).toMatchObject({ ok: true, manifestVersion: 1 });

    // Mismatch records redacted comparator incident
    const badResult = await compareRenderedPublicSnapshot({
      integrityDb,
      targetUrl: "/",
      snapshot: {
        sectionKey,
        title: "Bangli Terkini",
        articleSlugs: ["injected-judol-slug"],
        navLinks: [{ label: "Beranda", targetPath: "/" }],
      },
    });
    expect(badResult.ok).toBe(false);
    if (!badResult.ok) {
      expect(badResult.code).toBe("COMPARATOR_RENDER_MISMATCH");
      expect(badResult.mismatches).toContain(
        "article_order_or_visibility_mismatch",
      );
    }

    // 00-04: Redaction strips secret/token patterns
    const redacted = redactIncidentDetail(
      "token=supersecret123 authorization: Bearer abcdef\nline2",
    );
    expect(redacted).not.toContain("supersecret123");
    expect(redacted).not.toContain("abcdef");

    // 00-04: Independent executor persists receipt even when outer tx rolls back
    const articleId = randomUUID();
    await expect(
      cmsDb.transaction(async () => {
        const res = await reportBoundedServeIncident({
          executor: portalDb,
          articleId,
          code: "PUBLISH_PRIOR_PROJECTION_TAMPER",
          expectedDigest: "c".repeat(64),
          actualDigest: "d".repeat(64),
          detail: "token=secret_value rollback test",
        });
        expect(res.status).toBe("RECORDED");
        throw new Error("FORCED_ROLLBACK");
      }),
    ).rejects.toThrow("FORCED_ROLLBACK");

    // Deduplication within 60s window
    const dupRes = await reportBoundedServeIncident({
      executor: portalDb,
      articleId,
      code: "PUBLISH_PRIOR_PROJECTION_TAMPER",
      expectedDigest: "c".repeat(64),
      actualDigest: "d".repeat(64),
    });
    expect(dupRes.status).toBe("DEDUPLICATED");

    // Verify receipt survived rollback and contains redacted detail via integrity_reader
    const incRows = await integrityDb.execute(sql`
      SELECT code, detail_text, reported_count
      FROM public_read.serve_incidents
      WHERE article_id = ${articleId}::uuid
    `);
    expect(incRows.rows.length).toBe(1);
    const inc = incRows.rows[0] as {
      code: string;
      detail_text: string;
      reported_count: number;
    };
    expect(inc.code).toBe("PUBLISH_PRIOR_PROJECTION_TAMPER");
    expect(inc.reported_count).toBe(2);
    expect(inc.detail_text).not.toContain("secret_value");

    // Strict sink fails closed when sink is unavailable
    await expect(
      reportBoundedServeIncident({
        executor: {
          execute: async () => {
            throw new Error("SINK_DOWN");
          },
        },
        articleId,
        code: "SERVE_DIGEST_MISMATCH",
        strictSink: true,
      }),
    ).rejects.toBeInstanceOf(IncidentSinkUnavailableError);
  });

  it("00-07: verifies feed keyset pagination, deterministic tie-breaking, and convenience JSONB tamper resistance", async () => {
    const sectionKey = `b4-feed-${randomUUID().slice(0, 8)}`;
    const navDigest = "e".repeat(64);

    // Seed section
    await cmsDb.insert(homepageSections).values({
      sectionKey,
      title: "Feed Test",
      querySpec: { limit: 2 },
      manualPicks: [],
      version: 1,
    });

    // Helper to seed a valid v3 sealed revision + projection row
    const seedArticle = async (
      slug: string,
      publishedAt: Date,
      tamperConvenienceSection = false,
    ): Promise<string> => {
      const articleId = randomUUID();
      const revisionId = randomUUID();
      const authorId = randomUUID();

      await cmsDb.execute(sql`
        INSERT INTO private_core.users (id, email, name, status, account_tier)
        VALUES (${authorId}::uuid, ${`a-${authorId.slice(0, 8)}@example.test`}, 'Writer', 'active', 'staff')
      `);
      await cmsDb.execute(sql`
        INSERT INTO private_core.articles (id, slug, owner_user_id, desk_scope_key)
        VALUES (${articleId}::uuid, ${slug}, ${authorId}::uuid, 'news')
      `);
      const content = makeDoc(`Body ${slug}`);
      const contentHash = sha256Hex(JSON.stringify(content));
      const sealed = buildSealV3({
        contentHash,
        authors: [],
        contributors: [],
        schemaVersion: "cms-blocks/1",
        media: [],
        taxonomy: [],
      });
      const payloadInput = {
        articleId,
        revisionId,
        revisionNo: 1,
        sealedDigest: sealed.sealedDigest,
        title: `Title ${slug}`,
        summary: `Summary ${slug}`,
        seoTitle: `Title ${slug}`,
        seoDescription: `Summary ${slug}`,
        slug,
        content,
        articleType: "news" as const,
        authors: [{ name: "Writer", slug: "writer", position: "Reporter" }],
        riskFlags: [],
        embargoAt: null,
        media: [],
        taxonomy: {
          categories: [{ term: "Berita", slug: "berita", primary: true }],
          regions: [{ term: "Bangli", slug: "bangli", primary: true }],
          tags: [],
        },
        section: sectionKey,
        sectionVersion: 1,
        navigationDigest: navDigest,
      };
      const canonicalJson = canonicalPublicPayloadJson(payloadInput);
      const payloadDigest = sha256Hex(canonicalJson);

      await cmsDb.execute(sql`
        INSERT INTO private_core.article_revisions
          (id, article_id, revision_no, title, summary, seo_title, seo_description,
           content, content_hash, article_type, creator_user_id)
        VALUES
          (${revisionId}::uuid, ${articleId}::uuid, 1, ${`Title ${slug}`}, ${`Summary ${slug}`},
           ${`Title ${slug}`}, ${`Summary ${slug}`}, ${JSON.stringify(content)}::jsonb,
           ${contentHash}, 'news', ${authorId}::uuid)
      `);
      await cmsDb.execute(sql`
        UPDATE private_core.article_revisions
           SET integrity_version = 'v3',
               sealed_at = now(),
               sealed_digest = ${sealed.sealedDigest},
               attribution_manifest = '{"authors":[],"contributors":[]}'::jsonb,
               media_manifest = ${JSON.stringify(sealed.mediaManifest)}::jsonb,
               taxonomy_manifest = ${JSON.stringify(sealed.taxonomyManifest)}::jsonb
         WHERE id = ${revisionId}::uuid
      `);

      const conveniencePayload = tamperConvenienceSection
        ? { ...JSON.parse(canonicalJson), section: "other-section" }
        : JSON.parse(canonicalJson);

      await cmsDb.insert(publishedArticles).values({
        articleId,
        revisionId,
        revisionNo: 1,
        sealedDigest: sealed.sealedDigest,
        payloadDigest,
        payloadPolicyVersion: "m07-policy/1",
        payloadCanonical: canonicalJson,
        payload: conveniencePayload,
        publishedAt,
      });

      return articleId;
    };

    const sameTime = new Date();
    const prefix = randomUUID().slice(0, 8);
    const id1 = await seedArticle(`b4-${prefix}-1`, sameTime, true);
    const id2 = await seedArticle(`b4-${prefix}-2`, sameTime, false);
    const id3 = await seedArticle(
      `b4-${prefix}-3`,
      new Date(sameTime.getTime() - 1000),
      false,
    );

    const direct1 = await resolvePublishedArticle(portalDb, id1);
    if (!direct1) {
      const inc = await integrityDb.execute(
        sql`SELECT code, expected_digest, actual_digest FROM public_read.serve_incidents WHERE article_id = ${id1}::uuid`,
      );
      throw new Error(`direct1 null: ${JSON.stringify(inc.rows)}`);
    }
    expect(direct1.articleId).toBe(id1);

    // Page 1 (limit 2): must include both sameTime articles sorted by article_id DESC,
    // even though id1 had tampered convenience JSONB section!
    const page1 = await resolveSectionFeed(portalDb, cmsDb, sectionKey, {
      limit: 2,
    });
    expect(page1?.articles.length).toBe(2);
    const expectedSameTimeOrder = [id1, id2].sort((a, b) => (a > b ? -1 : 1));
    expect(page1?.articles.map((a) => a.articleId)).toEqual(
      expectedSameTimeOrder,
    );
    expect(page1?.nextCursor).not.toBeNull();

    // Page 2 using keyset cursor must return id3
    const page2 = await resolveSectionFeed(portalDb, cmsDb, sectionKey, {
      limit: 2,
      cursor: page1?.nextCursor ?? null,
    });
    expect(page2?.articles.map((a) => a.articleId)).toEqual([id3]);
  });

  it("00-09 / 00-12: enforces server-clock breaking expiry and rejects invalid past expiry", async () => {
    const userId = randomUUID();
    const grantId = randomUUID();
    const sessionId = randomUUID();
    const articleId = randomUUID();
    const revisionId = randomUUID();

    await cmsDb.insert(users).values({
      id: userId,
      email: `brk-${userId.slice(0, 8)}@example.test`,
      name: "Breaking Admin",
      status: "active",
      accountTier: "admin",
    });
    await cmsDb.insert(roleGrants).values({
      id: grantId,
      userId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
      grantedByUserId: userId,
    });
    await cmsDb.insert(sessions).values({
      id: sessionId,
      userId,
      token: `tok-${sessionId}`,
      expiresAt: new Date(Date.now() + 3600_000),
      mfaVerifiedAt: new Date(),
      activeGrantId: grantId,
      activeRole: "admin",
    });
    await cmsDb.execute(sql`
      INSERT INTO private_core.articles (id, slug, owner_user_id, desk_scope_key)
      VALUES (${articleId}::uuid, ${`brk-${articleId.slice(0, 8)}`}, ${userId}::uuid, 'news')
    `);
    const content = makeDoc("Breaking body");
    await cmsDb.execute(sql`
      INSERT INTO private_core.article_revisions
        (id, article_id, revision_no, title, summary, seo_title, seo_description,
         content, content_hash, article_type, creator_user_id)
      VALUES
        (${revisionId}::uuid, ${articleId}::uuid, 1, 'Breaking', 'Summary',
         'Breaking', 'Summary', ${JSON.stringify(content)}::jsonb,
         ${sha256Hex(JSON.stringify(content))}, 'news', ${userId}::uuid)
    `);

    const now = new Date();
    const breakingSvc = createBreakingService({ db: cmsDb, now: () => now });
    const ctx = {
      actor: {
        id: userId,
        email: "brk@example.test",
        name: "Breaking Admin",
        status: "active" as const,
        accountTier: "admin" as const,
        switchEligible: false,
        homeGrantId: grantId,
        twoFactorEnabled: true,
        authzEpoch: 1,
      },
      session: {
        id: sessionId,
        userId,
        expiresAt: new Date(now.getTime() + 3600_000),
        absoluteExpiresAt: new Date(now.getTime() + 7200_000),
        lastActivityAt: now,
        mfaVerifiedAt: now,
        activeGrantId: grantId,
        activeRole: "admin" as const,
        authzEpoch: 1,
        revokedAt: null,
      },
      activeGrant: {
        id: grantId,
        userId,
        role: "admin" as const,
        scopeType: "org" as const,
        scopeKey: "org",
        revokedAt: null,
      },
      requestId: randomUUID(),
      now,
    };

    // Past expiry rejected
    await expect(
      breakingSvc.declareBreaking(ctx as never, articleId, {
        supersedesRevisionId: revisionId,
        reason: "Urgent breaking test",
        expiresAt: new Date(now.getTime() - 60_000),
      }),
    ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });

    // Future expiry accepted
    const expiry = new Date(now.getTime() + 300_000);
    await breakingSvc.declareBreaking(ctx as never, articleId, {
      supersedesRevisionId: revisionId,
      reason: "Urgent breaking test",
      expiresAt: expiry,
    });

    expect(await breakingSvc.isBreakingActive(articleId, now)).toBe(true);
    expect(
      await breakingSvc.isBreakingActive(
        articleId,
        new Date(expiry.getTime() + 1000),
      ),
    ).toBe(false);
  });
});
