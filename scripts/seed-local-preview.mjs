import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Pool } from "pg";
import {
  cmsSchema,
  roleGrants,
  sessions,
  users,
} from "../packages/db/dist/server.js";
import {
  createM01AuthService,
  createTaxonomyService,
  createWorkflowPublicPublicationService,
  recordArticleApproval,
} from "../packages/auth/dist/server.js";

const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
if (!cmsUrl) {
  throw new Error("CMS_RUNTIME_DATABASE_URL is required.");
}

const cmsPool = new Pool({ connectionString: cmsUrl });
const cmsDb = drizzle(cmsPool, { schema: cmsSchema });

const authService = createM01AuthService({
  db: cmsDb,
  secret: "local-preview-seed-secret-at-least-32-chars",
});
const taxonomy = createTaxonomyService({ db: cmsDb });
const delivery = createWorkflowPublicPublicationService({ db: cmsDb });

async function makeAdminCtx(tag) {
  const userId = randomUUID();
  const grantId = randomUUID();
  const sessionId = randomUUID();
  const now = new Date();
  const suffix = userId.slice(0, 6);
  await cmsDb.insert(users).values({
    id: userId,
    email: `preview-${tag}-${suffix}@infobanglibali.test`,
    name: `Redaksi ${tag} ${suffix}`,
    status: "active",
    accountTier: "admin",
    twoFactorEnabled: true,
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
    token: `tok-seed-${sessionId}`,
    expiresAt: new Date(now.getTime() + 3600_000),
    mfaVerifiedAt: now,
    activeGrantId: grantId,
    activeRole: "admin",
  });
  return {
    requestId: `seed-${randomUUID()}`,
    now,
    actor: {
      id: userId,
      email: `preview-${tag}@infobanglibali.test`,
      name: `Redaksi ${tag}`,
      status: "active",
      accountTier: "admin",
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
      activeRole: "admin",
      authzEpoch: 1,
      revokedAt: null,
    },
    activeGrant: {
      id: grantId,
      userId,
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
      status: "active",
      expiresAt: null,
      revokedAt: null,
    },
  };
}

const legalPages = [
  [
    "tentang-kami",
    "Tentang Kami",
    [
      "Info Bangli Bali adalah portal berita lokal Kabupaten Bangli dan Bali yang menyajikan jurnalisme terverifikasi.",
    ],
  ],
  [
    "redaksi",
    "Susunan Redaksi",
    [
      "Redaksi Info Bangli Bali dikelola oleh tim editorial independen sesuai kode etik jurnalistik.",
    ],
  ],
  [
    "pedoman-media-siber",
    "Pedoman Media Siber",
    [
      "Seluruh pemberitaan mematuhi Pedoman Pemberitaan Media Siber Dewan Pers, termasuk mekanisme hak jawab dan koreksi.",
    ],
  ],
  [
    "privasi",
    "Kebijakan Privasi",
    [
      "Analitik halaman hanya dicatat setelah persetujuan pengguna, dan permintaan privasi diproses oleh admin berwenang.",
    ],
  ],
];

const demoStories = [
  {
    slug: "pagi-yang-tenang-di-jalur-kebun-kintamani",
    title: "Pagi yang tenang di jalur kebun Kintamani",
    summary:
      "Catatan lapangan tentang warga yang menata jalur jalan kaki di sekitar kebun kopi kaldera.",
    catSlug: "lingkungan",
    catName: "Lingkungan",
    regSlug: "kintamani",
    regName: "Kintamani",
    adminCode: "ID-51.06.04",
  },
  {
    slug: "ruang-baca-warga-bangli-akhir-pekan",
    title: "Ruang baca warga membuka meja cerita akhir pekan",
    summary:
      "Komunitas literasi di jantung Kota Bangli mengajak pelajar dan warga berdiskusi sejarah lokal.",
    catSlug: "komunitas",
    catName: "Komunitas",
    regSlug: "bangli",
    regName: "Bangli",
    adminCode: "ID-51.06.02",
  },
  {
    slug: "dari-pasar-pagi-susut-menuju-dapur-keluarga",
    title: "Dari pasar pagi, sayur lokal menuju dapur keluarga",
    summary:
      "Pedagang dan petani di Susut menjaga rantai pasok pangan segar sejak sebelum matahari terbit.",
    catSlug: "ekonomi",
    catName: "Ekonomi",
    regSlug: "susut",
    regName: "Susut",
    adminCode: "ID-51.06.01",
  },
  {
    slug: "menjaga-aliran-air-di-tepi-sawah-tembuku",
    title: "Menjaga aliran air di tepi sawah Tembuku",
    summary:
      "Krama subak di Tembuku bergotong royong merawat saluran irigasi jelang musim tanam.",
    catSlug: "lingkungan",
    catName: "Lingkungan",
    regSlug: "tembuku",
    regName: "Tembuku",
    adminCode: "ID-51.06.03",
  },
  {
    slug: "panggung-sore-memberi-tempat-suara-muda-bangli",
    title: "Panggung sore memberi tempat bagi suara muda",
    summary:
      "Seniman dan pelajar Bangli menggelar pertunjukan akustik serta pembacaan puisi di ruang terbuka.",
    catSlug: "budaya",
    catName: "Budaya",
    regSlug: "bangli",
    regName: "Bangli",
    adminCode: "ID-51.06.02",
  },
  {
    slug: "mengenal-perjalanan-kopi-arabika-kintamani",
    title: "Mengenal perjalanan kopi dari kebun ke cangkir",
    summary:
      "Petani muda Kintamani merawat proses pascapanen untuk menjaga cita rasa khas dataran tinggi.",
    catSlug: "ekonomi",
    catName: "Ekonomi",
    regSlug: "kintamani",
    regName: "Kintamani",
    adminCode: "ID-51.06.04",
  },
];

async function ensureCategory(ctx, slug, name) {
  const existing = await cmsDb.execute(
    sql`SELECT id FROM private_core.categories WHERE slug = ${slug} LIMIT 1`,
  );
  if (existing.rows.length > 0) return existing.rows[0].id;
  const parent = await cmsDb.execute(
    sql`SELECT id FROM private_core.categories WHERE slug = 'berita-bangli-root' LIMIT 1`,
  );
  let parentId = parent.rows[0]?.id;
  if (!parentId) {
    const root = await taxonomy.createCategory(ctx, {
      slug: "berita-bangli-root",
      name: "Berita Bangli",
    });
    parentId = root.id;
  }
  const term = await taxonomy.createCategory(ctx, { slug, name, parentId });
  return term.id;
}

async function ensureRegion(ctx, slug, name, adminCode) {
  const existing = await cmsDb.execute(
    sql`SELECT id FROM private_core.regions WHERE slug = ${slug} LIMIT 1`,
  );
  if (existing.rows.length > 0) return existing.rows[0].id;
  const term = await taxonomy.createRegion(ctx, { slug, name, adminCode });
  return term.id;
}

try {
  for (const [slug, title, blocks] of legalPages) {
    await cmsDb.execute(
      sql`INSERT INTO private_core.emergency_controls (scope_key, frozen) VALUES ('org', false) ON CONFLICT (scope_key) DO UPDATE SET frozen = false, updated_at = now()`,
    );
    await cmsDb.execute(
      sql`UPDATE private_core.emergency_controls SET frozen = false, updated_at = now() WHERE frozen = true`,
    );

    await cmsPool.query(
      `INSERT INTO public_read.published_legal_pages
         (slug, page_id, version, title, body_blocks, effective_at)
       VALUES ($1, $2, 1, $3, $4::jsonb, now())
       ON CONFLICT (slug) DO UPDATE SET
         title = EXCLUDED.title,
         body_blocks = EXCLUDED.body_blocks,
         withdrawn_at = NULL`,
      [slug, randomUUID(), title, JSON.stringify(blocks)],
    );
  }

  await cmsDb.execute(
    sql`INSERT INTO private_core.emergency_controls (scope_key, frozen) VALUES ('org', false) ON CONFLICT (scope_key) DO UPDATE SET frozen = false, updated_at = now()`,
  );
  await cmsDb.execute(
    sql`UPDATE private_core.emergency_controls SET frozen = false, updated_at = now() WHERE frozen = true`,
  );

  await cmsPool.query(
    `INSERT INTO public_read.homepage_sections
       (section_key, title, query_spec, manual_picks, version)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, 1)
     ON CONFLICT (section_key) DO NOTHING`,
    [
      "berita-utama",
      "Untuk dibaca pelan",
      JSON.stringify({ limit: 6 }),
      JSON.stringify([]),
    ],
  );

  const authorCtx = await makeAdminCtx("author");
  const approverCtx = await makeAdminCtx("approver");
  const publishedIds = [];

  for (const story of demoStories) {
    const existing = await cmsDb.execute(
      sql`SELECT id, version, working_revision_id FROM private_core.articles WHERE slug = ${story.slug} LIMIT 1`,
    );
    const catId = await ensureCategory(authorCtx, story.catSlug, story.catName);
    const regId = await ensureRegion(
      authorCtx,
      story.regSlug,
      story.regName,
      story.adminCode,
    );
    if (existing.rows.length > 0) {
      const existingId = existing.rows[0].id;
      const pubCheck = await cmsDb.execute(
        sql`SELECT article_id FROM public_read.published_articles WHERE article_id = ${existingId}::uuid AND withdrawn_at IS NULL LIMIT 1`,
      );
      if (pubCheck.rows.length > 0) {
        publishedIds.push(existingId);
        continue;
      }
      const latestRev = await cmsDb.execute(
        sql`SELECT id, revision_no FROM private_core.article_revisions WHERE article_id = ${existingId}::uuid ORDER BY revision_no DESC LIMIT 1`,
      );
      let revId = latestRev.rows[0].id;
      if (Number(latestRev.rows[0].revision_no) === 1) {
        const saved = await authService.saveRevision(authorCtx, existingId, {
          expectedVersion: Number(existing.rows[0].version),
          baseRevisionId: revId,
          content: {
            version: 1,
            blocks: [
              {
                type: "paragraph",
                text: [{ text: story.summary, marks: [] }],
              },
              {
                type: "paragraph",
                text: [
                  {
                    text: `Laporan sintetis dari wilayah ${story.regName} untuk pratinjau editorial lokal Info Bangli Bali.`,
                    marks: [],
                  },
                ],
              },
            ],
          },
          metadata: {
            title: story.title,
            summary: story.summary,
          },
          references: {
            media: [],
            taxonomy: {
              categories: [{ termId: catId, isPrimary: true }],
              regions: [{ termId: regId, isPrimary: true }],
              tags: [],
            },
          },
        });
        revId = saved.id;
      }
      await cmsDb.execute(
        sql`UPDATE private_core.revision_workflow SET review_state = 'in_review' WHERE revision_id = ${revId}::uuid`,
      );
      try {
        await recordArticleApproval({
          db: cmsDb,
          ctx: approverCtx,
          articleId: existingId,
          revisionId: revId,
        });
      } catch (err) {
        if (err?.code !== "APPROVALS_COMPLETE") throw err;
      }
      await delivery.publishArticleToPublic(
        {
          userId: authorCtx.actor.id,
          grantId: authorCtx.activeGrant.id,
          role: "admin",
          requestId: authorCtx.requestId,
        },
        existingId,
        {
          revisionId: revId,
          idempotencyKey: `seed-${story.slug}-${revId}`,
          section: "berita-utama",
        },
      );
      publishedIds.push(existingId);
      continue;
    }
    const created = await authService.createArticle(authorCtx, {
      slug: story.slug,
      deskScopeKey: "desk:bangli",
      title: story.title,
    });
    const saved = await authService.saveRevision(authorCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: {
        version: 1,
        blocks: [
          {
            type: "paragraph",
            text: [{ text: story.summary, marks: [] }],
          },
          {
            type: "paragraph",
            text: [
              {
                text: `Laporan sintetis dari wilayah ${story.regName} untuk pratinjau editorial lokal Info Bangli Bali.`,
                marks: [],
              },
            ],
          },
        ],
      },
      metadata: {
        title: story.title,
        summary: story.summary,
      },
      references: {
        media: [],
        taxonomy: {
          categories: [{ termId: catId, isPrimary: true }],
          regions: [{ termId: regId, isPrimary: true }],
          tags: [],
        },
      },
    });
    await cmsDb.execute(
      sql`UPDATE private_core.revision_workflow SET review_state = 'in_review' WHERE revision_id = ${saved.id}::uuid`,
    );
    await recordArticleApproval({
      db: cmsDb,
      ctx: approverCtx,
      articleId: created.id,
      revisionId: saved.id,
    });
    await delivery.publishArticleToPublic(
      {
        userId: authorCtx.actor.id,
        grantId: authorCtx.activeGrant.id,
        role: "admin",
        requestId: authorCtx.requestId,
      },
      created.id,
      {
        revisionId: saved.id,
        idempotencyKey: `seed-${story.slug}-${saved.id}`,
        section: "berita-utama",
      },
    );
    publishedIds.push(created.id);
  }

  await cmsDb.execute(
    sql`INSERT INTO private_core.emergency_controls (scope_key, frozen) VALUES ('org', false) ON CONFLICT (scope_key) DO UPDATE SET frozen = false, updated_at = now()`,
  );
  await cmsDb.execute(
    sql`UPDATE private_core.emergency_controls SET frozen = false, updated_at = now() WHERE frozen = true`,
  );

  await cmsPool.query(
    `INSERT INTO public_read.homepage_sections
       (section_key, title, query_spec, manual_picks, version)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, 1)
     ON CONFLICT (section_key) DO UPDATE SET
       title = EXCLUDED.title,
       manual_picks = EXCLUDED.manual_picks`,
    [
      "berita-utama",
      "Untuk dibaca pelan",
      JSON.stringify({ limit: 6 }),
      JSON.stringify(publishedIds),
    ],
  );

  console.log(
    `Seeded local legal pages and ${publishedIds.length} verified preview article(s).`,
  );
} finally {
  await cmsPool.end();
}
