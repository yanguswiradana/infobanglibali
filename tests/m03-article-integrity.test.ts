import { createHash, createHmac, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  applyM03ArticleMigration,
  applyM03IntegrityMigration,
  applyM04ApprovalMigration,
  applyM04AssignmentsReviewsMigration,
  applyM04PublicationMigration,
  applyM04SchedulesFreezeMigration,
  applyM04SealMigration,
  applyM05MediaMigration,
  applyM06ClassificationMigration,
  applyM06SealMigration,
  applyM06TaxonomyMigration,
  createServerDatabasePool,
  editorialProfiles,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  createCmsAuth,
  createM01AuthService,
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import { canonicalSnapshotJson } from "../packages/domain/src/articles.js";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function generateBase32Secret(byteLength = 20): string {
  const bytes = randomBytes(byteLength);
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(input: string): Buffer {
  const clean = input.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) throw new Error(`Invalid base32 char: ${char}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpCode(
  secretInput: string,
  timestampMs = Date.now(),
): string {
  const key = secretInput.startsWith("base32:")
    ? decodeBase32(secretInput.slice(7))
    : Buffer.from(secretInput, "utf8");
  const counter = Math.floor(timestampMs / 1000 / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
}

function extractCookiePair(
  setCookieHeaders: string[],
  name: string,
): string | null {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(";")[0]?.trim() ?? "";
    if (firstPart.startsWith(`${name}=`)) {
      return firstPart;
    }
  }
  return null;
}

function mergeCookieHeader(existing: string, additions: string[]): string {
  const map = new Map<string, string>();
  for (const chunk of existing.split(";")) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) map.set(trimmed.slice(0, eqIdx), trimmed.slice(eqIdx + 1));
  }
  for (const setCookie of additions) {
    const first = setCookie.split(";")[0]?.trim() ?? "";
    const eqIdx = first.indexOf("=");
    if (eqIdx > 0) map.set(first.slice(0, eqIdx), first.slice(eqIdx + 1));
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function capturePgError(
  run: () => Promise<unknown>,
): Promise<{ code?: string } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return error as { code?: string };
  }
}

const CMS_ORIGIN = "http://127.0.0.1:3002";

let migratorPool: Pool;
let cmsPool: Pool;
let db: CmsDatabase;
let auth: CmsAuth;
let authService: M01AuthService;

const testSecret = randomBytes(32).toString("hex");

async function signInWithMfa(
  email: string,
  password: string,
  totpSecret: string,
): Promise<{ cookie: string; userId: string }> {
  const signInRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
    }),
  );
  expect(signInRes.status).toBe(200);
  const cookies1 = mergeCookieHeader("", signInRes.headers.getSetCookie());
  const verifyRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: cookies1,
      },
      body: JSON.stringify({
        code: generateTotpCode(totpSecret),
        trustDevice: false,
      }),
    }),
  );
  expect(verifyRes.status).toBe(200);
  const session = extractCookiePair(
    verifyRes.headers.getSetCookie(),
    "better-auth.session_token",
  );
  expect(session).toBeTruthy();
  const me = (await verifyRes.json()) as { user: { id: string } };
  return { cookie: session!, userId: me.user.id };
}

async function sessionContext(cookie: string): Promise<AuthenticatedContext> {
  return authService.requireAuthenticatedSession(
    new Headers({ cookie }),
    `req-${randomBytes(4).toString("hex")}`,
  );
}

const docV1 = (text: string) => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

async function resetM03Tables() {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    await client.query(`
      TRUNCATE TABLE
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
      RESTART IDENTITY CASCADE
    `);
    await client.query("RESET ROLE");
    await client.query("SET ROLE audit_owner");
    await client.query("TRUNCATE TABLE audit.audit_events RESTART IDENTITY");
    await client.query("RESET ROLE");
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

let adminCtx: AuthenticatedContext;
let ownerUserId: string;

describe("M03 integrity hardening at the database boundary", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M03 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });

    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    // Second application proves the hardening migration is idempotent.
    await applyM03IntegrityMigration(migratorPool);
    await resetM03Tables();
    // M04-00 seals every revision in the service creation transaction; 005
    // must follow the 003/004 reset so the seal triggers are active.
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    // Wave 1: apply the full chain so this suite is order-independent.
    await applyM04AssignmentsReviewsMigration(migratorPool);
    await applyM04ApprovalMigration(migratorPool);
    await applyM04SchedulesFreezeMigration(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    // Batch 2: the service serializes v3 manifest columns on every
    // revision insert, so 011-014 must precede any service call.
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);

    const pair = createServerDatabasePool(cmsUrl);
    db = pair.db;
    cmsPool = pair.pool;
    auth = createCmsAuth({
      db,
      secret: testSecret,
      baseURL: CMS_ORIGIN,
      trustedOrigins: [CMS_ORIGIN],
      secureCookies: false,
      enableNextCookies: false,
      clock: () => new Date(),
    });
    authService = createM01AuthService({
      db,
      auth,
      secret: testSecret,
      secureCookies: false,
    });

    const ownerSecret = generateBase32Secret();
    const owner = await authService.bootstrapOwner({
      email: "owner@infobanglibali.test",
      name: "Wayan Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["OWNR-1"],
    });
    ownerUserId = owner.userId;
    const adminSecret = generateBase32Secret();
    await authService.provisionFirstAdmin({
      ownerUserId: owner.userId,
      email: "admin1@infobanglibali.test",
      name: "Made Admin",
      password: "Admin1StrongPassword!99",
      totpSecret: adminSecret,
      backupCodes: ["ADMN-1"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    const adminAuth = await signInWithMfa(
      "admin1@infobanglibali.test",
      "Admin1StrongPassword!99",
      adminSecret,
    );
    adminCtx = await sessionContext(adminAuth.cookie);
  }, 120_000);

  afterAll(async () => {
    await resetM03Tables().catch(() => undefined);
    await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
  });

  it("keeps create and save flows green end-to-end", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "integrity-happy-path",
      deskScopeKey: "desk:bangli",
      title: "Happy path",
    });
    expect(created.workingRevisionNo).toBe(1);

    const saved = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Revisi kedua."),
      metadata: { title: "Happy path v2" },
    });
    expect(saved.noop).toBe(false);
    expect(saved.revisionNo).toBe(2);

    const revision = await authService.getRevision(adminCtx, created.id, 2);
    expect(revision.baseRevisionId).toBe(created.workingRevisionId);
    expect(revision.contributorUserIds).toContain(adminCtx.actor.id);
    expect(revision.authors).toHaveLength(1);

    const current = await authService.getArticle(adminCtx, created.id);
    expect(current.workingRevisionNo).toBe(2);
  });

  it("rejects late attribution inserts into a superseded revision", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "integrity-late-attribution",
      deskScopeKey: "desk:bangli",
      title: "Late attribution",
    });
    const revision1Id = created.workingRevisionId!;
    await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: revision1Id,
      content: docV1("Supersedes revision 1."),
      metadata: { title: "Late attribution v2" },
    });

    const [ownerProfile] = await db
      .insert(editorialProfiles)
      .values({
        userId: ownerUserId,
        publicName: "Wayan Owner",
        slug: "wayan-owner",
      })
      .returning({ id: editorialProfiles.id });
    expect(ownerProfile).toBeTruthy();

    const lateContributor = await capturePgError(() =>
      cmsPool.query(
        "INSERT INTO private_core.revision_contributors (revision_id, user_id) VALUES ($1, $2)",
        [revision1Id, ownerUserId],
      ),
    );
    expect(lateContributor?.code).toBe("23514");

    const lateAuthor = await capturePgError(() =>
      cmsPool.query(
        "INSERT INTO private_core.revision_authors (revision_id, profile_id, author_order) VALUES ($1, $2, $3)",
        [revision1Id, ownerProfile!.id, 7],
      ),
    );
    expect(lateAuthor?.code).toBe("23514");
  }, 120_000);

  it("rejects cross-article base lineage at the database", async () => {
    const first = await authService.createArticle(adminCtx, {
      slug: "integrity-ancestry-a",
      deskScopeKey: "desk:bangli",
      title: "Ancestry A",
    });
    const second = await authService.createArticle(adminCtx, {
      slug: "integrity-ancestry-b",
      deskScopeKey: "desk:bangli",
      title: "Ancestry B",
    });

    const crossArticle = await capturePgError(() =>
      cmsPool.query(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, base_revision_id, content, title, content_hash, creator_user_id)
         VALUES ($1, 2, $2, '{"version":1,"blocks":[]}'::jsonb, 'Cross base', 'hash-cross', $3)`,
        [first.id, second.workingRevisionId, adminCtx.actor.id],
      ),
    );
    expect(crossArticle?.code).toBe("23514");

    const sameBaseContent = docV1("Same base body.");
    const sameBaseHash = createHash("sha256")
      .update(
        canonicalSnapshotJson({
          content: sameBaseContent,
          title: "Same base",
          summary: "",
          seoTitle: "",
          seoDescription: "",
          articleType: "news",
          riskFlags: [],
          embargoAt: null,
        } as Parameters<typeof canonicalSnapshotJson>[0]),
      )
      .digest("hex");

    const sameArticle = await capturePgError(() =>
      cmsPool.query(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, base_revision_id, content, title, content_hash, creator_user_id)
         VALUES ($1, 2, $2, $5::jsonb, 'Same base', $4, $3)`,
        [
          first.id,
          first.workingRevisionId,
          adminCtx.actor.id,
          sameBaseHash,
          JSON.stringify(sameBaseContent),
        ],
      ),
    );
    expect(sameArticle).toBeNull();

    // M04-00 §2: revision_no = 1 <=> base_revision_id IS NULL, so a later
    // revision without a base is now rejected (was allowed under 004).
    const nullBase = await capturePgError(() =>
      cmsPool.query(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, base_revision_id, content, title, content_hash, creator_user_id)
         VALUES ($1, 3, NULL, '{"version":1,"blocks":[]}'::jsonb, 'Null base', 'hash-null', $2)`,
        [first.id, adminCtx.actor.id],
      ),
    );
    expect(nullBase?.code).toBe("23514");
  }, 120_000);

  it("re-applies 005 idempotently and installs exactly one seal guard", async () => {
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });

    const triggers = await migratorPool.query<{ tgname: string }>(`
      SELECT t.tgname
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'private_core' AND NOT t.tgisinternal
        AND t.tgname IN (
          'article_revisions_seal_insert_trg',
          'revision_contributors_sealed_trg',
          'revision_authors_sealed_trg'
        )
      ORDER BY t.tgname
    `);
    expect(triggers.rows.map((row) => row.tgname)).toEqual([
      "article_revisions_seal_insert_trg",
      "revision_authors_sealed_trg",
      "revision_contributors_sealed_trg",
    ]);

    const functions = await migratorPool.query<{ proname: string }>(`
      SELECT p.proname
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'private_core'
        AND p.proname IN ('enforce_attribution_seal', 'enforce_revision_ancestry')
      ORDER BY p.proname
    `);
    expect(functions.rows.map((row) => row.proname)).toEqual([
      "enforce_attribution_seal",
      "enforce_revision_ancestry",
    ]);
  }, 120_000);
});
