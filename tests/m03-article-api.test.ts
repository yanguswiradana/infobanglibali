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
  type CmsAuth,
  type M01AuthService,
} from "../packages/auth/src/server.js";
import { POST as createArticleRoute } from "../apps/cms/src/app/api/v1/articles/route.js";
import { GET as listArticlesRoute } from "../apps/cms/src/app/api/v1/articles/route.js";
import { GET as getArticleRoute } from "../apps/cms/src/app/api/v1/articles/[id]/route.js";
import { POST as saveRevisionRoute } from "../apps/cms/src/app/api/v1/articles/[id]/revisions/route.js";
import { GET as getPreviewRoute } from "../apps/cms/src/app/api/v1/articles/[id]/preview/route.js";
import { GET as diffRoute } from "../apps/cms/src/app/api/v1/articles/[id]/diff/route.js";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function genSecret(bytes = 20): string {
  const raw = randomBytes(bytes);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of raw) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}
function decodeBase32(input: string): Buffer {
  const clean = input.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const idx = BASE32.indexOf(char);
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
const totp = generateTotpCode;

function cookiePair(setCookies: string[], name: string): string | null {
  for (const h of setCookies) {
    const first = h.split(";")[0]!.trim();
    if (first.startsWith(`${name}=`)) return first;
  }
  return null;
}
function mergeCookies(existing: string, additions: string[]): string {
  const map = new Map<string, string>();
  for (const chunk of `${existing};${additions.join(";")}`.split(";")) {
    const t = chunk.trim();
    if (!t) continue;
    const i = t.indexOf("=");
    if (i > 0) map.set(t.slice(0, i), t.slice(i + 1));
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

async function login(
  email: string,
  password: string,
  secret: string,
): Promise<string> {
  const r1 = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: CMS_ORIGIN },
      body: JSON.stringify({ email, password }),
    }),
  );
  if (r1.status !== 200) {
    console.log(
      "SIGNIN_BODY",
      JSON.stringify(await r1.clone().json()).slice(0, 500),
    );
  }
  expect(r1.status).toBe(200);
  const pre = mergeCookies("", r1.headers.getSetCookie());
  const r2 = await auth.handler(
    new Request(`${CMS_ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CMS_ORIGIN,
        cookie: pre,
      },
      body: JSON.stringify({ code: totp(secret), trustDevice: false }),
    }),
  );
  expect(r2.status).toBe(200);
  return cookiePair(r2.headers.getSetCookie(), "better-auth.session_token")!;
}

function req(
  path: string,
  options: {
    method?: string;
    cookie?: string;
    origin?: string | null;
    ifMatch?: string;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers();
  if (options.cookie) headers.set("cookie", options.cookie);
  if (options.origin !== null)
    headers.set("origin", options.origin ?? CMS_ORIGIN);
  if (options.ifMatch) headers.set("if-match", options.ifMatch);
  if (options.body !== undefined)
    headers.set("content-type", "application/json");
  return new Request(`${CMS_ORIGIN}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  });
}

const docV1 = (text: string) => ({
  version: 1,
  blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
});

let ownerCookie = "";
let adminCookie = "";

async function saveRevisionStatus(
  articleId: string,
  ifMatch: string | undefined,
  body: Record<string, unknown>,
  cookie: string,
): Promise<number> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin: CMS_ORIGIN,
    cookie,
  };
  if (ifMatch !== undefined) headers["if-match"] = ifMatch;
  const res = await saveRevisionRoute(
    new Request(`${CMS_ORIGIN}/api/v1/articles/${articleId}/revisions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: articleId }) },
  );
  return res.status;
}

describe("M03 article HTTP routes", () => {
  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    if (!migratorUrl || !cmsUrl)
      throw new Error("Run through with-local-env.mjs m01-test.");
    process.env.CMS_AUTH_SECRET = testSecret;
    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    await applyM01AuthMigration(migratorPool);
    await applyM03ArticleMigration(migratorPool);
    await applyM03IntegrityMigration(migratorPool);
    const client = await migratorPool.connect();
    try {
      await client.query("SET ROLE core_owner");
      await client.query(`TRUNCATE TABLE
        private_core.revision_authors, private_core.revision_contributors,
        private_core.revision_workflow, private_core.article_revisions,
        private_core.articles, private_core.editorial_profiles,
        private_core.authorization_changes, private_core.user_invitations,
        private_core.sessions, private_core.auth_two_factors, private_core.auth_accounts,
        private_core.auth_verifications, private_core.auth_rate_limits,
        private_core.system_initialization_state, private_core.role_grants,
        private_core.users RESTART IDENTITY CASCADE`);
      await client.query("RESET ROLE");
      await client.query("SET ROLE audit_owner");
      await client.query("TRUNCATE TABLE audit.audit_events RESTART IDENTITY");
      await client.query("RESET ROLE");
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }
    // M04-00: the service seals every revision in the creation transaction,
    // so 005 must follow 003/004 after the truncate above.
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
    const ownerSecret = genSecret();
    const owner = await authService.bootstrapOwner({
      email: "owner@infobanglibali.test",
      name: "Wayan Owner",
      password: "OwnerStrongPassword!99",
      totpSecret: ownerSecret,
      backupCodes: ["OWNR-QA-11111"],
    });
    const adminSecret = genSecret();
    await authService.provisionFirstAdmin({
      ownerUserId: owner.userId,
      email: "admin1@infobanglibali.test",
      name: "Made Admin",
      password: "Admin1StrongPassword!99",
      totpSecret: adminSecret,
      backupCodes: ["ADMN-QA-11111"],
      grant: { role: "admin", scopeType: "org", scopeKey: "org" },
    });
    ownerCookie = await login(
      "owner@infobanglibali.test",
      "OwnerStrongPassword!99",
      ownerSecret,
    );
    adminCookie = await login(
      "admin1@infobanglibali.test",
      "Admin1StrongPassword!99",
      adminSecret,
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([migratorPool?.end(), cmsPool?.end()]);
  });

  it("requires authentication and same origin on mutations", async () => {
    const anon = await listArticlesRoute(req("/api/v1/articles?scope=all"));
    expect(anon.status).toBe(401);
    const forged = await createArticleRoute(
      req("/api/v1/articles", {
        method: "POST",
        cookie: adminCookie,
        origin: "https://evil.test",
        body: { slug: "evil-1", deskScopeKey: "desk:bangli", title: "Evil" },
      }),
    );
    expect(forged.status).toBe(403);
  });

  it("creates, lists, reads, saves, previews and diffs through HTTP", async () => {
    const createdRes = await createArticleRoute(
      req("/api/v1/articles", {
        method: "POST",
        cookie: adminCookie,
        body: {
          slug: "api-draft-1",
          deskScopeKey: "desk:bangli",
          title: "API draft",
        },
      }),
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get("cache-control")).toContain("no-store");
    const created = (
      (await createdRes.json()) as {
        data: { id: string; workingRevisionId: string };
      }
    ).data;

    const bad = await createArticleRoute(
      req("/api/v1/articles", {
        method: "POST",
        cookie: adminCookie,
        body: {
          slug: "BAD",
          deskScopeKey: "desk:bangli",
          title: "x",
          isPublished: true,
        },
      }),
    );
    expect(bad.status).toBe(422);

    const listed = await listArticlesRoute(
      req("/api/v1/articles?scope=all&limit=5", { cookie: adminCookie }),
    );
    expect(listed.status).toBe(200);

    const fetched = await getArticleRoute(
      req(`/api/v1/articles/${created.id}`, { cookie: adminCookie }),
      {
        params: Promise.resolve({ id: created.id }),
      },
    );
    expect(fetched.status).toBe(200);

    expect(
      await saveRevisionStatus(
        created.id,
        undefined,
        {
          expectedVersion: 1,
          baseRevisionId: created.workingRevisionId,
          content: docV1("x"),
          metadata: { title: "x" },
        },
        adminCookie,
      ),
    ).toBe(400);

    expect(
      await saveRevisionStatus(
        created.id,
        "9",
        {
          expectedVersion: 1,
          baseRevisionId: created.workingRevisionId,
          content: docV1("x"),
          metadata: { title: "x" },
        },
        adminCookie,
      ),
    ).toBe(400);

    const savedRes = await saveRevisionRoute(
      req(`/api/v1/articles/${created.id}/revisions`, {
        method: "POST",
        cookie: adminCookie,
        ifMatch: "1",
        body: {
          expectedVersion: 1,
          baseRevisionId: created.workingRevisionId,
          content: docV1("Isi."),
          metadata: { title: "API draft" },
        },
      }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(savedRes.status).toBe(201);
    const savedBody = (await savedRes.json()) as {
      data: { revisionNo: number; version: number };
    };
    expect(savedBody.data.revisionNo).toBe(2);

    expect(
      await saveRevisionStatus(
        created.id,
        "1",
        {
          expectedVersion: 1,
          baseRevisionId: created.workingRevisionId,
          content: docV1("Stale."),
          metadata: { title: "API draft" },
        },
        adminCookie,
      ),
    ).toBe(409);

    const preview = await getPreviewRoute(
      req(`/api/v1/articles/${created.id}/preview`, { cookie: adminCookie }),
      {
        params: Promise.resolve({ id: created.id }),
      },
    );
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toContain("private, no-store");

    const diff = await diffRoute(
      req(`/api/v1/articles/${created.id}/diff?from=1&to=2`, {
        cookie: adminCookie,
      }),
      {
        params: Promise.resolve({ id: created.id }),
      },
    );
    expect(diff.status).toBe(200);

    const missingRes = await getArticleRoute(
      req(`/api/v1/articles/${created.id}`, { cookie: ownerCookie }),
      {
        params: Promise.resolve({ id: "00000000-0000-0000-0000-000000000000" }),
      },
    );
    expect(missingRes.status).toBe(404);
  });

  it("denies owner content routes and cross-article references", async () => {
    const createdRes = await createArticleRoute(
      req("/api/v1/articles", {
        method: "POST",
        cookie: adminCookie,
        body: { slug: "owner-deny-1", deskScopeKey: "desk:bangli", title: "D" },
      }),
    );
    expect(createdRes.status).toBe(201);
    const created = ((await createdRes.json()) as { data: { id: string } })
      .data;
    const deniedRes = await getPreviewRoute(
      req(`/api/v1/articles/${created.id}/preview`, { cookie: ownerCookie }),
      {
        params: Promise.resolve({ id: created.id }),
      },
    );
    expect(deniedRes.status).toBe(403);
    const otherRes = await diffRoute(
      req(
        `/api/v1/articles/00000000-0000-0000-0000-000000000000/diff?from=1&to=2`,
        { cookie: adminCookie },
      ),
      {
        params: Promise.resolve({ id: "00000000-0000-0000-0000-000000000000" }),
      },
    );
    expect(otherRes.status).toBe(404);
  });
});
