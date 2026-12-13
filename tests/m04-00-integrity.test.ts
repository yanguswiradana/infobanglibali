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
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  createCmsAuth,
  createM01AuthService,
  revisionSealDigest,
  verifyArticleRevisionIntegrity,
  verifyArticleRevisionSealIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import {
  buildRevisionAttributionManifest,
  canonicalSnapshotJson,
  revisionSealPayload,
} from "../packages/domain/src/articles.js";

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
    if (firstPart.startsWith(`${name}=`)) return firstPart;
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
let db: CmsDatabase;
let auth: CmsAuth;
let authService: M01AuthService;

const testSecret = randomBytes(32).toString("hex");

async function clearAuthRateLimits(): Promise<void> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    await client.query("DELETE FROM private_core.auth_rate_limits");
    await client.query("RESET ROLE");
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function signInWithMfa(
  email: string,
  password: string,
  totpSecret: string,
): Promise<{ cookie: string; userId: string }> {
  await clearAuthRateLimits();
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

async function signInAndEnableMfa(
  email: string,
  password: string,
): Promise<{ cookie: string; totpSecret: string }> {
  await clearAuthRateLimits();
  const signInRes = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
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
      body: JSON.stringify({ password }),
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
  return { cookie, totpSecret };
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

async function readSealRow(revisionId: string): Promise<{
  integrity_version: string;
  sealed_at: Date | null;
  sealed_digest: string | null;
  attribution_manifest: unknown;
  content_hash: string;
  schema_version: string;
  creator_user_id: string;
  created_at: Date;
}> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    const result = await client.query(
      `SELECT integrity_version, sealed_at, sealed_digest, attribution_manifest,
              content_hash, schema_version, creator_user_id, created_at
         FROM private_core.article_revisions WHERE id = $1`,
      [revisionId],
    );
    return result.rows[0];
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

/**
 * Tampering helper: the immutability triggers exist precisely to stop writes,
 * so the test disables user triggers for the single diagnostic UPDATE, then
 * re-enables them. This simulates out-of-band corruption, not an app path.
 */
async function tamperRevision(
  revisionId: string,
  assignments: string,
  values: unknown[],
): Promise<void> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    await client.query(
      "ALTER TABLE private_core.article_revisions DISABLE TRIGGER USER",
    );
    try {
      await client.query(
        `UPDATE private_core.article_revisions SET ${assignments} WHERE id = $${values.length + 1}`,
        [...values, revisionId],
      );
    } finally {
      await client.query(
        "ALTER TABLE private_core.article_revisions ENABLE TRIGGER USER",
      );
    }
    await client.query("RESET ROLE");
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function countRevisions(articleId: string): Promise<number> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE core_owner");
    const result = await client.query(
      "SELECT count(*)::int AS count FROM private_core.article_revisions WHERE article_id = $1",
      [articleId],
    );
    return result.rows[0].count;
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function latestIntegrityAudit(): Promise<{
  action: string;
  outcome: string;
  redacted_diff: Record<string, unknown>;
} | null> {
  const client = await migratorPool.connect();
  try {
    await client.query("SET ROLE audit_owner");
    const result = await client.query(
      `SELECT action, outcome, redacted_diff
         FROM audit.audit_events
        WHERE action = 'article.revision.integrity'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    );
    return result.rows[0] ?? null;
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

let ownerCtx: AuthenticatedContext;
let adminCtx: AuthenticatedContext;
let adminUserId: string;
let staffCtx: AuthenticatedContext;
let staffUserId: string;

const digestOf = (payload: string): string =>
  createHash("sha256").update(payload).digest("hex");

const AUTHORS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
];
const CONTRIBUTORS = [
  "33333333-3333-4333-8333-333333333333",
  "11111111-1111-4111-8111-111111111111",
];

describe("M04-00 v2 revision seal digest (unit)", () => {
  it("binds v=2, content hash, ordered authors, sorted contributors and schema", () => {
    const payload = revisionSealPayload({
      contentHash: "abc123",
      authors: AUTHORS,
      contributors: CONTRIBUTORS,
      schemaVersion: "cms-blocks/1",
    });
    expect(JSON.parse(payload)).toEqual({
      v: 2,
      contentHash: "abc123",
      authors: AUTHORS,
      contributors: [...CONTRIBUTORS].sort(),
      schemaVersion: "cms-blocks/1",
    });
  });

  it("preserves author order verbatim and normalizes contributors", () => {
    const ordered = revisionSealPayload({
      contentHash: "abc123",
      authors: AUTHORS,
      contributors: CONTRIBUTORS,
      schemaVersion: "cms-blocks/1",
    });
    const reversed = revisionSealPayload({
      contentHash: "abc123",
      authors: [...AUTHORS].reverse(),
      contributors: [...CONTRIBUTORS].reverse(),
      schemaVersion: "cms-blocks/1",
    });
    expect(digestOf(ordered)).not.toBe(digestOf(reversed));

    const duplicatedContributors = revisionSealPayload({
      contentHash: "abc123",
      authors: AUTHORS,
      contributors: [...CONTRIBUTORS, ...CONTRIBUTORS],
      schemaVersion: "cms-blocks/1",
    });
    expect(duplicatedContributors).toBe(ordered);
  });

  it("changes when content hash or schema version changes", () => {
    const base = {
      contentHash: "abc123",
      authors: AUTHORS,
      contributors: CONTRIBUTORS,
      schemaVersion: "cms-blocks/1",
    };
    expect(revisionSealPayload({ ...base, contentHash: "def456" })).not.toBe(
      revisionSealPayload(base),
    );
    expect(
      revisionSealPayload({ ...base, schemaVersion: "cms-blocks/2" }),
    ).not.toBe(revisionSealPayload(base));
  });
});

describe("M04-00 seal state and version checks (unit)", () => {
  const content = {
    version: 1 as const,
    blocks: [
      {
        type: "paragraph" as const,
        text: [{ text: "x", marks: [] }],
      },
    ],
  };
  const baseRow = {
    schemaVersion: "cms-blocks/1",
    content,
    title: "T",
    summary: "",
    seoTitle: "",
    seoDescription: "",
    articleType: "news",
    riskFlags: [],
    embargoAt: null,
    contentHash: createHash("sha256")
      .update(
        canonicalSnapshotJson({
          content,
          title: "T",
          summary: "",
          seoTitle: "",
          seoDescription: "",
          articleType: "news",
          riskFlags: [],
          embargoAt: null,
        }),
      )
      .digest("hex"),
  };

  it("rejects unknown integrity versions instead of serving legacy content", () => {
    expect(
      verifyArticleRevisionSealIntegrity(
        {
          ...baseRow,
          integrityVersion: "v3",
          sealedAt: new Date(),
          sealedDigest: null,
          attributionManifest: null,
        },
        { authors: [], contributors: [] },
      ),
    ).toEqual({ ok: false, reason: "UNSUPPORTED_INTEGRITY_VERSION" });
  });

  it("rejects unsealed v1 rows", () => {
    expect(
      verifyArticleRevisionSealIntegrity(
        {
          ...baseRow,
          integrityVersion: "v1",
          sealedAt: null,
          sealedDigest: null,
          attributionManifest: null,
        },
        { authors: [], contributors: [] },
      ),
    ).toEqual({ ok: false, reason: "SEAL_INCOMPLETE" });
  });
});

async function createSealedDraft(slug: string) {
  const created = await authService.createArticle(adminCtx, {
    slug,
    deskScopeKey: "desk:bangli",
    title: `Sealed ${slug}`,
  });
  const saved = await authService.saveRevision(adminCtx, created.id, {
    expectedVersion: 1,
    baseRevisionId: created.workingRevisionId,
    content: docV1("Revisi kedua."),
    metadata: { title: `Sealed ${slug} v2` },
  });
  return {
    articleId: created.id,
    revision1Id: created.workingRevisionId!,
    revision2Id: saved.id,
  };
}

describe("M04-00 sealed revision integrity (PostgreSQL)", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl) {
      throw new Error(
        "Run M04 tests through scripts/with-local-env.mjs m01-test.",
      );
    }
    process.env.CMS_AUTH_SECRET = testSecret;
    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    await applyM04SealMigration(migratorPool, {
      verifyRevision: verifyArticleRevisionIntegrity,
    });
    // Full chain: service layers assume 006-009 schema/grants.
    await applyM04AssignmentsReviewsMigration(migratorPool);
    await applyM04ApprovalMigration(migratorPool);
    await applyM04SchedulesFreezeMigration(migratorPool);
    await applyM04PublicationMigration(migratorPool);
    await applyM05MediaMigration(migratorPool);
    await applyM06TaxonomyMigration(migratorPool);
    await applyM06ClassificationMigration(migratorPool);
    await applyM06SealMigration(migratorPool);
    await resetM03Tables();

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
      email: "m04-owner@infobanglibali.test",
      name: "Wayan Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["OWNR-M4-1"],
    });
    const ownerAuth = await signInWithMfa(
      "m04-owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    ownerCtx = await sessionContext(ownerAuth.cookie);

    const adminSecret = generateBase32Secret();
    await authService.provisionFirstAdmin({
      ownerUserId: owner.userId,
      email: "m04-admin@infobanglibali.test",
      name: "Made Admin",
      password: "AdminStrongPassword!99",
      totpSecret: adminSecret,
      backupCodes: ["ADMN-M4-1"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    const adminAuth = await signInWithMfa(
      "m04-admin@infobanglibali.test",
      "AdminStrongPassword!99",
      adminSecret,
    );
    adminCtx = await sessionContext(adminAuth.cookie);
    adminUserId = adminAuth.userId;

    const invitation = await authService.createInvitation(ownerCtx, {
      email: "m04-staff@infobanglibali.test",
      name: "Ayun Staff",
      accountTier: "staff",
      switchEligible: false,
      grants: [{ role: "staff", scopeType: "own", scopeKey: "own" }],
      homeGrantIndex: 0,
      expiresInHours: 72,
    });
    if (invitation.approvalRequired) {
      throw new Error("staff invitation should not require approval");
    }
    const accepted = await authService.acceptInvitation({
      token: invitation.token,
      password: "StaffStrongPassword!99",
      requestId: `req-acc-${randomBytes(4).toString("hex")}`,
    });
    const staffAuth = await signInAndEnableMfa(
      accepted.email,
      "StaffStrongPassword!99",
    );
    staffCtx = await sessionContext(staffAuth.cookie);
    staffUserId = accepted.userId;
  }, 240_000);

  afterAll(async () => {
    await resetM03Tables().catch(() => undefined);
    await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
  });

  it("seals v2 with a digest bound to content and attribution at creation", async () => {
    const created = await authService.createArticle(adminCtx, {
      slug: "integrity-seal-shape",
      deskScopeKey: "desk:bangli",
      title: "Seal shape",
    });
    const row = await readSealRow(created.workingRevisionId!);
    expect(row.integrity_version).toBe("v2");
    expect(row.sealed_at).not.toBeNull();
    expect(row.sealed_digest).toMatch(/^[0-9a-f]{64}$/);
    const manifest = buildRevisionAttributionManifest({
      authors: [adminUserId],
      contributors: [adminUserId],
    });
    expect(row.attribution_manifest).toEqual(manifest);
    expect(row.sealed_digest).toBe(
      revisionSealDigest({
        contentHash: row.content_hash,
        authors: manifest.authors,
        contributors: manifest.contributors,
        schemaVersion: row.schema_version,
      }),
    );
    expect(
      createHash("sha256")
        .update(
          revisionSealPayload({
            contentHash: row.content_hash,
            authors: manifest.authors,
            contributors: manifest.contributors,
            schemaVersion: row.schema_version,
          }),
        )
        .digest("hex"),
    ).toBe(row.sealed_digest);
  });

  it("preserves ordered author attribution and creates a revision on reorder", async () => {
    const created = await authService.createArticle(staffCtx, {
      slug: "integrity-author-order",
      deskScopeKey: "desk:gianyar",
      title: "Author order",
    });
    // Org Admin edits, becoming a contributor alongside the staff creator.
    await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Admin edit."),
      metadata: { title: "Author order v2" },
    });
    const rev1 = await authService.getRevision(adminCtx, created.id, 1);
    const staffProfileId = rev1.authors[0]!.profileId;

    const client = await migratorPool.connect();
    let adminProfileId: string;
    try {
      await client.query("SET ROLE core_owner");
      const result = await client.query(
        "SELECT id FROM private_core.editorial_profiles WHERE user_id = $1",
        [adminUserId],
      );
      adminProfileId = result.rows[0].id;
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }

    const reattributed = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 2,
      baseRevisionId: (await authService.getArticle(adminCtx, created.id))
        .workingRevisionId!,
      content: docV1("Admin edit."),
      metadata: { title: "Author order v2" },
      authorProfileIds: [adminProfileId, staffProfileId],
    });
    expect(reattributed.noop).toBe(false);
    expect(reattributed.revisionNo).toBe(3);
    const rev3 = await authService.getRevision(adminCtx, created.id, 3);
    expect(rev3.authors.map((author) => author.profileId)).toEqual([
      adminProfileId,
      staffProfileId,
    ]);
    const sealed3 = await readSealRow(reattributed.id);
    expect(
      (sealed3.attribution_manifest as { authors: string[] }).authors,
    ).toEqual([adminUserId, staffUserId]);

    const reordered = await authService.saveRevision(adminCtx, created.id, {
      expectedVersion: 3,
      baseRevisionId: reattributed.id,
      content: docV1("Admin edit."),
      metadata: { title: "Author order v2" },
      authorProfileIds: [staffProfileId, adminProfileId],
    });
    expect(reordered.noop).toBe(false);
    expect(reordered.revisionNo).toBe(4);
    const sealed4 = await readSealRow(reordered.id);
    expect(
      (sealed4.attribution_manifest as { authors: string[] }).authors,
    ).toEqual([staffUserId, adminUserId]);
  });

  it("rejects late attribution inserts into sealed newest and superseded revisions", async () => {
    const { articleId, revision1Id, revision2Id } = await createSealedDraft(
      "integrity-late-attribution",
    );
    expect(articleId).toBeTruthy();
    for (const revisionId of [revision1Id, revision2Id]) {
      await expect(
        cmsPool.query(
          "INSERT INTO private_core.revision_contributors (revision_id, user_id) VALUES ($1, $2)",
          [revisionId, staffUserId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("denies tampered content, metadata, hash, digest, manifest and attribution", async () => {
    const cases: Array<{
      slug: string;
      assignments: string;
      values: unknown[];
    }> = [
      {
        slug: "tamper-content",
        assignments: "content = $1",
        values: [{ version: 1, blocks: [] }],
      },
      {
        slug: "tamper-metadata",
        assignments: "title = $1",
        values: ["Tampered title"],
      },
      {
        slug: "tamper-hash",
        assignments: "content_hash = $1",
        values: ["f".repeat(64)],
      },
      {
        slug: "tamper-digest",
        assignments: "sealed_digest = $1",
        values: ["e".repeat(64)],
      },
      {
        slug: "tamper-manifest",
        assignments: "attribution_manifest = $1::jsonb",
        values: [JSON.stringify({ authors: [], contributors: [] })],
      },
    ];

    for (const testCase of cases) {
      const { articleId, revision2Id } = await createSealedDraft(testCase.slug);
      await tamperRevision(revision2Id, testCase.assignments, testCase.values);
      await expect(
        authService.getRevision(adminCtx, articleId, 2),
      ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    }

    // Live attribution rows are frozen, but out-of-band deletion must still be
    // detected by the read-time digest recomputation.
    const { articleId, revision2Id } = await createSealedDraft(
      "tamper-live-attribution",
    );
    const client = await migratorPool.connect();
    try {
      await client.query("SET ROLE core_owner");
      await client.query(
        "ALTER TABLE private_core.revision_contributors DISABLE TRIGGER USER",
      );
      try {
        await client.query(
          "DELETE FROM private_core.revision_contributors WHERE revision_id = $1 AND user_id = $2",
          [revision2Id, adminUserId],
        );
      } finally {
        await client.query(
          "ALTER TABLE private_core.revision_contributors ENABLE TRIGGER USER",
        );
      }
      await client.query("RESET ROLE");
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }
    await expect(
      authService.getRevision(adminCtx, articleId, 2),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
  });

  it("records a redacted durable integrity event and never serves the snapshot", async () => {
    const { articleId, revision2Id } = await createSealedDraft(
      "integrity-audit-redaction",
    );
    await tamperRevision(revision2Id, "title = $1", ["Leaked title"]);
    await expect(
      authService.getRevision(adminCtx, articleId, 2),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    const audit = await latestIntegrityAudit();
    expect(audit).not.toBeNull();
    expect(audit!.action).toBe("article.revision.integrity");
    expect(audit!.outcome).toBe("denied");
    expect(audit!.redacted_diff).toMatchObject({
      code: "ARTICLE_CORRUPT",
      reason: "HASH_MISMATCH",
    });
    const serialized = JSON.stringify(audit!.redacted_diff);
    expect(serialized).not.toContain("Leaked title");
  });

  it("fails closed on every read path and on save-base, without creating a revision", async () => {
    const { articleId, revision2Id } = await createSealedDraft(
      "integrity-read-paths",
    );
    await tamperRevision(revision2Id, "title = $1", ["Tampered working"]);
    const before = await countRevisions(articleId);

    await expect(
      authService.getRevision(adminCtx, articleId, 2),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    await expect(
      authService.listRevisions(adminCtx, articleId, { limit: 10 }),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    await expect(
      authService.getPreview(adminCtx, articleId),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    await expect(
      authService.diffRevisions(adminCtx, articleId, 1, 2),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    await expect(
      authService.saveRevision(adminCtx, articleId, {
        expectedVersion: 2,
        baseRevisionId: revision2Id,
        content: docV1("Edit from a corrupt base."),
        metadata: { title: "Tampered working" },
      }),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    expect(await countRevisions(articleId)).toBe(before);
  });

  it("seals with the database clock regardless of app clock skew", async () => {
    const skewedService = createM01AuthService({
      db,
      auth,
      secret: testSecret,
      secureCookies: false,
      clock: () => new Date("2000-01-01T00:00:00.000Z"),
    });
    const created = await skewedService.createArticle(adminCtx, {
      slug: "integrity-clock-skew",
      deskScopeKey: "desk:bangli",
      title: "Clock skew",
    });
    const row = await readSealRow(created.workingRevisionId!);
    expect(row.sealed_at).not.toBeNull();
    expect(row.sealed_at!.getTime()).toBeGreaterThanOrEqual(
      row.created_at.getTime(),
    );
    expect(row.sealed_at!.getUTCFullYear()).toBeGreaterThan(2000);
  });

  it("denies unsealed revisions on every read path and on save-base", async () => {
    const { articleId, revision2Id } =
      await createSealedDraft("integrity-unsealed");
    // Simulate the creation window / out-of-band reopen: sealed_at is NULL and
    // the shape stays valid as a legacy row.
    await tamperRevision(
      revision2Id,
      "integrity_version = 'v1', sealed_at = NULL, sealed_digest = NULL, attribution_manifest = NULL",
      [],
    );
    const before = await countRevisions(articleId);

    await expect(
      authService.getRevision(adminCtx, articleId, 2),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    await expect(
      authService.listRevisions(adminCtx, articleId, { limit: 10 }),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    await expect(
      authService.getPreview(adminCtx, articleId),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    await expect(
      authService.diffRevisions(adminCtx, articleId, 1, 2),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    await expect(
      authService.saveRevision(adminCtx, articleId, {
        expectedVersion: 2,
        baseRevisionId: revision2Id,
        content: docV1("Edit from an unsealed base."),
        metadata: { title: "Unsealed base" },
      }),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
    expect(await countRevisions(articleId)).toBe(before);

    const audit = await latestIntegrityAudit();
    expect(audit?.redacted_diff).toMatchObject({
      code: "ARTICLE_CORRUPT",
      reason: "SEAL_INCOMPLETE",
    });
  });

  it("keeps legacy v1 content verification and rejects tampered v1 rows", async () => {
    const { articleId, revision2Id } = await createSealedDraft(
      "integrity-legacy-v1",
    );
    // Simulate a pre-005 row: sealed, content-only hash, no digest/manifest.
    await tamperRevision(
      revision2Id,
      "integrity_version = 'v1', sealed_digest = NULL, attribution_manifest = NULL",
      [],
    );
    const legacy = await authService.getRevision(adminCtx, articleId, 2);
    expect(legacy.revisionNo).toBe(2);

    await tamperRevision(revision2Id, "summary = $1", ["Tampered legacy"]);
    await expect(
      authService.getRevision(adminCtx, articleId, 2),
    ).rejects.toMatchObject({ status: 503, code: "ARTICLE_CORRUPT" });
  });
});
