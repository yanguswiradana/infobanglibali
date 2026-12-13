import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * M07 publication & layout browser E2E.
 *
 * Mirrors the M05/M06 harness: one disposable stack per run (PostgreSQL,
 * S3Mock, synthetic scanner, CMS dev server on 3213, media worker, portal dev
 * server on 3214). No production data, paid services or external network.
 */
const evidenceDir = path.resolve(
  import.meta.dirname,
  "../../docs/development/evidence/m07",
);

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  outputDir: path.join(evidenceDir, "playwright-artifacts"),
  globalSetup: "./global-setup.ts",
  globalTeardown: "./global-teardown.ts",
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: path.join(evidenceDir, "playwright-report"),
        open: "never",
      },
    ],
  ],
  use: {
    baseURL: "http://127.0.0.1:3213",
    headless: true,
    locale: "id-ID",
    timezoneId: "Asia/Makassar",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "desktop-chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1920, height: 1080 },
      },
    },
    {
      name: "mobile-chromium",
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 390, height: 844 },
        browserName: "chromium",
      },
    },
  ],
});
