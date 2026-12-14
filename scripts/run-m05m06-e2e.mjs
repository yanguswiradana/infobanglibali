import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * Lane G — repo-local browser E2E runner (M05/M06).
 *
 * Uses the pinned Chromium build. The default is a repo-local install
 * (PLAYWRIGHT_BROWSERS_PATH=0); CI supplies its cache path.
 * Provisioning, migrations, synthetic seeds,
 * S3Mock, CMS dev server and media worker are handled by the Playwright
 * global-setup/global-teardown scripts.
 */
const repoRoot = path.resolve(import.meta.dirname, "..");
const cli = path.join(repoRoot, "node_modules/@playwright/test/cli.js");
const config = path.join(repoRoot, "tests/m05m06-e2e/playwright.config.ts");

/**
 * Fixed-command runner. Commands are literals selected by the `tool` key —
 * never interpolated from user input — so there is no shell-injection
 * surface. Windows needs cmd.exe for .cmd shims; POSIX executes directly.
 * No `shell: true` anywhere.
 */
function runTool(tool, args) {
  const invocation =
    tool === "pnpm"
      ? process.platform === "win32"
        ? { command: "cmd.exe", argv: ["/d", "/s", "/c", "pnpm", ...args] }
        : { command: "pnpm", argv: args }
      : { command: process.execPath, argv: args };
  const result = spawnSync(invocation.command, invocation.argv, {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function run(command, args) {
  if (command !== "pnpm" && command !== process.execPath) {
    throw new Error(`Refused to execute non-allowlisted command: ${command}`);
  }
  return runTool(command === "pnpm" ? "pnpm" : "node", args);
}

if (process.env.E2E_SKIP_BUILD !== "1") {
  run("pnpm", ["-r", "--filter", "./packages/*", "--if-present", "build"]);
  run("pnpm", ["--filter", "@ibb/worker", "build"]);
}

const result = spawnSync(
  process.execPath,
  [cli, "test", "--config", config, ...process.argv.slice(2)],
  {
    cwd: repoRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? "0",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
);
process.exit(result.status ?? 1);
