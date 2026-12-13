import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
  articleRevisions,
  articles,
  auditEvents,
  createServerDatabasePool,
  editorialProfiles,
  revisionContributors,
  users,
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

/**
 * M03 revision-integrity tests (Gate A item 2).
 *
 * Stored revisions are immutable at the database layer: BEFORE UPDATE/DELETE
 * triggers reject every attempt, so a persisted row cannot be mutated in place
 * by a test. The verification logic is therefore exercised directly through
 * verifyArticleRevisionIntegrity (pure: it re-derives the canonical hash and
 * re-validates the document) for the mismatch/version/shape cases, and through
 * the service for the happy path. A tampered-row integration case is still
 * possible via INSERT (not covered by the immutability trigger), which proves
 * the read path fails closed and records a durable denied audit entry.
 */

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

const CMS_ORIGIN = "http://127.0.0.1:3002";

let migratorPool: Pool;
let cmsPool: Pool;
let portalPool: Pool;
let workerPool: Pool;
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

async function enrollStaffViaInvitation(input: {
  ownerCookie: string;
  email: string;
  name: string;
  password: string;
}): Promise<{ cookie: string; userId: string; totpSecret: string }> {
  const ownerCtx = await authService.requireAuthenticatedSession(
    new Headers({ cookie: input.ownerCookie }),
    `req-inv-${randomBytes(4).toString("hex")}`,
  );
  const inv = await authService.createInvitation(ownerCtx, {
    email: input.email,
    name: input.name,
    accountTier: "staff",
    switchEligible: false,
    grants: [{ role: "staff", scopeType: "desk", scopeKey: "desk:bangli" }],
    homeGrantIndex: 0,
    expiresInHours: 72,
  });
  if (inv.approvalRequired || !("token" in inv) || !inv.token) {
    throw new Error("staff invitation was not direct-issue");
  }
  const acc = await authService.acceptInvitation({
    token: inv.token,
    password: input.password,
    requestId: `req-acc-${randomBytes(4).toString("hex")}`,
  });
  const signInRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email: acc.email, password: input.password }),
    }),
  );
  expect(signInRes.status).toBe(200);
  const preCookie = extractCookiePair(
    signInRes.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  const enableRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/enable`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: preCookie,
      },
      body: JSON.stringify({ password: input.password }),
    }),
  );
  expect(enableRes.status).toBe(200);
  const { totpURI } = (await enableRes.json()) as { totpURI: string };
  const totpSecret = `base32:${new URL(totpURI).searchParams.get("secret")}`;
  const verifyRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: preCookie,
      },
      body: JSON.stringify({
        code: generateTotpCode(totpSecret),
        trustDevice: false,
      }),
    }),
  );
  expect(verifyRes.status).toBe(200);
  const cookie = extractCookiePair(
    verifyRes.headers.getSetCookie(),
    "better-auth.session_token",
  )!;
  return { cookie, userId: acc.userId, totpSecret };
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

const integrityMetadata = {
  title: "Integritas",
  summary: "Ringkasan",
  seoTitle: "",
  seoDescription: "",
  articleType: "news" as const,
  riskFlags: ["legal"],
  embargoAt: null,
};

function signedRevisionRow(
  content: unknown,
  metadata: typeof integrityMetadata = integrityMetadata,
) {
  const snapshot = { content, ...metadata };
  const contentHash = createHash("sha256")
    .update(
      canonicalSnapshotJson(
        snapshot as Parameters<typeof canonicalSnapshotJson>[0],
      ),
    )
    .digest("hex");
  return { schemaVersion: "cms-blocks/1", ...snapshot, contentHash };
}

async function profileIdFor(userId: string): Promise<string> {
  const [row] = await db
    .select({ id: editorialProfiles.id })
    .from(editorialProfiles)
    .where(eq(editorialProfiles.userId, userId))
    .limit(1);
  expect(row).toBeTruthy();
  return row!.id;
}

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

let ownerCtx: AuthenticatedContext;
let ownerCookie: string;
let adminCtx: AuthenticatedContext;
let staffCtx: AuthenticatedContext;
let staffUserId: string;
let strangerProfileId: string;

describe("M03 article service against disposable PostgreSQL", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    const portalUrl = process.env.PORTAL_READER_DATABASE_URL;
    const workerUrl = process.env.WORKER_PUBLISHER_DATABASE_URL;
    if (!migratorUrl || !cmsUrl || !portalUrl || !workerUrl) {
      throw new Error(
        "Run M03 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    portalPool = new Pool({ connectionString: portalUrl, max: 1 });
    workerPool = new Pool({ connectionString: workerUrl, max: 1 });

    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    // M04-00: the service now seals every revision in the creation
    // transaction, so 005 must follow 003/004. Clear rows first so the
    // pre-migration integrity gate verifies an empty legacy set.
    await resetM03Tables();
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    // Wave 1: the service and HTTP layers assume the full chain
    // (assignments seam, worker grants); apply 006-009 so this suite is
    // order-independent on a fresh database.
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
    const ownerAuth = await signInWithMfa(
      "owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    ownerCookie = ownerAuth.cookie;
    ownerCtx = await sessionContext(ownerAuth.cookie);
    const adminAuth = await signInWithMfa(
      "admin1@infobanglibali.test",
      "Admin1StrongPassword!99",
      adminSecret,
    );
    adminCtx = await sessionContext(adminAuth.cookie);
    const staff = await enrollStaffViaInvitation({
      ownerCookie,
      email: "maya.staff@infobanglibali.test",
      name: "Maya Staff",
      password: "MayaStaffPass!2026",
    });
    staffUserId = staff.userId;
    staffCtx = await sessionContext(staff.cookie);
    const stranger = await enrollStaffViaInvitation({
      ownerCookie,
      email: "stranger.staff@infobanglibali.test",
      name: "Stranger Staff",
      password: "StrangerPass!2026",
    });
    const [strangerProfile] = await db
      .insert(editorialProfiles)
      .values({
        userId: stranger.userId,
        publicName: "Stranger Staff",
        slug: "stranger-staff",
      })
      .returning({ id: editorialProfiles.id });
    expect(strangerProfile).toBeTruthy();
    strangerProfileId = strangerProfile!.id;
  }, 120_000);

  afterAll(async () => {
    await resetM03Tables().catch(() => undefined);
    await Promise.allSettled([
      migratorPool?.end(),
      cmsPool?.end(),
      portalPool?.end(),
      workerPool?.end(),
    ]);
  });

  it("creates articles with immutable revision 1 and contributor lineage", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "berita-bangli-1",
      deskScopeKey: "desk:bangli",
      title: "Berita Bangli",
      summary: "Ringkasan",
    });
    expect(created.workingRevisionNo).toBe(1);
    expect(created.version).toBe(1);

    const fetched = await authService.getArticle(adminCtx, created.id);
    expect(fetched.slug).toBe("berita-bangli-1");
    expect(fetched.workingRevisionNo).toBe(1);
    expect(fetched.publicationState).toBe("draft");

    const rev = await authService.getRevision(adminCtx, created.id, 1);
    expect(rev.contentHash).toHaveLength(64);
    expect(rev.creatorUserId).toBe(adminCtx.actor.id);
    expect(rev.contributorUserIds).toContain(adminCtx.actor.id);
    expect(rev.authors).toHaveLength(1);

    const listed = await authService.listArticles(adminCtx, {
      limit: 20,
      scope: "all",
    });
    expect(listed.items.map((item) => item.slug)).toContain("berita-bangli-1");
    expect(listed.nextCursor).toBeNull();
  });

  it("denies owner content access and owner mutation", async () => {
    const created = await authService.createArticle(staffCtx, {
      slug: "staff-draft-1",
      deskScopeKey: "desk:bangli",
      title: "Staff draft",
    });
    await expect(
      authService.getArticle(ownerCtx, created.id),
    ).resolves.toMatchObject({ slug: "staff-draft-1" });
    await expect(
      authService.getRevision(ownerCtx, created.id, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getPreview(ownerCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.createArticle(ownerCtx, {
        slug: "owner-draft-1",
        deskScopeKey: "desk:bangli",
        title: "Owner draft",
      }),
    ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });
    await expect(
      authService.saveRevision(ownerCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Owner edit."),
        metadata: { title: "Staff draft" },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("saves revisions with optimistic concurrency and no-op detection", async () => {
    const created = await authService.createArticle(staffCtx, {
      slug: "staff-save-1",
      deskScopeKey: "desk:bangli",
      title: "Save test",
    });
    const saved = await authService.saveRevision(staffCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Isi baru."),
      metadata: { title: "Save test" },
    });
    expect(saved.noop).toBe(false);
    expect(saved.revisionNo).toBe(2);
    expect(saved.version).toBe(2);

    const noop = await authService.saveRevision(staffCtx, created.id, {
      expectedVersion: 2,
      baseRevisionId: saved.id,
      content: docV1("Isi baru."),
      metadata: { title: "Save test" },
    });
    expect(noop.noop).toBe(true);
    expect(noop.revisionNo).toBe(2);
    const count = await db
      .select({ id: articleRevisions.id })
      .from(articleRevisions)
      .where(eq(articleRevisions.articleId, created.id));
    expect(count).toHaveLength(2);

    await expect(
      authService.saveRevision(staffCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: saved.id,
        content: docV1("Stale version."),
        metadata: { title: "Save test" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });

    await expect(
      authService.saveRevision(staffCtx, created.id, {
        expectedVersion: 2,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Stale base."),
        metadata: { title: "Save test" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "STALE_REVISION" });

    const afterDenied = await authService.getArticle(staffCtx, created.id);
    expect(afterDenied.version).toBe(2);

    const denied = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.targetId, created.id));
    expect(
      denied.some(
        (row) =>
          row.outcome === "denied" && row.action === "article.revision.create",
      ),
    ).toBe(true);
  });

  it("settles concurrent saves with exactly one winner", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "race-save-1",
      deskScopeKey: "desk:bangli",
      title: "Race",
    });
    const first = authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Winner A."),
      metadata: { title: "Race" },
    });
    const second = authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Winner B."),
      metadata: { title: "Race" },
    });
    const [a, b] = await Promise.allSettled([first, second]);
    const fulfilled = [a, b].filter((r) => r.status === "fulfilled");
    const rejected = [a, b].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
    });
    const current = await authService.getArticle(adminCtx, created.id);
    expect(current.version).toBe(2);
  });

  it("rejects cross-article access and cross-desk scope", async () => {
    const first = await authService.createArticle(adminCtx, {
      slug: "cross-a",
      deskScopeKey: "desk:bangli",
      title: "A",
    });
    const second = await authService.createArticle(adminCtx, {
      slug: "cross-b",
      deskScopeKey: "desk:gianyar",
      title: "B",
    });
    await expect(
      authService.getRevision(adminCtx, first.id, 2),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      authService.diffRevisions(adminCtx, second.id, 1, 99),
    ).rejects.toMatchObject({ status: 404 });
    const firstRev = await authService.getRevision(adminCtx, first.id, 1);
    expect(firstRev.articleId).toBe(first.id);

    await expect(
      authService.saveRevision(staffCtx, second.id, {
        expectedVersion: 1,
        baseRevisionId: second.workingRevisionId,
        content: docV1("Cross desk."),
        metadata: { title: "B" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
  });

  it("enforces immutability and attribution rules at the database", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "immutable-1",
      deskScopeKey: "desk:bangli",
      title: "Immutable",
    });
    await expect(
      db
        .update(articleRevisions)
        .set({ title: "Tampered" })
        .where(eq(articleRevisions.articleId, created.id)),
    ).rejects.toThrow();
    await expect(
      db
        .delete(revisionContributors)
        .where(eq(revisionContributors.revisionId, created.workingRevisionId!)),
    ).rejects.toThrow();

    const other = await authService.createArticle(adminCtx, {
      slug: "immutable-2",
      deskScopeKey: "desk:bangli",
      title: "Other",
    });
    await expect(
      db
        .update(articles)
        .set({ workingRevisionId: other.workingRevisionId })
        .where(eq(articles.id, created.id)),
    ).rejects.toThrow();

    // R0-4: an unrelated Staff member cannot even reach the attribution path
    // (the service denies scope first). To keep ATTRIBUTION_DENIED covered,
    // the actor edits an article they own/contribute to and attempts to
    // attribute a stranger.
    const staffOwned = await authService.createArticle(staffCtx, {
      slug: "immutable-staff-owned",
      deskScopeKey: "desk:bangli",
      title: "Immutable staff owned",
    });
    const staffBase = await authService.saveRevision(adminCtx, staffOwned.id, {
      expectedVersion: 1,
      baseRevisionId: staffOwned.workingRevisionId,
      content: docV1("Admin edit on staff draft."),
      metadata: { title: "Immutable staff owned" },
    });
    expect(staffBase.revisionNo).toBe(2);
    await expect(
      authService.saveRevision(staffCtx, staffOwned.id, {
        expectedVersion: 2,
        baseRevisionId: staffBase.id,
        content: docV1("Attribution injection."),
        metadata: { title: "Immutable staff owned" },
        authorProfileIds: [strangerProfileId],
      }),
    ).rejects.toMatchObject({ status: 403, code: "ATTRIBUTION_DENIED" });
  });

  it("verifies the revision trigger catalog and function security mode", async () => {
    const triggers = await migratorPool.query<{
      table_name: string;
      tgname: string;
    }>(`
      SELECT c.relname AS table_name, t.tgname
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'private_core' AND NOT t.tgisinternal
        AND c.relname IN ('articles', 'article_revisions', 'revision_contributors', 'revision_authors')
      ORDER BY 1, 2
    `);
    const pairs = triggers.rows.map((row) => [row.table_name, row.tgname]);
    expect(pairs).toEqual([
      ["article_revisions", "article_revisions_immutable_trg"],
      ["article_revisions", "article_revisions_lineage_trg"],
      ["article_revisions", "article_revisions_seal_insert_trg"],
      ["articles", "articles_revision_scope_trg"],
      ["revision_authors", "revision_authors_immutable_trg"],
      ["revision_authors", "revision_authors_sealed_trg"],
      ["revision_contributors", "revision_contributors_immutable_trg"],
      ["revision_contributors", "revision_contributors_sealed_trg"],
    ]);
    const fns = await migratorPool.query<{
      proname: string;
      prosecdef: boolean;
      owner: string;
    }>(`
      SELECT p.proname, p.prosecdef, r.rolname AS owner
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE n.nspname = 'private_core' AND p.proname IN (
        'enforce_article_revision_invariants',
        'enforce_attribution_seal',
        'enforce_revision_ancestry'
      )
      ORDER BY 1
    `);
    expect(fns.rows).toEqual([
      {
        proname: "enforce_article_revision_invariants",
        prosecdef: false,
        owner: "core_owner",
      },
      {
        proname: "enforce_attribution_seal",
        prosecdef: false,
        owner: "core_owner",
      },
      {
        proname: "enforce_revision_ancestry",
        prosecdef: false,
        owner: "core_owner",
      },
    ]);
  });

  it("denies portal, worker and DDL access to drafts", async () => {
    await expect(
      portalPool.query("SELECT id FROM private_core.articles LIMIT 1"),
    ).rejects.toThrow();
    // Wave 1 (009) intentionally grants worker_publisher SELECT on revision
    // tables for scheduled revalidation reads; writes stay denied.
    await expect(
      workerPool.query("SELECT id FROM private_core.article_revisions LIMIT 1"),
    ).resolves.toBeDefined();
    await expect(
      workerPool.query(
        "INSERT INTO private_core.article_revisions (id, article_id, revision_no) VALUES (gen_random_uuid(), gen_random_uuid(), 1)",
      ),
    ).rejects.toThrow();
    await expect(
      workerPool.query(
        "CREATE TABLE private_core.worker_evil_hack (id uuid PRIMARY KEY)",
      ),
    ).rejects.toThrow();
    await expect(
      cmsPool.query(
        "CREATE TABLE private_core.evil_hack (id uuid PRIMARY KEY)",
      ),
    ).rejects.toThrow();
  });

  it("ignores mass assignment and rejects invalid input", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "mass-assign",
      deskScopeKey: "desk:bangli",
      title: "Mass",
      isPublished: true,
    } as unknown as { slug: string; deskScopeKey: string; title: string });
    expect(created).not.toHaveProperty("isPublished");
    const fetched = await authService.getArticle(adminCtx, created.id);
    expect(fetched.publicationState).toBe("draft");
    await expect(
      authService.createArticle(adminCtx, {
        slug: "BAD SLUG!",
        deskScopeKey: "desk:bangli",
        title: "Bad",
      }),
    ).rejects.toMatchObject({ status: 422 });
    await authService.createArticle(adminCtx, {
      slug: "dup-slug-1",
      deskScopeKey: "desk:bangli",
      title: "First",
    });
    await expect(
      authService.createArticle(adminCtx, {
        slug: "dup-slug-1",
        deskScopeKey: "desk:bangli",
        title: "Second",
      }),
    ).rejects.toMatchObject({ status: 409, code: "SLUG_TAKEN" });
  });

  it("fails closed on revoked sessions and lists with cursor pages", async () => {
    const created = await authService.createArticle(staffCtx, {
      slug: "revoke-save",
      deskScopeKey: "desk:bangli",
      title: "Revoke",
    });
    const [staffRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, staffUserId))
      .limit(1);
    await authService.revokeUserSessions(ownerCtx, {
      targetUserId: staffUserId,
      reason: "QA revocation race",
      expectedVersion: staffRow!.version,
    });
    await expect(
      authService.saveRevision(staffCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("After revoke."),
        metadata: { title: "Revoke" },
      }),
    ).rejects.toMatchObject({ status: 401 });

    const page1 = await authService.listArticles(adminCtx, {
      limit: 2,
      scope: "all",
    });
    expect(page1.items.length).toBeLessThanOrEqual(2);
    if (page1.nextCursor) {
      const page2 = await authService.listArticles(adminCtx, {
        limit: 2,
        scope: "all",
        cursor: page1.nextCursor,
      });
      expect(
        page2.items.every(
          (item) => !page1.items.some((first) => first.id === item.id),
        ),
      ).toBe(true);
    }
    await expect(
      authService.listArticles(adminCtx, {
        limit: 5,
        scope: "all",
        cursor: "nope",
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("produces previews and structured diffs for permitted revisions", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "preview-diff",
      deskScopeKey: "desk:bangli",
      title: "Preview",
    });
    await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Revised body."),
      metadata: { title: "Preview updated", summary: "Deck" },
    });
    const preview = await authService.getPreview(adminCtx, created.id);
    expect(preview.revisionNo).toBe(2);
    expect(preview.draftState).toBe(true);
    expect(preview.content).toBeDefined();

    const diff = await authService.diffRevisions(adminCtx, created.id, 1, 2);
    const fields = diff.changes.map((change) => change.field);
    expect(fields).toContain("title");
    expect(fields.some((field) => field.startsWith("blocks["))).toBe(true);
    expect(diff.changes.length).toBeLessThanOrEqual(200);

    await expect(
      authService.getPreview(ownerCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
  });

  it("denies unattributed (user-less) author profiles on create", async () => {
    const [orphan] = await db
      .insert(editorialProfiles)
      .values({
        publicName: "Unattributed Writer",
        slug: `unattributed-${randomBytes(3).toString("hex")}`,
      })
      .returning({ id: editorialProfiles.id });
    expect(orphan).toBeTruthy();
    const slug = `orphan-author-${randomBytes(3).toString("hex")}`;
    await expect(
      authService.createArticle(adminCtx, {
        slug,
        deskScopeKey: "desk:bangli",
        title: "Orphan author",
        authorProfileIds: [orphan!.id],
      }),
    ).rejects.toMatchObject({ status: 403, code: "ATTRIBUTION_DENIED" });
    const rows = await db
      .select({ id: articles.id })
      .from(articles)
      .where(eq(articles.slug, slug));
    expect(rows).toHaveLength(0);
  });

  it("deduplicates author profiles and rejects unknown profiles", async () => {
    const adminProfileId = await profileIdFor(adminCtx.actor.id);
    const created = await authService.createArticle(adminCtx, {
      slug: "author-dedup",
      deskScopeKey: "desk:bangli",
      title: "Dedup",
      authorProfileIds: [adminProfileId, adminProfileId],
    });
    const createdRev = await authService.getRevision(adminCtx, created.id, 1);
    expect(createdRev.authors).toHaveLength(1);

    const saved = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Isi dedup."),
      metadata: { title: "Dedup" },
      authorProfileIds: [adminProfileId, adminProfileId],
    });
    expect(saved.noop).toBe(false);
    expect(saved.revisionNo).toBe(2);
    const savedRev = await authService.getRevision(adminCtx, created.id, 2);
    expect(savedRev.authors).toHaveLength(1);

    await expect(
      authService.saveRevision(adminCtx, created.id, {
        expectedVersion: 2,
        baseRevisionId: saved.id,
        content: docV1("Isi dedup."),
        metadata: { title: "Dedup" },
        authorProfileIds: [randomUUID()],
      }),
    ).rejects.toMatchObject({ status: 422 });
    const revisions = await db
      .select({ id: articleRevisions.id })
      .from(articleRevisions)
      .where(eq(articleRevisions.articleId, created.id));
    expect(revisions).toHaveLength(2);
  });

  it("rejects base revisions that belong to another article", async () => {
    const first = await authService.createArticle(adminCtx, {
      slug: "ancestry-a",
      deskScopeKey: "desk:bangli",
      title: "Ancestry A",
    });
    const second = await authService.createArticle(adminCtx, {
      slug: "ancestry-b",
      deskScopeKey: "desk:bangli",
      title: "Ancestry B",
    });
    await expect(
      authService.saveRevision(adminCtx, first.id, {
        expectedVersion: 1,
        baseRevisionId: second.workingRevisionId,
        content: docV1("Wrong base."),
        metadata: { title: "Ancestry A" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "STALE_REVISION" });
    const revisions = await db
      .select({ id: articleRevisions.id })
      .from(articleRevisions)
      .where(eq(articleRevisions.articleId, first.id));
    expect(revisions).toHaveLength(1);
  });

  it("records an attribution change as a new revision, not a silent no-op", async () => {
    const contributor = await enrollStaffViaInvitation({
      ownerCookie,
      email: "made.contributor@infobanglibali.test",
      name: "Made Contributor",
      password: "MadeContribPass!2026",
    });
    const contributorCtx = await sessionContext(contributor.cookie);
    // R0-4: the Staff contributor must have an own/contributor relation to the
    // article before they can contribute; they create it, then an org Admin
    // edits it. The attribution change below still exercises the same path.
    const created = await authService.createArticle(contributorCtx, {
      slug: "author-change",
      deskScopeKey: "desk:bangli",
      title: "Author change",
    });
    const adminEdit = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Kontribusi staff."),
      metadata: { title: "Author change" },
    });
    expect(adminEdit.noop).toBe(false);
    expect(adminEdit.revisionNo).toBe(2);
    const contributorProfileId = await profileIdFor(contributor.userId);
    const adminProfileId = await profileIdFor(adminCtx.actor.id);
    const rev2 = await authService.getRevision(adminCtx, created.id, 2);
    expect(rev2.contributorUserIds).toEqual(
      expect.arrayContaining([adminCtx.actor.id, contributor.userId]),
    );
    expect(rev2.authors.map((author) => author.profileId)).toEqual([
      contributorProfileId,
    ]);

    const reattributed = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 2,
      baseRevisionId: adminEdit.id,
      content: docV1("Kontribusi staff."),
      metadata: { title: "Author change" },
      authorProfileIds: [adminProfileId],
    });
    expect(reattributed.noop).toBe(false);
    expect(reattributed.revisionNo).toBe(3);
    const rev3 = await authService.getRevision(adminCtx, created.id, 3);
    expect(rev3.authors.map((author) => author.profileId)).toEqual([
      adminProfileId,
    ]);
    expect(rev3.contributorUserIds).toEqual(
      expect.arrayContaining([adminCtx.actor.id, contributor.userId]),
    );

    const repeat = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 3,
      baseRevisionId: reattributed.id,
      content: docV1("Kontribusi staff."),
      metadata: { title: "Author change" },
      authorProfileIds: [adminProfileId],
    });
    expect(repeat.noop).toBe(true);
    expect(repeat.revisionNo).toBe(3);
  });

  it("normalizes embargo instants for hash binding and no-op detection", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "embargo-noop",
      deskScopeKey: "desk:bangli",
      title: "Embargo",
    });
    const saved = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Terjadwal."),
      metadata: {
        title: "Embargo",
        embargoAt: "2027-03-01T08:30:00+08:00",
      },
    });
    expect(saved.noop).toBe(false);
    expect(saved.revisionNo).toBe(2);
    const rev = await authService.getRevision(adminCtx, created.id, 2);
    expect(rev.embargoAt).toBe("2027-03-01T00:30:00.000Z");

    const repeat = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 2,
      baseRevisionId: saved.id,
      content: docV1("Terjadwal."),
      metadata: {
        title: "Embargo",
        embargoAt: "2027-03-01T08:30:00+08:00",
      },
    });
    expect(repeat.noop).toBe(true);
    expect(repeat.revisionNo).toBe(2);
  });

  it("accepts a self-consistent stored revision snapshot", () => {
    const verdict = verifyArticleRevisionIntegrity(
      signedRevisionRow(docV1("Integritas.")),
    );
    expect(verdict).toEqual({ ok: true });
  });

  it("fails closed when the stored content hash does not match the row", () => {
    const verdict = verifyArticleRevisionIntegrity({
      ...signedRevisionRow(docV1("Integritas.")),
      contentHash: "0".repeat(64),
    });
    expect(verdict).toEqual({ ok: false, reason: "HASH_MISMATCH" });
  });

  it("fails closed on an unsupported canonical schema version", () => {
    const verdict = verifyArticleRevisionIntegrity({
      ...signedRevisionRow(docV1("Integritas.")),
      schemaVersion: "cms-blocks/2",
    });
    expect(verdict).toEqual({
      ok: false,
      reason: "UNSUPPORTED_SCHEMA_VERSION",
    });
  });

  it("fails closed on a hash-consistent but unknown block shape", () => {
    const verdict = verifyArticleRevisionIntegrity(
      signedRevisionRow({
        version: 1,
        blocks: [{ type: "videoEmbed", src: "https://evil.example/x" }],
      }),
    );
    expect(verdict).toEqual({ ok: false, reason: "INVALID_CONTENT" });
  });

  it("serves verified revisions through every read path", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "integrity-happy",
      deskScopeKey: "desk:bangli",
      title: "Integrity happy",
    });
    await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Badan terverifikasi."),
      metadata: {
        title: "Integrity happy v2",
        summary: "Ringkasan",
        riskFlags: ["legal"],
      },
    });

    const revision = await authService.getRevision(adminCtx, created.id, 2);
    expect(
      verifyArticleRevisionIntegrity({
        schemaVersion: revision.schemaVersion,
        content: revision.content,
        title: revision.title,
        summary: revision.summary,
        seoTitle: revision.seoTitle,
        seoDescription: revision.seoDescription,
        articleType: revision.articleType,
        riskFlags: revision.riskFlags,
        embargoAt: revision.embargoAt,
        contentHash: revision.contentHash,
      }),
    ).toEqual({ ok: true });

    const preview = await authService.getPreview(adminCtx, created.id, 2);
    expect(preview.revisionNo).toBe(2);
    const list = await authService.listRevisions(adminCtx, created.id, {
      limit: 10,
    });
    expect(list.items.map((item) => item.revisionNo)).toEqual([2, 1]);
    const diff = await authService.diffRevisions(adminCtx, created.id, 1, 2);
    expect(diff.changes.some((change) => change.field === "title")).toBe(true);
  });

  it("fails closed and audits when a stored revision is tampered", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "integrity-tampered",
      deskScopeKey: "desk:bangli",
      title: "Integrity tampered",
    });

    // UPDATE is blocked by the immutability trigger; INSERT lets the test
    // simulate a row written outside the application invariant path.
    const client = await migratorPool.connect();
    try {
      await client.query("SET ROLE core_owner");
      await client.query(
        `INSERT INTO private_core.article_revisions
           (article_id, revision_no, base_revision_id, schema_version, content,
            title, content_hash, creator_user_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        [
          created.id,
          2,
          created.workingRevisionId,
          "cms-blocks/1",
          JSON.stringify(docV1("Tampered body.")),
          "Tampered",
          "f".repeat(64),
          adminCtx.actor.id,
        ],
      );
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }

    await expect(
      authService.getRevision(adminCtx, created.id, 2),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });

    const audits = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.targetId, created.id));
    const denied = audits.filter(
      (row) =>
        row.action === "article.revision.integrity" &&
        row.outcome === "denied" &&
        (row.redactedDiff as { code?: string }).code === "ARTICLE_CORRUPT",
    );
    expect(denied.length).toBeGreaterThan(0);
  });
});
