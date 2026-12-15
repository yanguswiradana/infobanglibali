import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Pool } from "pg";
import {
  applyMigrationsToLatest,
  cmsSchema,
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
  assertNoCategoryHierarchyCycle,
  buildSafeHighlight,
  buildSealV3,
  createCaseManagementService,
  createLegalPagesService,
  createPublicComplaintIntake,
  getPublishedLegalPage,
  registerOneHopRedirect,
  resolvePublicRedirect,
  searchPublishedArticles,
  suggestSearchTerms,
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

describe("Batch 4 M08 & M09 (PORT-01..05, SEO-01..04)", () => {
  let migratorPool: Pool;
  let cmsPool: Pool;
  let portalPool: Pool;
  let cmsDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let portalDb: ReturnType<typeof drizzle<typeof cmsSchema>>;

  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    const portalUrl = process.env.PORTAL_READER_DATABASE_URL;
    if (!migratorUrl || !cmsUrl || !portalUrl) {
      throw new Error("Missing required database URLs in test environment");
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    cmsPool = new Pool({ connectionString: cmsUrl, max: 4 });
    portalPool = new Pool({ connectionString: portalUrl, max: 6 });

    await applyMigrationsToLatest(migratorPool, {
      workspaceRoot: WORKSPACE_ROOT,
    });

    cmsDb = drizzle(cmsPool, { schema: cmsSchema });
    portalDb = drizzle(portalPool, { schema: cmsSchema });
  });

  afterAll(async () => {
    await Promise.all([migratorPool?.end(), cmsPool?.end(), portalPool?.end()]);
  });

  async function createActor(role: "admin" | "staff") {
    const userId = randomUUID();
    const grantId = randomUUID();
    const sessionId = randomUUID();
    const now = new Date();
    await cmsDb.insert(users).values({
      id: userId,
      email: `${role}-${userId.slice(0, 8)}@example.test`,
      name: `${role} user`,
      status: "active",
      accountTier: role,
    });
    await cmsDb.insert(roleGrants).values({
      id: grantId,
      userId,
      role,
      scopeType: role === "admin" ? "org" : "desk",
      scopeKey: role === "admin" ? "org" : "news",
      grantedByUserId: userId,
    });
    await cmsDb.insert(sessions).values({
      id: sessionId,
      userId,
      token: `tok-${sessionId}`,
      expiresAt: new Date(now.getTime() + 3600_000),
      mfaVerifiedAt: now,
      activeGrantId: grantId,
      activeRole: role,
    });
    return {
      userId,
      ctx: {
        actor: {
          id: userId,
          email: `${role}@example.test`,
          name: `${role} user`,
          status: "active" as const,
          accountTier: role,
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
          activeRole: role,
          authzEpoch: 1,
          revokedAt: null,
        },
        activeGrant: {
          id: grantId,
          userId,
          role,
          scopeType: (role === "admin" ? "org" : "desk") as "org" | "desk",
          scopeKey: role === "admin" ? "org" : "news",
          revokedAt: null,
        },
        requestId: randomUUID(),
        now,
      },
    };
  }

  it("PORT-03: enforces independent approval, public reading, and withdrawal for legal pages", async () => {
    const admin1 = await createActor("admin");
    const admin2 = await createActor("admin");
    const staff = await createActor("staff");
    const svc = createLegalPagesService({ db: cmsDb });

    await expect(
      svc.createDraft(staff.ctx as never, {
        slug: "redaksi",
        title: "Redaksi",
        bodyBlocks: ["Susunan redaksi"],
      }),
    ).rejects.toMatchObject({ code: "LEGAL_FORBIDDEN" });

    const draft = (await svc.createDraft(admin1.ctx as never, {
      slug: "redaksi",
      title: "Susunan Redaksi Info Bangli Bali",
      bodyBlocks: ["Penanggung Jawab: Redaksi Sintetis"],
    })) as { id: string };

    await expect(
      svc.approveRevision(admin1.ctx as never, draft.id),
    ).rejects.toMatchObject({ code: "SELF_APPROVAL_FORBIDDEN" });

    await svc.approveRevision(admin2.ctx as never, draft.id);
    await svc.publishRevision(admin1.ctx as never, draft.id);

    const live = await getPublishedLegalPage(portalDb, "redaksi");
    expect(live?.title).toBe("Susunan Redaksi Info Bangli Bali");

    await svc.withdrawPage(admin1.ctx as never, "redaksi");
    const afterWithdraw = await getPublishedLegalPage(portalDb, "redaksi");
    expect(afterWithdraw).toBeNull();
  });

  it("PORT-04: isolates create-only complaint intake, enforces assignment/staff-draft ceilings, and restricts privacy requests to assigned Admin/Owner", async () => {
    const admin1 = await createActor("admin");
    const admin2 = await createActor("admin");
    const staff = await createActor("staff");

    // portal_reader must have zero access to private_core.public_complaints or submit_public_complaint
    await expect(
      portalDb.execute(
        sql`SELECT * FROM private_core.public_complaints LIMIT 1`,
      ),
    ).rejects.toThrow();

    const intake = createPublicComplaintIntake({ db: cmsDb });
    const clientKey = `client-${randomUUID()}`;

    // Unsafe attachment key rejected
    await expect(
      intake.submitComplaint(
        {
          category: "correction",
          reporterName: "Warga Bangli",
          reporterContact: "warga@example.test",
          summary: "Mohon koreksi ejaan nama desa pada berita.",
          attachmentQuarantineKey: "originals/secret.png",
        },
        clientKey,
      ),
    ).rejects.toMatchObject({ code: "INVALID_ATTACHMENT_KEY" });

    const receipt = await intake.submitComplaint(
      {
        category: "hak_jawab",
        reporterName: "Warga Kintamani",
        reporterContact: "kintamani@example.test",
        summary: "Permohonan hak jawab atas liputan wisata Batur.",
        attachmentQuarantineKey: "quarantine/safe-doc.pdf",
      },
      clientKey,
    );
    expect(receipt.referenceCode).toMatch(/^CMP-/);

    const rowRes = await cmsDb.execute(sql`
      SELECT id FROM private_core.public_complaints WHERE reference_code = ${receipt.referenceCode}
    `);
    const complaintId = String((rowRes.rows[0] as { id: string }).id);
    const cases = createCaseManagementService({ db: cmsDb });

    // Unassigned admin cannot read
    await expect(
      cases.readComplaint(admin1.ctx as never, complaintId),
    ).rejects.toMatchObject({ code: "CASE_NOT_ASSIGNED" });

    // Assign to staff
    await cases.assignComplaint(admin1.ctx as never, complaintId, staff.userId);
    const readByStaff = await cases.readComplaint(
      staff.ctx as never,
      complaintId,
    );
    expect(readByStaff.reference_code).toBe(receipt.referenceCode);

    // Staff can save draft, but cannot resolve or set legalHold
    await cases.updateComplaint(staff.ctx as never, complaintId, {
      draftResponse: "Draf tanggapan hak jawab.",
    });
    await expect(
      cases.updateComplaint(staff.ctx as never, complaintId, {
        status: "resolved",
        legalHold: true,
      }),
    ).rejects.toMatchObject({ code: "STAFF_DRAFT_ONLY" });

    // Reassign to admin2 and resolve
    await cases.assignComplaint(
      admin1.ctx as never,
      complaintId,
      admin2.userId,
    );
    const resolved = (await cases.updateComplaint(
      admin2.ctx as never,
      complaintId,
      {
        status: "resolved",
        legalHold: true,
      },
    )) as { status: string; legal_hold: boolean };
    expect(resolved.status).toBe("resolved");
    expect(resolved.legal_hold).toBe(true);

    // Separate private privacy-requests workflow
    await expect(
      cases.createPrivacyRequest(staff.ctx as never, {
        requestType: "erasure",
        subjectName: "Subjek",
        subjectContact: "subjek@example.test",
        details: "Permohonan penghapusan data kontak.",
      }),
    ).rejects.toMatchObject({ code: "PRIVACY_ROLE_FORBIDDEN" });

    const priv = (await cases.createPrivacyRequest(admin1.ctx as never, {
      requestType: "access",
      subjectName: "Subjek Uji",
      subjectContact: "subjek@example.test",
      details: "Permohonan akses data pribadi sesuai kebijakan.",
      assignedToUserId: admin2.userId,
    })) as { id: string };

    await expect(
      cases.handlePrivacyRequest(admin1.ctx as never, priv.id, {
        status: "approved",
      }),
    ).rejects.toMatchObject({ code: "PRIVACY_NOT_ASSIGNED" });

    const donePriv = (await cases.handlePrivacyRequest(
      admin2.ctx as never,
      priv.id,
      {
        status: "completed",
        resolutionNote: "Diselesaikan sesuai prosedur.",
      },
    )) as { status: string };
    expect(donePriv.status).toBe("completed");
  });

  it("SEO-01..04: enforces safe highlights, stale-index exclusion, one-hop redirects, SEC-12 cycles, and warm p95 <= 300ms", async () => {
    // Safe HTML-escaped highlights
    const safeHl = buildSafeHighlight(
      "<script>alert(1)</script> Danau Batur Kintamani",
      "Batur",
    );
    expect(safeHl).not.toContain("<script>");
    expect(safeHl).toContain("&lt;script&gt;");
    expect(safeHl).toContain("<mark>Batur</mark>");

    // SEC-12 one-hop redirects
    const p1 = `/lama-${randomUUID().slice(0, 8)}`;
    const p2 = `/baru-${randomUUID().slice(0, 8)}`;
    const p3 = `/lain-${randomUUID().slice(0, 8)}`;
    await registerOneHopRedirect(cmsDb, p1, p2);
    const redir = await resolvePublicRedirect(portalDb, p1);
    expect(redir).toEqual({ toPath: p2, statusCode: 301 });
    await expect(registerOneHopRedirect(cmsDb, p2, p3)).rejects.toMatchObject({
      code: "REDIRECT_CHAIN_OR_CYCLE",
    });
    await expect(
      registerOneHopRedirect(cmsDb, p1, "https://evil.example/phish"),
    ).rejects.toMatchObject({ code: "UNSAFE_REDIRECT" });

    // SEC-12 category hierarchy cycle rejection
    const catId = randomUUID();
    await expect(
      assertNoCategoryHierarchyCycle(cmsDb, catId, catId),
    ).rejects.toMatchObject({ code: "HIERARCHY_CYCLE_DETECTED" });

    // Seed 100 synthetic indexed published articles + 1 withdrawn stale-index entry
    const author = await createActor("staff");
    const prefix = randomUUID().slice(0, 8);
    const navDigest = "a".repeat(64);
    const withdrawnId = randomUUID();

    for (let i = 0; i < 101; i++) {
      const articleId = i === 100 ? withdrawnId : randomUUID();
      const revisionId = randomUUID();
      const slug = `b4-seo-${prefix}-${i}`;
      const region = i % 2 === 0 ? "kintamani" : "bangli";
      const title =
        i === 100
          ? `Berita Ditarik Kintamani ${prefix}`
          : `Pariwisata Danau Batur ${region} ${prefix} #${i}`;
      const summary = `Liputan sintesis Kecamatan ${region} Kabupaten Bangli Bali.`;
      const doc = makeDoc(`Konten lengkap ${title} di Kabupaten Bangli.`);
      const contentHash = sha256Hex(JSON.stringify(doc));
      const sealed = buildSealV3({
        contentHash,
        authors: [],
        contributors: [],
        schemaVersion: "cms-blocks/1",
        media: [],
        taxonomy: [],
      });

      await cmsDb.execute(sql`
        INSERT INTO private_core.articles (id, slug, owner_user_id, desk_scope_key)
        VALUES (${articleId}::uuid, ${slug}, ${author.userId}::uuid, 'news')
      `);
      await cmsDb.execute(sql`
        INSERT INTO private_core.article_revisions
          (id, article_id, revision_no, title, summary, seo_title, seo_description,
           content, content_hash, article_type, creator_user_id)
        VALUES
          (${revisionId}::uuid, ${articleId}::uuid, 1, ${title}, ${summary},
           ${title}, ${summary}, ${JSON.stringify(doc)}::jsonb,
           ${contentHash}, 'news', ${author.userId}::uuid)
      `);
      await cmsDb.execute(sql`
        UPDATE private_core.article_revisions
           SET integrity_version = 'v3',
               sealed_at = now(),
               sealed_digest = ${sealed.sealedDigest},
               attribution_manifest = '{"authors":[],"contributors":[]}'::jsonb,
               media_manifest = '[]'::jsonb,
               taxonomy_manifest = '[]'::jsonb
         WHERE id = ${revisionId}::uuid
      `);

      const canonicalJson = canonicalPublicPayloadJson({
        articleId,
        revisionId,
        revisionNo: 1,
        sealedDigest: sealed.sealedDigest,
        title,
        summary,
        seoTitle: title,
        seoDescription: summary,
        slug,
        content: doc,
        articleType: "news",
        authors: [{ name: "Reporter", slug: "reporter", position: "Reporter" }],
        riskFlags: [],
        embargoAt: null,
        media: [],
        taxonomy: {
          categories: [{ term: "Berita", slug: "berita", primary: true }],
          regions: [{ term: region, slug: region, primary: true }],
          tags: [],
        },
        section: "berita",
        sectionVersion: 1,
        navigationDigest: navDigest,
      });

      await cmsDb.insert(publishedArticles).values({
        articleId,
        revisionId,
        revisionNo: 1,
        sealedDigest: sealed.sealedDigest,
        payloadDigest: sha256Hex(canonicalJson),
        payloadPolicyVersion: "m07-policy/1",
        payloadCanonical: canonicalJson,
        payload: JSON.parse(canonicalJson),
        publishedAt: new Date(Date.now() - i * 1000),
        withdrawnAt: i === 100 ? new Date() : null,
      });

      await cmsDb.execute(sql`
        INSERT INTO public_read.search_articles_index
          (article_id, slug, title, summary, body_text, category_slug, region_slug, published_at)
        VALUES
          (${articleId}::uuid, ${slug}, ${title}, ${summary},
           ${`Konten lengkap ${title}`}, 'berita', ${region}, ${new Date(Date.now() - i * 1000)}::timestamptz)
      `);
    }

    // Stale-index exclusion: withdrawn article must NOT appear in search or suggest
    const searchRes = await searchPublishedArticles(
      portalDb,
      { q: `Ditarik ${prefix}` },
      `bench-${randomUUID()}`,
    );
    expect(searchRes.items.length).toBe(0);

    const suggestRes = await suggestSearchTerms(
      portalDb,
      `Ditarik ${prefix}`,
      `sug-${randomUUID()}`,
    );
    expect(suggestRes.length).toBe(0);

    // Warm p95 <= 300ms benchmark (50 requests, 5 concurrent clients)
    await searchPublishedArticles(portalDb, { q: `Batur ${prefix}` }, "warmup");
    const latencies: number[] = [];
    for (let batch = 0; batch < 10; batch++) {
      const resBatch = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          searchPublishedArticles(
            portalDb,
            {
              q: `Batur ${prefix}`,
              regionSlug: "kintamani",
              page: 1,
              limit: 10,
            },
            `bench-c-${batch}-${idx}`,
          ),
        ),
      );
      for (const r of resBatch) latencies.push(r.latencyMs);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
    expect(p95).toBeLessThanOrEqual(300);
  });
});
