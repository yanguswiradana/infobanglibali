import { createHmac, randomBytes } from "node:crypto";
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
  verifyArticleRevisionIntegrity,
  type AuthenticatedContext,
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import { isAllowedArticleUrl } from "../packages/domain/src/articles.js";
import {
  ARTICLE_PAYLOAD_LIMITS,
  boundedZodFieldErrors,
  canonicalDocSchema,
  inspectArticlePayloadBounds,
} from "../packages/validation/src/index.js";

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

const nestedList = (levels: number): Record<string, unknown> => {
  let block: Record<string, unknown> = {
    type: "paragraph",
    text: [{ text: "Leaf", marks: [] }],
  };
  for (let level = 0; level < levels; level += 1) {
    block = {
      type: "bulletList",
      items: [{ text: [], children: [block] }],
    };
  }
  return block;
};

type InviteGrant = {
  role: "admin" | "staff";
  scopeType: "org" | "desk" | "own" | "assigned";
  scopeKey: string;
};

async function enrollInvitedUser(input: {
  ownerCtx: AuthenticatedContext;
  orgAdminCtx: AuthenticatedContext;
  email: string;
  name: string;
  password: string;
  accountTier: "admin" | "staff";
  grant: InviteGrant;
}): Promise<{ cookie: string; userId: string; ctx: AuthenticatedContext }> {
  const invitation = await authService.createInvitation(input.ownerCtx, {
    email: input.email,
    name: input.name,
    accountTier: input.accountTier,
    switchEligible: false,
    grants: [input.grant],
    homeGrantIndex: 0,
    expiresInHours: 72,
  });

  let token: string;
  if (invitation.approvalRequired) {
    const confirmed = await authService.confirmAdminInvitation(
      input.orgAdminCtx,
      {
        invitationId: invitation.invitationId,
        proposalHash: invitation.proposalHash,
        decision: "approved",
      },
    );
    if (confirmed.approvalStatus !== "approved") {
      throw new Error("admin invitation was not approved");
    }
    token = confirmed.token;
  } else {
    token = invitation.token;
  }

  const accepted = await authService.acceptInvitation({
    token,
    password: input.password,
    requestId: `req-acc-${randomBytes(4).toString("hex")}`,
  });
  const activated = await signInAndEnableMfa(accepted.email, input.password);
  const ctx = await sessionContext(activated.cookie);
  return { cookie: activated.cookie, userId: accepted.userId, ctx };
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
let orgAdminCtx: AuthenticatedContext;
let deskAdminCtx: AuthenticatedContext;
let staffOwnCtx: AuthenticatedContext;
let staffOwnUserId: string;
let staffOtherCtx: AuthenticatedContext;
let staffDeskCtx: AuthenticatedContext;
let staffAssignedCtx: AuthenticatedContext;

describe("M04-00 resource bounds (before recursive Zod)", () => {
  it("accepts valid nested article documents", () => {
    const doc = { version: 1, blocks: [nestedList(3)] };
    expect(inspectArticlePayloadBounds(doc)).toBeNull();
    expect(canonicalDocSchema.safeParse(doc).success).toBe(true);
  });

  it("rejects pathologically deep raw nesting without exhausting the stack", () => {
    let root: unknown = "leaf";
    for (let level = 0; level < 100_000; level += 1) {
      root = [root];
    }
    expect(() => inspectArticlePayloadBounds(root)).not.toThrow();
    expect(inspectArticlePayloadBounds(root)?.code).toBe("PAYLOAD_TOO_DEEP");

    const deepBlock = nestedList(100_000);
    expect(() =>
      canonicalDocSchema.safeParse({ version: 1, blocks: [deepBlock] }),
    ).not.toThrow();
    const parsed = canonicalDocSchema.safeParse({
      version: 1,
      blocks: [deepBlock],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toHaveLength(1);
      expect(parsed.error.issues[0]?.message).toContain("nesting");
    }
  });

  it("rejects wide payloads by node count", () => {
    const wide = Array.from(
      { length: ARTICLE_PAYLOAD_LIMITS.maxRawNodes + 1 },
      () => 1,
    );
    expect(inspectArticlePayloadBounds(wide)?.code).toBe("PAYLOAD_TOO_COMPLEX");
  });

  it("rejects payloads above the 1 MiB body cap", () => {
    const oversized = { text: "a".repeat(ARTICLE_PAYLOAD_LIMITS.maxBodyBytes) };
    expect(inspectArticlePayloadBounds(oversized)?.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );
    expect(
      canonicalDocSchema.safeParse({
        version: 1,
        blocks: [
          {
            type: "paragraph",
            text: [
              {
                text: "a".repeat(ARTICLE_PAYLOAD_LIMITS.maxBodyBytes + 1),
                marks: [],
              },
            ],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("bounds the number of validation errors it reports", () => {
    const payload = {
      version: 1,
      blocks: Array.from({ length: 30 }, () => ({
        type: "paragraph",
        text: "not-an-array",
      })),
    };
    const parsed = canonicalDocSchema.safeParse(payload);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const fields = boundedZodFieldErrors(parsed.error);
      expect(Object.keys(fields).length).toBeLessThanOrEqual(21);
      expect(fields._truncated).toBeDefined();
      for (const messages of Object.values(fields)) {
        expect(messages.length).toBeLessThanOrEqual(3);
      }
    }
  });
});

describe("M04-00 centralized safe-URL policy", () => {
  it("rejects credential-bearing URLs", () => {
    expect(isAllowedArticleUrl("https://user:password@bangli.go.id/x")).toBe(
      false,
    );
    expect(isAllowedArticleUrl("https://user@bangli.go.id/x")).toBe(false);
    expect(isAllowedArticleUrl("http://user:pass@localhost:3000/x")).toBe(
      false,
    );
  });

  it("keeps ordinary http(s) links allowed", () => {
    expect(isAllowedArticleUrl("https://bangli.go.id/berita/1")).toBe(true);
    // Batch 2 SEC-09: loopback/private/link-local destinations are never
    // legitimate article links (intranet phishing + no-fetch policy).
    expect(isAllowedArticleUrl("http://localhost:3000/x")).toBe(false);
    expect(isAllowedArticleUrl("http://127.0.0.1/admin")).toBe(false);
    expect(isAllowedArticleUrl("http://192.168.1.10/x")).toBe(false);
    expect(isAllowedArticleUrl("http://[::1]/x")).toBe(false);
  });

  it("applies the policy inside document validation", () => {
    const linked = {
      version: 1,
      blocks: [
        {
          type: "paragraph",
          text: [
            {
              text: "x",
              marks: [
                { type: "link", href: "https://user:password@bangli.go.id/x" },
              ],
            },
          ],
        },
      ],
    };
    expect(canonicalDocSchema.safeParse(linked).success).toBe(false);
  });
});

describe("M04-00 staff own-or-assigned authorization (PostgreSQL)", () => {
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
    // Full chain: staff access seam + grants assume 006-009.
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
      email: "m04z-owner@infobanglibali.test",
      name: "Wayan Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["OWNR-M4Z-1"],
    });
    const ownerAuth = await signInWithMfa(
      "m04z-owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    ownerCtx = await sessionContext(ownerAuth.cookie);

    const orgAdminSecret = generateBase32Secret();
    await authService.provisionFirstAdmin({
      ownerUserId: owner.userId,
      email: "m04z-orgadmin@infobanglibali.test",
      name: "Made Org Admin",
      password: "OrgAdminStrongPassword!99",
      totpSecret: orgAdminSecret,
      backupCodes: ["ADMN-M4Z-1"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    const orgAdminAuth = await signInWithMfa(
      "m04z-orgadmin@infobanglibali.test",
      "OrgAdminStrongPassword!99",
      orgAdminSecret,
    );
    orgAdminCtx = await sessionContext(orgAdminAuth.cookie);

    deskAdminCtx = (
      await enrollInvitedUser({
        ownerCtx,
        orgAdminCtx,
        email: "m04z-deskadmin@infobanglibali.test",
        name: "Nyoman Desk Admin",
        password: "DeskAdminStrongPassword!99",
        accountTier: "admin",
        grant: {
          role: "admin",
          scopeType: "desk",
          scopeKey: "desk:bangli",
        },
      })
    ).ctx;

    const staffOwn = await enrollInvitedUser({
      ownerCtx,
      orgAdminCtx,
      email: "m04z-own-staff@infobanglibali.test",
      name: "Ayun Own Staff",
      password: "OwnStaffStrongPassword!99",
      accountTier: "staff",
      grant: { role: "staff", scopeType: "own", scopeKey: "own" },
    });
    staffOwnCtx = staffOwn.ctx;
    staffOwnUserId = staffOwn.userId;

    staffOtherCtx = (
      await enrollInvitedUser({
        ownerCtx,
        orgAdminCtx,
        email: "m04z-other-staff@infobanglibali.test",
        name: "Ketut Other Staff",
        password: "OtherStaffStrongPassword!99",
        accountTier: "staff",
        grant: { role: "staff", scopeType: "own", scopeKey: "own" },
      })
    ).ctx;

    staffDeskCtx = (
      await enrollInvitedUser({
        ownerCtx,
        orgAdminCtx,
        email: "m04z-desk-staff@infobanglibali.test",
        name: "Gede Desk Staff",
        password: "DeskStaffStrongPassword!99",
        accountTier: "staff",
        grant: {
          role: "staff",
          scopeType: "desk",
          scopeKey: "desk:bangli",
        },
      })
    ).ctx;

    staffAssignedCtx = (
      await enrollInvitedUser({
        ownerCtx,
        orgAdminCtx,
        email: "m04z-assigned-staff@infobanglibali.test",
        name: "Luh Assigned Staff",
        password: "AssignedStaffStrongPassword!99",
        accountTier: "staff",
        grant: {
          role: "staff",
          scopeType: "assigned",
          scopeKey: "assigned",
        },
      })
    ).ctx;
  }, 300_000);

  afterAll(async () => {
    await resetM03Tables().catch(() => undefined);
    await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
  });

  it("allows Staff full draft access to their own article", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "m04z-own-full-access",
      deskScopeKey: "desk:bangli",
      title: "Draf milik staff",
    });
    expect(
      (await authService.getArticle(staffOwnCtx, created.id)).ownerUserId,
    ).toBe(staffOwnUserId);
    expect(
      (await authService.getRevision(staffOwnCtx, created.id, 1)).revisionNo,
    ).toBe(1);
    const saved = await authService.saveRevision(staffOwnCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Isi pemilik."),
      metadata: { title: "Draf milik staff" },
    });
    expect(saved.revisionNo).toBe(2);
    expect(
      (
        await authService.listRevisions(staffOwnCtx, created.id, { limit: 10 })
      ).items.map((item) => item.revisionNo),
    ).toEqual([2, 1]);
    expect(
      (await authService.getPreview(staffOwnCtx, created.id)).revisionNo,
    ).toBe(2);
    expect(
      await authService.diffRevisions(staffOwnCtx, created.id, 1, 2),
    ).toMatchObject({ fromRevisionNo: 1, toRevisionNo: 2 });
    const listed = await authService.listArticles(staffOwnCtx, {
      limit: 50,
      scope: "own",
    });
    expect(listed.items.map((item) => item.id)).toContain(created.id);
  });

  it("denies same-desk unrelated Staff on list/read/edit/preview/history/diff", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "m04z-same-desk-target",
      deskScopeKey: "desk:bangli",
      title: "Draf target desk",
    });

    const listed = await authService.listArticles(staffDeskCtx, {
      limit: 50,
      scope: "desk",
    });
    expect(listed.items.map((item) => item.id)).not.toContain(created.id);

    await expect(
      authService.getArticle(staffDeskCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getRevision(staffDeskCtx, created.id, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.listRevisions(staffDeskCtx, created.id, { limit: 10 }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getPreview(staffDeskCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.diffRevisions(staffDeskCtx, created.id, 1, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(staffDeskCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Percobaan lintas pemilik."),
        metadata: { title: "Draf target desk" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    expect(
      (await authService.listRevisions(staffOwnCtx, created.id, { limit: 10 }))
        .items,
    ).toHaveLength(1);
  });

  it("keeps Admin org/desk scope and Owner metadata-only oversight intact", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "m04z-admin-preserved",
      deskScopeKey: "desk:bangli",
      title: "Draf untuk admin",
    });
    await expect(
      authService.getArticle(deskAdminCtx, created.id),
    ).resolves.toMatchObject({ slug: "m04z-admin-preserved" });
    const deskSaved = await authService.saveRevision(deskAdminCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: docV1("Disunting admin desk."),
      metadata: { title: "Draf untuk admin" },
    });
    expect(deskSaved.version).toBe(2);

    const otherDesk = await authService.createArticle(orgAdminCtx, {
      slug: "m04z-org-admin-cross-desk",
      deskScopeKey: "desk:gianyar",
      title: "Lintas desk",
    });
    await expect(
      authService.getArticle(deskAdminCtx, otherDesk.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getArticle(orgAdminCtx, otherDesk.id),
    ).resolves.toMatchObject({ slug: "m04z-org-admin-cross-desk" });

    await expect(
      authService.getArticle(ownerCtx, created.id),
    ).resolves.toMatchObject({ slug: "m04z-admin-preserved" });
    await expect(
      authService.getRevision(ownerCtx, created.id, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.listRevisions(ownerCtx, created.id, { limit: 10 }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.getPreview(ownerCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.diffRevisions(ownerCtx, created.id, 1, 1),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
  });

  it("denies unrelated own-scope Staff and unassigned assigned-scope Staff", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "m04z-unrelated-own",
      deskScopeKey: "desk:bangli",
      title: "Bukan milik yang lain",
    });
    await expect(
      authService.getArticle(staffOtherCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    await expect(
      authService.saveRevision(staffOtherCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: docV1("Bukan milikku."),
        metadata: { title: "Bukan milik yang lain" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });

    await expect(
      authService.getArticle(staffAssignedCtx, created.id),
    ).rejects.toMatchObject({ status: 403, code: "SCOPE_DENIED" });
    const assignedList = await authService.listArticles(staffAssignedCtx, {
      limit: 50,
      scope: "own",
    });
    expect(assignedList.items).toHaveLength(0);
  });

  it("rejects oversized and pathologically nested saves, accepts valid nesting", async () => {
    const created = await authService.createArticle(staffOwnCtx, {
      slug: "m04z-resource-bounds",
      deskScopeKey: "desk:bangli",
      title: "Batas resource",
    });

    await expect(
      authService.saveRevision(staffOwnCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: {
          version: 1,
          blocks: [
            {
              type: "paragraph",
              text: [
                {
                  text: "a".repeat(ARTICLE_PAYLOAD_LIMITS.maxBodyBytes + 1),
                  marks: [],
                },
              ],
            },
          ],
        },
        metadata: { title: "Batas resource" },
      }),
    ).rejects.toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });

    await expect(
      authService.saveRevision(staffOwnCtx, created.id, {
        expectedVersion: 1,
        baseRevisionId: created.workingRevisionId,
        content: { version: 1, blocks: [nestedList(100_000)] },
        metadata: { title: "Batas resource" },
      }),
    ).rejects.toMatchObject({ status: 422, code: "PAYLOAD_TOO_COMPLEX" });

    const saved = await authService.saveRevision(staffOwnCtx, created.id, {
      expectedVersion: 1,
      baseRevisionId: created.workingRevisionId,
      content: { version: 1, blocks: [nestedList(3)] },
      metadata: { title: "Batas resource" },
    });
    expect(saved.revisionNo).toBe(2);
  });
});
