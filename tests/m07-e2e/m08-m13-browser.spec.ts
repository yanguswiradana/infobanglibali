import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";

type ActorName = "owner" | "admin1" | "admin2" | "staff1" | "staff2";

interface Runtime {
  http: { cms: string; portal: string; worker: string; scanner: string };
  auth: {
    secret: string;
    cookieName: string;
    tokens: Record<ActorName, string>;
  };
}

let cachedRuntime: Runtime | null = null;

function runtimeConfig(): Runtime {
  if (!cachedRuntime) {
    cachedRuntime = JSON.parse(
      readFileSync(
        path.resolve(import.meta.dirname, "../../.e2e/m07-runtime.json"),
        "utf8",
      ),
    ) as Runtime;
  }
  return cachedRuntime;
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
    viewport: projectUse.viewport ?? { width: 1280, height: 800 },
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

test.describe("M08-M13 Portal & CMS UI + Accessibility Audit", () => {
  test("portal public routes render with landmarks, zero pageerrors, and zero horizontal overflow", async ({
    page,
  }) => {
    const runtime = runtimeConfig();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    for (const route of [
      "/",
      "/cari?q=bangli",
      "/pengaduan",
      "/legal/tentang-kami",
    ]) {
      const res = await page.goto(`${runtime.http.portal}${route}`);
      expect(res?.status()).toBeLessThan(500);
      await expect(page.locator("main").first()).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.locator("h1").first()).toBeVisible({ timeout: 15_000 });

      const overflow = await page.evaluate(() => {
        return (
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth + 1
        );
      });
      expect(overflow).toBe(false);
    }

    expect(errors).toEqual([]);
  });

  test("CMS /operasional renders M10-M12 panels for owner, enforces RBAC for staff, and submits advertiser", async ({
    browser,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "desktop-chromium",
      "CMS operasional interactive test runs on desktop-chromium",
    );

    const owner = await actorContext(browser, testInfo, "owner");
    const ownerErrors: string[] = [];
    owner.page.on("pageerror", (err) => ownerErrors.push(err.message));

    await owner.page.goto("/operasional");
    await expect(
      owner.page.getByRole("heading", {
        name: "Operasional, Iklan & Integritas",
        level: 1,
      }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      owner.page.getByRole("heading", { name: "Manajemen Iklan (M10)" }),
    ).toBeVisible();
    await expect(
      owner.page.getByRole("heading", {
        name: "Pengaturan Operasional & Maintenance (M11)",
      }),
    ).toBeVisible();
    await expect(
      owner.page.getByRole("heading", {
        name: "Monitoring Integritas Konten (M12)",
      }),
    ).toBeVisible();

    await owner.page.getByLabel("Nama Pengiklan").fill("Warung Batur E2E");
    await owner.page.getByLabel("Kontak / Email").fill("ads@batur.test");
    await owner.page.getByRole("button", { name: "Tambah Pengiklan" }).click();
    await expect(owner.page.getByRole("status")).toContainText(
      "Pengiklan berhasil ditambahkan.",
    );

    expect(ownerErrors).toEqual([]);
    await owner.context.close();

    const staff = await actorContext(browser, testInfo, "staff1");
    await staff.page.goto("/operasional");
    await expect(
      staff.page.getByRole("heading", { name: "Akses ditolak" }),
    ).toBeVisible({ timeout: 15_000 });
    await staff.context.close();
  });
});
