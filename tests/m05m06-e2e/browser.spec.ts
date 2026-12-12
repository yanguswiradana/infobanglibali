import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";

/**
 * Batch 2 Lane G — real-browser E2E probes.
 *
 * Actors authenticate with synthetic seeded sessions against the disposable
 * PostgreSQL/S3Mock stack provisioned by global-setup.ts. No production data,
 * paid services or M07 public activation is exercised.
 */

type ActorName = "owner" | "admin1" | "admin2" | "staff1" | "staff2";

interface Runtime {
  http: { cms: string; worker: string; scanner: string };
  auth: {
    secret: string;
    cookieName: string;
    tokens: Record<ActorName, string>;
  };
  db: { adminUrl: string };
}

let cachedRuntime: Runtime | null = null;

function runtimeConfig(): Runtime {
  if (!cachedRuntime) {
    cachedRuntime = JSON.parse(
      readFileSync(
        path.resolve(import.meta.dirname, "../../.e2e/m05m06-runtime.json"),
        "utf8",
      ),
    ) as Runtime;
  }
  return cachedRuntime;
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWM4IadxQk6DAUIBACAWBDmCyun5AAAAAElFTkSuQmCC",
  "base64",
);
const SYNTHETIC_INFECTED_PNG = Buffer.concat([
  PNG_1X1,
  Buffer.from("SYNTHETIC-EICAR-MARKER", "ascii"),
]);

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function signedSessionValue(actor: ActorName): string {
  const runtime = runtimeConfig();
  const token = runtime.auth.tokens[actor];
  const signature = createHmac("sha256", runtime.auth.secret)
    .update(token)
    .digest("base64");
  return encodeURIComponent(`${token}.${signature}`);
}

async function actorContext(
  browser: Browser,
  testInfo: TestInfo,
  actor: ActorName,
): Promise<{ context: BrowserContext; page: Page }> {
  const projectUse = testInfo.project.use as {
    viewport?: { width: number; height: number };
    isMobile?: boolean;
    hasTouch?: boolean;
  };
  const runtime = runtimeConfig();
  const context = await browser.newContext({
    baseURL: runtime.http.cms,
    viewport: projectUse.viewport ?? { width: 1920, height: 1080 },
    locale: "id-ID",
    timezoneId: "Asia/Makassar",
    extraHTTPHeaders: {
      origin: runtime.http.cms,
      referer: `${runtime.http.cms}/`,
    },
    ...(projectUse.isMobile ? { isMobile: true } : {}),
    ...(projectUse.hasTouch ? { hasTouch: true } : {}),
  });
  await context.addCookies([
    {
      name: runtime.auth.cookieName,
      value: signedSessionValue(actor),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const page = await context.newPage();
  return { context, page };
}

async function jsonData<T>(
  request: import("@playwright/test").APIResponse,
): Promise<T> {
  const body = (await request.json()) as { data?: T; error?: unknown };
  if (!request.ok() || !body.data) {
    throw new Error(
      `Request failed ${request.status()}: ${JSON.stringify(body.error ?? body)}`,
    );
  }
  return body.data;
}

async function createArticle(
  request: APIRequestContext,
  prefix: string,
): Promise<{ id: string; slug: string }> {
  const slug = `${prefix}-${randomUUID().slice(0, 8)}`;
  const response = await request.post("/api/v1/articles", {
    data: {
      slug,
      deskScopeKey: "desk:bangli",
      title: `Sintetis ${prefix}`,
      summary: "Data sintetis untuk E2E Batch 2.",
      articleType: "news",
    },
  });
  const data = await jsonData<{ id: string }>(response);
  return { id: data.id, slug };
}

interface UploadResult {
  assetId: string;
  intentId: string;
}

async function uploadAsset(
  request: APIRequestContext,
  bytes: Buffer,
  name: string,
): Promise<UploadResult> {
  const checksum = sha256(bytes);
  const intentResponse = await request.post("/api/v1/media/uploads", {
    data: {
      expectedBytes: bytes.length,
      expectedFormat: "png",
      expectedChecksum: checksum,
      kind: "image",
      deskScopeKey: "desk:bangli",
    },
  });
  const intent = await jsonData<{
    id: string;
    uploadUrl: string;
    uploadMethod: string;
  }>(intentResponse);

  const put = await request.fetch(intent.uploadUrl, {
    method: intent.uploadMethod,
    headers: { "content-type": "application/octet-stream" },
    data: bytes,
  });
  expect(put.status(), `S3Mock PUT for ${name}`).toBe(200);

  const finalizeResponse = await request.post(
    `/api/v1/media/uploads/${intent.id}/finalize`,
    {
      headers: { "idempotency-key": `e2e-finalize-${randomUUID()}` },
      data: {},
    },
  );
  const finalized = await jsonData<{ asset: { id: string } }>(finalizeResponse);
  return { assetId: finalized.asset.id, intentId: intent.id };
}

async function mediaState(
  request: APIRequestContext,
  assetId: string,
): Promise<string> {
  const response = await request.get(`/api/v1/media/${assetId}`);
  if (!response.ok()) return `http-${response.status()}`;
  return (await jsonData<{ state: string }>(response)).state;
}

async function mediaDiagnostics(assetId: string): Promise<string> {
  const { Client } = await import("pg");
  const runtime = runtimeConfig();
  const client = new Client({ connectionString: runtime.db.adminUrl });
  try {
    await client.connect();
    const result = await client.query(
      `SELECT j.state AS job_state, j.last_error, a.state AS asset_state
         FROM private_core.media_processing_jobs j
         JOIN private_core.media_assets a ON a.id = j.asset_id
        WHERE j.asset_id = $1
        ORDER BY j.created_at DESC LIMIT 1`,
      [assetId],
    );
    return JSON.stringify(result.rows[0] ?? null);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function waitForMediaState(
  request: APIRequestContext,
  assetId: string,
  expected: string,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "unknown";
  while (Date.now() < deadline) {
    last = await mediaState(request, assetId);
    if (last === expected) return;
    if (["rejected", "failed", "ready"].includes(last) && last !== expected) {
      throw new Error(
        `Media ${assetId} reached ${last}, expected ${expected}: ${await mediaDiagnostics(assetId)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw new Error(`Timed out waiting for media ${assetId}: last=${last}`);
}

async function queryDb<T extends Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const { Client } = await import("pg");
  const runtime = runtimeConfig();
  const client = new Client({ connectionString: runtime.db.adminUrl });
  try {
    await client.connect();
    const result = await client.query(sql, params);
    return result.rows as T[];
  } finally {
    await client.end().catch(() => undefined);
  }
}

test.describe("M05/M06 browser matrix", () => {
  test("synthetic sessions authenticate staff, admin and owner", async ({
    browser,
  }, testInfo) => {
    for (const actor of ["staff1", "admin1", "owner"] as ActorName[]) {
      const { context, page } = await actorContext(browser, testInfo, actor);
      await page.goto("/berita");
      await expect(page.getByRole("heading", { name: "Berita" })).toBeVisible();
      expect(new URL(page.url()).pathname).not.toBe("/masuk");
      await context.close();
    }
  });

  test("owner is read-only on media and taxonomy; staff/admin surfaces differ", async ({
    browser,
  }, testInfo) => {
    const owner = await actorContext(browser, testInfo, "owner");
    await owner.page.goto("/media");
    await expect(
      owner.page.getByRole("heading", { name: "Pustaka media" }),
    ).toBeVisible();
    await expect(owner.page.getByText("Mode hanya-baca.")).toBeVisible();
    await expect(
      owner.page.getByRole("button", { name: "Unggah media" }),
    ).toBeDisabled();

    await owner.page.goto("/taksonomi");
    await expect(
      owner.page.getByRole("heading", { name: "Taksonomi" }),
    ).toBeVisible();
    await expect(
      owner.page.getByText("Peran aktif: Owner (baca saja)."),
    ).toBeVisible();
    await owner.context.close();

    const staff = await actorContext(browser, testInfo, "staff1");
    await staff.page.goto("/media");
    await expect(
      staff.page.getByRole("button", { name: "Unggah media" }),
    ).toBeEnabled();
    await staff.page.goto("/taksonomi");
    await expect(
      staff.page.getByText("Peran aktif: Staf (baca + usul)."),
    ).toBeVisible();
    await staff.context.close();

    const admin = await actorContext(browser, testInfo, "admin1");
    await admin.page.goto("/taksonomi");
    await expect(
      admin.page.getByText("Peran aktif: Admin (kelola)."),
    ).toBeVisible();
    await admin.context.close();
  });

  test("owner mutation attempts are denied by the server", async ({
    browser,
  }, testInfo) => {
    const { context, page } = await actorContext(browser, testInfo, "owner");
    const response = await page.request.post("/api/v1/media/uploads", {
      data: {
        expectedBytes: PNG_1X1.length,
        expectedFormat: "png",
        expectedChecksum: sha256(PNG_1X1),
        kind: "image",
        deskScopeKey: "desk:bangli",
      },
    });
    expect([401, 403]).toContain(response.status());
    await context.close();
  });

  test("staff uploads, worker processes, preview is authorized and scoped", async ({
    browser,
  }, testInfo) => {
    const staff1 = await actorContext(browser, testInfo, "staff1");
    const uploaded = await uploadAsset(
      staff1.page.request,
      PNG_1X1,
      "clean.png",
    );
    await waitForMediaState(staff1.page.request, uploaded.assetId, "ready");

    const preview = await staff1.page.request.get(
      `/api/v1/media/${uploaded.assetId}/preview`,
    );
    expect(preview.status()).toBe(200);
    const headers = preview.headers();
    expect(headers["cache-control"]).toContain("no-store");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["content-disposition"]).toContain("attachment");
    expect(headers["content-type"]).toBe("image/png");

    const owner = await actorContext(browser, testInfo, "owner");
    const ownerPreview = await owner.page.request.get(
      `/api/v1/media/${uploaded.assetId}/preview`,
    );
    // Owner is read-only, not blind: org scope may view, but cannot mutate.
    expect(ownerPreview.status()).toBe(200);
    await owner.context.close();

    const staff2 = await actorContext(browser, testInfo, "staff2");
    const foreignPreview = await staff2.page.request.get(
      `/api/v1/media/${uploaded.assetId}/preview`,
    );
    expect([403, 404]).toContain(foreignPreview.status());
    await staff2.context.close();

    await staff1.context.close();
  });

  test("synthetic infected upload is rejected and never becomes ready", async ({
    browser,
  }, testInfo) => {
    const staff = await actorContext(browser, testInfo, "staff1");
    const uploaded = await uploadAsset(
      staff.page.request,
      SYNTHETIC_INFECTED_PNG,
      "infected.png",
    );
    await waitForMediaState(staff.page.request, uploaded.assetId, "rejected");
    await expect
      .poll(() => mediaState(staff.page.request, uploaded.assetId), {
        timeout: 10_000,
      })
      .toBe("rejected");
    await staff.context.close();
  });

  test("cross-staff draft access is denied without disclosure", async ({
    browser,
  }, testInfo) => {
    const staff1 = await actorContext(browser, testInfo, "staff1");
    const article = await createArticle(staff1.page.request, "rahasia-staf");

    const staff2 = await actorContext(browser, testInfo, "staff2");
    const api = await staff2.page.request.get(`/api/v1/articles/${article.id}`);
    expect([403, 404]).toContain(api.status());

    await staff2.page.goto(`/berita/${article.id}`);
    await expect(
      staff2.page.getByRole("heading", { name: "Halaman tidak tersedia" }),
    ).toBeVisible();
    await expect(staff2.page.getByText(`Sintetis rahasia-staf`)).toHaveCount(0);

    await staff2.context.close();
    await staff1.context.close();
  });

  test("unsafe upload declaration is rejected before any object write", async ({
    browser,
  }, testInfo) => {
    const staff = await actorContext(browser, testInfo, "staff1");
    const response = await staff.page.request.post("/api/v1/media/uploads", {
      data: {
        expectedBytes: 32,
        expectedFormat: "svg",
        expectedChecksum: sha256(Buffer.from("<svg/>")),
        kind: "image",
        deskScopeKey: "desk:bangli",
      },
    });
    expect(response.status()).toBe(422);
    await staff.context.close();
  });

  test(
    "staff creates, seals references and submits a draft through the studio API",
    async ({ browser }, testInfo) => {
      const staff = await actorContext(browser, testInfo, "staff1");
      const admin = await actorContext(browser, testInfo, "admin1");

      const category = await jsonData<{ id: string }>(
        await admin.page.request.post("/api/v1/taxonomy/categories", {
          data: {
            slug: `kategori-e2e-${randomUUID().slice(0, 8)}`,
            name: `Kategori E2E ${randomUUID().slice(0, 4)}`,
          },
        }),
      );
      const tag = await jsonData<{ id: string }>(
        await admin.page.request.post("/api/v1/taxonomy/tags", {
          data: {
            slug: `tag-e2e-${randomUUID().slice(0, 8)}`,
            name: `Tag E2E ${randomUUID().slice(0, 4)}`,
          },
        }),
      );

      const slug = `studio-e2e-${randomUUID().slice(0, 8)}`;
      const title = `Studio E2E ${slug}`;
      const created = await jsonData<{ id: string }>(
        await staff.page.request.post("/api/v1/articles", {
          data: {
            slug,
            deskScopeKey: "desk:bangli",
            title,
            summary: "Data sintetis studio E2E.",
            articleType: "news",
          },
        }),
      );

      const uploaded = await uploadAsset(
        staff.page.request,
        PNG_1X1,
        "studio.png",
      );
      await waitForMediaState(staff.page.request, uploaded.assetId, "ready");
      const [binding] = await queryDb<{
        version: number;
        checksum: string;
        license: string;
        credit: string;
        alt_text: string;
        variant_id: string;
        variant_checksum: string;
      }>(
        `SELECT a.version, a.checksum, a.license, a.credit, a.alt_text,
              v.id AS variant_id, v.checksum AS variant_checksum
         FROM private_core.media_assets a
         JOIN private_core.media_variants v ON v.asset_id = a.id
        WHERE a.id = $1 AND v.state = 'ready'
        ORDER BY v.asset_version DESC LIMIT 1`,
        [uploaded.assetId],
      );
      const metadata = await jsonData<{ version: number }>(
        await staff.page.request.patch(`/api/v1/media/${uploaded.assetId}`, {
          headers: { "if-match": String(binding!.version) },
          data: {
            license: "CC-BY 4.0",
            credit: "Fotografer Sintetis E2E",
            altText: "Ilustrasi sintetis studio",
            caption: "Keterangan sintetis",
          },
        }),
      );

      const articleBefore = await jsonData<{ version: number }>(
        await staff.page.request.get(`/api/v1/articles/${created.id}`),
      );
      const preview = await jsonData<{
        id: string;
        revisionNo: number;
        content: unknown;
        title: string;
        summary: string;
        seoTitle: string;
        seoDescription: string;
        articleType: string;
        riskFlags: string[];
        embargoAt: string | null;
      }>(
        await staff.page.request.get(`/api/v1/articles/${created.id}/preview`),
      );
      const saved = await jsonData<{ id: string; revisionNo: number }>(
        await staff.page.request.post(
          `/api/v1/articles/${created.id}/revisions`,
          {
            headers: {
              "if-match": String(articleBefore.version),
              "content-type": "application/json",
            },
            data: {
              expectedVersion: articleBefore.version,
              baseRevisionId: preview.id,
              content: preview.content,
              metadata: {
                title: preview.title,
                summary: `${preview.summary} (referensi)`,
                seoTitle: preview.seoTitle,
                seoDescription: preview.seoDescription,
                articleType: preview.articleType,
                riskFlags: preview.riskFlags,
                embargoAt: preview.embargoAt,
              },
              references: {
                media: [
                  {
                    asset: uploaded.assetId,
                    version: metadata.version,
                    variant: binding!.variant_id,
                    checksum: binding!.variant_checksum,
                    license: "CC-BY 4.0",
                    credit: "Fotografer Sintetis E2E",
                    alt: "Ilustrasi sintetis studio",
                    caption: "Keterangan sintetis",
                    sourceNote: "",
                  },
                ],
                taxonomy: {
                  categories: [{ termId: category.id, isPrimary: true }],
                  regions: [],
                  tags: [tag.id],
                },
              },
            },
          },
        ),
      );
      expect(saved.id).toBeTruthy();

      const articleAfter = await jsonData<{ version: number }>(
        await staff.page.request.get(`/api/v1/articles/${created.id}`),
      );
      const submit = await staff.page.request.post(
        `/api/v1/articles/${created.id}/submit`,
        {
          headers: {
            "if-match": String(articleAfter.version),
            "content-type": "application/json",
          },
          data: {
            expectedVersion: articleAfter.version,
            revisionId: saved.id,
          },
        },
      );
      expect(submit.status()).toBe(200);

      await staff.page.goto(`/berita/${created.id}`);
      await expect(staff.page.getByRole("tab", { name: "Tulis" })).toBeVisible({
        timeout: 15_000,
      });
      await staff.page.getByRole("tab", { name: "Pratinjau" }).click();
      await expect(
        staff.page.getByRole("heading", { name: title }),
      ).toBeVisible();

      const publish = await staff.page.request.post(
        `/api/v1/articles/${created.id}/publish`,
        {
          headers: {
            "idempotency-key": `e2e-${randomUUID()}`,
            "if-match": String(articleAfter.version),
            "content-type": "application/json",
          },
          data: { revisionId: saved.id },
        },
      );
      expect([403, 409, 422]).toContain(publish.status());

      await admin.context.close();
      await staff.context.close();
    },
    90_000,
  );

  test("admin review/merge surfaces load and owner is denied", async ({
    browser,
  }, testInfo) => {
    const admin = await actorContext(browser, testInfo, "admin1");
    await admin.page.goto("/editorial/tinjauan");
    await expect(
      admin.page.getByRole("heading", { name: "Antrean tinjauan admin" }),
    ).toBeVisible();
    await admin.page.goto("/taksonomi");
    await expect(admin.page.getByRole("tab", { name: "Gabung" })).toBeVisible();
    await admin.context.close();

    const owner = await actorContext(browser, testInfo, "owner");
    await owner.page.goto("/editorial/tinjauan");
    await expect(owner.page.getByText("Akses dibatasi").first()).toBeVisible();
    await owner.context.close();
  });

  test(
    "staff attaches and classifies through the wired studio pickers, saves, previews and submits",
    async ({ browser }, testInfo) => {
      const staff = await actorContext(browser, testInfo, "staff1");
      const admin = await actorContext(browser, testInfo, "admin1");

      const categoryName = `Kategori UI ${randomUUID().slice(0, 5)}`;
      const tagName = `Tag UI ${randomUUID().slice(0, 5)}`;
      const regionName = `Wilayah UI ${randomUUID().slice(0, 5)}`;
      await jsonData(
        await admin.page.request.post("/api/v1/taxonomy/categories", {
          data: {
            slug: `kategori-ui-${randomUUID().slice(0, 8)}`,
            name: categoryName,
          },
        }),
      );
      await jsonData(
        await admin.page.request.post("/api/v1/taxonomy/tags", {
          data: {
            slug: `tag-ui-${randomUUID().slice(0, 8)}`,
            name: tagName,
          },
        }),
      );
      await jsonData(
        await admin.page.request.post("/api/v1/taxonomy/regions", {
          data: {
            slug: `wilayah-ui-${randomUUID().slice(0, 8)}`,
            name: regionName,
            adminCode: `E2E${randomUUID().slice(0, 6)}`,
          },
        }),
      );

      const uploaded = await uploadAsset(
        staff.page.request,
        PNG_1X1,
        "picker.png",
      );
      await waitForMediaState(staff.page.request, uploaded.assetId, "ready");
      const [asset] = await queryDb<{ version: number }>(
        "SELECT version FROM private_core.media_assets WHERE id = $1",
        [uploaded.assetId],
      );
      await jsonData(
        await staff.page.request.patch(`/api/v1/media/${uploaded.assetId}`, {
          headers: { "if-match": String(asset!.version) },
          data: {
            license: "CC-BY 4.0",
            credit: "Fotografer Sintetis UI",
            altText: "Ilustrasi sintetis picker",
            caption: `Keterangan Picker ${randomUUID().slice(0, 4)}`,
          },
        }),
      );

      const caption = await queryDb<{ caption: string }>(
        "SELECT caption FROM private_core.media_assets WHERE id = $1",
        [uploaded.assetId],
      );
      const title = "Sintetis picker";
      const created = await createArticle(staff.page.request, "picker");
      const articleId = created.id;
      await staff.page.goto(`/berita/${articleId}`);

      const mediaSection = staff.page.getByRole("region", {
        name: "Pilih media",
      });
      await expect(mediaSection).toBeVisible({ timeout: 15_000 });
      const mediaChoice = mediaSection
        .locator("label")
        .filter({ hasText: caption[0]!.caption })
        .locator('input[type="checkbox"]');
      await expect(mediaChoice).toBeEnabled({ timeout: 15_000 });
      await mediaChoice.check();

      const taxonomySection = staff.page.getByRole("region", {
        name: "Klasifikasi taksonomi",
      });
      await taxonomySection.getByRole("radio", { name: categoryName }).check();
      await taxonomySection.getByRole("radio", { name: regionName }).check();
      await taxonomySection.getByRole("checkbox", { name: tagName }).check();

      const bodyEditor = staff.page.getByLabel("Isi artikel");
      await bodyEditor.click();
      await staff.page.keyboard.type(
        "Paragraf sintetis tambahan untuk revisi.",
      );

      await staff.page.getByRole("button", { name: "Simpan revisi" }).click();
      await expect(staff.page.getByText(/Tersimpan/).first()).toBeVisible({
        timeout: 20_000,
      });
      const [savedRefs] = await queryDb<{
        integrity_version: string;
        media: number;
        categories: number;
        tags: number;
      }>(
        `SELECT r.integrity_version,
                (SELECT count(*)::int FROM private_core.revision_media m WHERE m.revision_id = a.working_revision_id) AS media,
                (SELECT count(*)::int FROM private_core.revision_categories c WHERE c.revision_id = a.working_revision_id) AS categories,
                (SELECT count(*)::int FROM private_core.revision_tags t WHERE t.revision_id = a.working_revision_id) AS tags
           FROM private_core.articles a
           JOIN private_core.article_revisions r ON r.id = a.working_revision_id
          WHERE a.id = $1`,
        [articleId],
      );
      console.log(`E2E saved-refs=${JSON.stringify(savedRefs)}`);

      const [firstRevision] = await queryDb<{ revision_no: number }>(
        `SELECT r.revision_no::int AS revision_no FROM private_core.articles a
           JOIN private_core.article_revisions r ON r.id = a.working_revision_id
          WHERE a.id = $1`,
        [articleId],
      );
      await taxonomySection.getByRole("checkbox", { name: tagName }).uncheck();
      await staff.page.getByRole("button", { name: "Simpan revisi" }).click();
      await expect(staff.page.getByText(/Tersimpan/).first()).toBeVisible({
        timeout: 20_000,
      });
      const [secondRevision] = await queryDb<{ revision_no: number }>(
        `SELECT r.revision_no::int AS revision_no FROM private_core.articles a
           JOIN private_core.article_revisions r ON r.id = a.working_revision_id
          WHERE a.id = $1`,
        [articleId],
      );
      expect(secondRevision!.revision_no).toBeGreaterThan(
        firstRevision!.revision_no,
      );

      await staff.page.getByRole("tab", { name: "Pratinjau" }).click();
      await expect(
        staff.page.getByRole("heading", { name: title }),
      ).toBeVisible();

      const article = await jsonData<{ version: number }>(
        await staff.page.request.get(`/api/v1/articles/${articleId}`),
      );
      const preview = await jsonData<{ id: string }>(
        await staff.page.request.get(`/api/v1/articles/${articleId}/preview`),
      );
      const submit = await staff.page.request.post(
        `/api/v1/articles/${articleId}/submit`,
        {
          headers: {
            "if-match": String(article.version),
            "content-type": "application/json",
          },
          data: { expectedVersion: article.version, revisionId: preview.id },
        },
      );
      expect(submit.status()).toBe(200);

      const publish = await staff.page.request.post(
        `/api/v1/articles/${articleId}/publish`,
        {
          headers: {
            "idempotency-key": `e2e-ui-${randomUUID()}`,
            "if-match": String(article.version),
            "content-type": "application/json",
          },
          data: { revisionId: preview.id },
        },
      );
      expect([403, 409, 422]).toContain(publish.status());

      const approval = await admin.page.request.post(
        `/api/v1/articles/${articleId}/approvals`,
        {
          headers: { "content-type": "application/json" },
          data: { revisionId: preview.id, factsVerified: true },
        },
      );
      expect([200, 201, 409]).toContain(approval.status());
      console.log(`E2E approval-body=${await approval.text()}`);
      const approvalState = await admin.page.request.get(
        `/api/v1/articles/${articleId}/approvals?revisionId=${preview.id}`,
      );
      console.log(`E2E approval-state=${await approvalState.text()}`);
      const [approvalRows] = await queryDb<{
        n: number;
        state: string | null;
      }>(
        `SELECT (SELECT count(*)::int FROM private_core.approvals WHERE article_id = $1) AS n,
                (SELECT review_state FROM private_core.revision_workflow WHERE revision_id = $2) AS state`,
        [articleId, preview.id],
      );
      console.log(`E2E approval-rows=${JSON.stringify(approvalRows)}`);

      await queryDb<{ id: string }>(
        "UPDATE private_core.media_assets SET state = 'archived', updated_at = now() WHERE id = $1 RETURNING id",
        [uploaded.assetId],
      );

      const adminPublish = await admin.page.request.post(
        `/api/v1/articles/${articleId}/publish`,
        {
          headers: {
            "idempotency-key": `e2e-ui-admin-${randomUUID()}`,
            "if-match": String(article.version),
            "content-type": "application/json",
          },
          data: { revisionId: preview.id },
        },
      );
      const [revisionRow] = await queryDb<{
        integrity_version: string;
        sealed_digest: string | null;
      }>(
        `SELECT integrity_version, sealed_digest FROM private_core.article_revisions
          WHERE id = $1`,
        [preview.id],
      );
      const [refs] = await queryDb<{
        media: number;
        categories: number;
        tags: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM private_core.revision_media WHERE revision_id = $1) AS media,
           (SELECT count(*)::int FROM private_core.revision_categories WHERE revision_id = $1) AS categories,
           (SELECT count(*)::int FROM private_core.revision_tags WHERE revision_id = $1) AS tags`,
        [preview.id],
      );
      const adminPublishBody = await adminPublish.text();
      console.log(
        JSON.stringify({
          staffPublish: publish.status(),
          approval: approval.status(),
          adminPublish: adminPublish.status(),
          revision: revisionRow,
          refs,
          body: adminPublishBody.slice(0, 300),
        }),
      );
      expect(adminPublish.status()).toBe(409);
      expect(adminPublishBody).toContain("MEDIA_BLOCKED");

      const [blockedAudit] = await queryDb<{ count: number }>(
        `SELECT count(*)::int AS count FROM audit.audit_events
          WHERE action = 'publication.gate.blocked' AND target_id = $1`,
        [articleId],
      );
      expect(blockedAudit!.count).toBeGreaterThanOrEqual(1);
      const [gateOutbox] = await queryDb<{ count: number }>(
        `SELECT count(*)::int AS count FROM private_core.outbox
          WHERE event_type = 'integrity.gate' AND aggregate_id = $1`,
        [articleId],
      );
      expect(gateOutbox!.count).toBeGreaterThanOrEqual(1);

      const publicRoute = await staff.page.request.get(
        `/api/v1/public/articles/${articleId}`,
      );
      expect(publicRoute.status()).toBe(404);

      await admin.context.close();
      await staff.context.close();
    },
    120_000,
  );

  test("M07 public activation endpoints remain unavailable", async ({
    browser,
  }, testInfo) => {
    const staff = await actorContext(browser, testInfo, "staff1");
    for (const path of [
      "/api/v1/public/articles",
      "/api/v1/public/articles/00000000-0000-4000-8000-000000000000",
    ]) {
      const response = await staff.page.request.get(path);
      expect(response.status()).toBe(404);
    }
    await staff.context.close();
  });

  test("keyboard-only navigation reaches the upload trigger on desktop", async ({
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium");
    const staff = await actorContext(browser, testInfo, "staff1");
    await staff.page.goto("/media");
    const upload = staff.page.getByRole("button", { name: "Unggah media" });
    await expect(upload).toBeEnabled();
    await upload.focus();
    await staff.page.keyboard.press("Enter");
    await expect(
      staff.page
        .getByRole("dialog")
        .getByRole("heading", { name: "Unggah media" }),
    ).toBeVisible();
    await staff.page.keyboard.press("Escape");
    await staff.context.close();
  });
});
