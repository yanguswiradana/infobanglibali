import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

interface PackageManifest {
  name: string;
  exports?: Record<string, { types?: string; import?: string } | string>;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface TsConfig {
  extends?: string;
  compilerOptions?: Record<string, unknown>;
}

const workspaceRoot = path.resolve(import.meta.dirname, "..");

function readJson<T>(relativePath: string): T {
  return JSON.parse(
    readFileSync(path.join(workspaceRoot, relativePath), "utf8"),
  ) as T;
}

function listWorkspaceDirs(group: "packages" | "apps"): string[] {
  const base = path.join(workspaceRoot, group);
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${group}/${entry.name}`)
    .sort();
}

describe("workspace typecheck and dependency ordering", () => {
  it("builds workspace packages before recursive typecheck in root scripts", () => {
    const rootPkg = readJson<PackageManifest>("package.json");
    const typecheckCmd = rootPkg.scripts?.typecheck ?? "";
    expect(typecheckCmd).toContain('pnpm --filter "./packages/*" build');
    expect(typecheckCmd).toContain("pnpm --recursive --if-present typecheck");
    expect(
      typecheckCmd.indexOf('pnpm --filter "./packages/*" build'),
    ).toBeLessThan(
      typecheckCmd.indexOf("pnpm --recursive --if-present typecheck"),
    );
  });

  it("preserves strict TypeScript baseline and does not track generated dist artifacts", () => {
    const baseTsConfig = readJson<TsConfig>("tsconfig.base.json");
    expect(baseTsConfig.compilerOptions?.strict).toBe(true);
    expect(baseTsConfig.compilerOptions?.noUncheckedIndexedAccess).toBe(true);
    expect(baseTsConfig.compilerOptions?.exactOptionalPropertyTypes).toBe(true);
    expect(baseTsConfig.compilerOptions?.declaration).toBe(true);

    const trackedGenerated = execFileSync(
      "git",
      [
        "ls-files",
        "**/dist/**",
        "**/.next/**",
        "*.tsbuildinfo",
        "**/*.tsbuildinfo",
      ],
      { cwd: workspaceRoot, encoding: "utf8" },
    ).trim();
    expect(trackedGenerated).toBe("");
  });

  it("ensures every workspace package with dist exports builds cleanly and has an acyclic dependency graph", () => {
    const packageDirs = listWorkspaceDirs("packages");
    const appDirs = listWorkspaceDirs("apps");
    const allManifests = new Map<
      string,
      { dir: string; manifest: PackageManifest }
    >();

    for (const dir of [...packageDirs, ...appDirs]) {
      const manifest = readJson<PackageManifest>(`${dir}/package.json`);
      allManifests.set(manifest.name, { dir, manifest });
    }

    for (const dir of packageDirs) {
      const manifest = readJson<PackageManifest>(`${dir}/package.json`);
      const tsconfig = readJson<TsConfig>(`${dir}/tsconfig.json`);
      expect(manifest.scripts?.build).toBe("tsc -p tsconfig.json");
      expect(manifest.scripts?.typecheck).toBe("tsc -p tsconfig.json --noEmit");
      expect(tsconfig.extends).toBe("../../tsconfig.base.json");
      expect(tsconfig.compilerOptions?.outDir).toBe("dist");

      for (const target of Object.values(manifest.exports ?? {})) {
        if (typeof target === "object" && target?.types) {
          expect(target.types.startsWith("./dist/")).toBe(true);
        }
      }
    }

    // Verify all workspace:* references exist and have no cycles
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const topoPackageDirs: string[] = [];

    function visit(pkgName: string) {
      if (visited.has(pkgName)) return;
      if (visiting.has(pkgName)) {
        throw new Error(`Cyclic workspace dependency detected at ${pkgName}`);
      }
      visiting.add(pkgName);
      const entry = allManifests.get(pkgName);
      expect(entry, `Missing workspace package ${pkgName}`).toBeDefined();
      const deps = {
        ...entry!.manifest.dependencies,
        ...entry!.manifest.devDependencies,
      };
      for (const [depName, depVersion] of Object.entries(deps)) {
        if (depVersion.startsWith("workspace:")) {
          expect(allManifests.has(depName)).toBe(true);
          visit(depName);
        }
      }
      visiting.delete(pkgName);
      visited.add(pkgName);
      if (entry!.dir.startsWith("packages/")) {
        topoPackageDirs.push(entry!.dir);
      }
    }

    for (const pkgName of allManifests.keys()) {
      visit(pkgName);
    }

    // Build workspace packages cleanly in topological order via tsc and verify emitted declarations
    const tscBin = path.join(workspaceRoot, "node_modules/typescript/bin/tsc");
    for (const dir of topoPackageDirs) {
      execFileSync(
        process.execPath,
        [tscBin, "-p", path.join(workspaceRoot, dir, "tsconfig.json")],
        {
          cwd: workspaceRoot,
          encoding: "utf8",
          stdio: "pipe",
        },
      );
    }
    for (const dir of packageDirs) {
      const manifest = readJson<PackageManifest>(`${dir}/package.json`);
      for (const target of Object.values(manifest.exports ?? {})) {
        if (typeof target === "object" && target?.types) {
          const declPath = path.join(workspaceRoot, dir, target.types);
          expect(
            existsSync(declPath),
            `Expected declaration ${declPath} to be emitted by package build`,
          ).toBe(true);
        }
      }
    }
  });
});
