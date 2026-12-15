import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const includeBrowsers = process.argv.includes("--all");

const staticTargets = [
  "apps/cms/.next",
  "apps/portal/.next",
  "apps/demo/.next",
  ".playwright-mcp",
  "docs/development/evidence/m07/playwright-artifacts",
  "docs/development/evidence/m07/playwright-report",
  "docs/development/evidence/m05m06/playwright-artifacts",
  "docs/development/evidence/m05m06/playwright-report",
];

function removeIfExists(relPath) {
  const fullPath = path.resolve(rootDir, relPath);
  if (!existsSync(fullPath)) return false;
  rmSync(fullPath, { recursive: true, force: true });
  console.log(`Removed: ${relPath}`);
  return true;
}

let removedCount = 0;
for (const target of staticTargets) {
  if (removeIfExists(target)) removedCount += 1;
}

if (includeBrowsers) {
  const pnpmDir = path.resolve(rootDir, "node_modules/.pnpm");
  if (existsSync(pnpmDir)) {
    for (const entry of readdirSync(pnpmDir)) {
      if (entry.startsWith("playwright-core@")) {
        const browsersRel = path.join(
          "node_modules/.pnpm",
          entry,
          "node_modules/playwright-core/.local-browsers",
        );
        if (removeIfExists(browsersRel)) removedCount += 1;
      }
    }
  }
}

console.log(`Cache cleanup complete (${removedCount} target(s) removed).`);
