import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkWorkspace,
  inspectPortalFile,
  inspectPortalManifest,
} from "../scripts/check-boundaries.mjs";

const workspaceRoot = process.cwd();
const portalFile = path.join(
  workspaceRoot,
  "apps",
  "portal",
  "src",
  "app",
  "page.tsx",
);

describe("portal package boundary", () => {
  it("checks the actual portal workspace", () => {
    expect(checkWorkspace(workspaceRoot)).toEqual([]);
  });

  it("allows public-safe shared package imports", () => {
    expect(
      inspectPortalFile(
        portalFile,
        'import { value } from "@ibb/domain"; export { value } from "@ibb/content-renderer";',
        workspaceRoot,
      ),
    ).toEqual([]);
  });

  it.each(["@ibb/db", "@ibb/db/server", "@ibb/auth", "@ibb/auth/server"])(
    "rejects privileged package import %s",
    (specifier) => {
      expect(
        inspectPortalFile(
          portalFile,
          `import type { Boundary } from "${specifier}";`,
          workspaceRoot,
        ),
      ).toHaveLength(1);
    },
  );

  it("rejects relative traversal into CMS and privileged package source", () => {
    expect(
      inspectPortalFile(
        portalFile,
        'export { connection } from "../../../../packages/db/src/server.js";',
        workspaceRoot,
      ),
    ).toHaveLength(1);
    expect(
      inspectPortalFile(
        portalFile,
        'import "../../../cms/src/private.js";',
        workspaceRoot,
      ),
    ).toHaveLength(1);
  });

  it("rejects privileged path aliases and non-literal module loading", () => {
    expect(
      inspectPortalFile(
        portalFile,
        'import "@/../../cms/src/private.js";',
        workspaceRoot,
      ),
    ).toHaveLength(1);
    expect(
      inspectPortalFile(
        "/repo/apps/portal/next.config.ts",
        'import "@ibb/db/server";',
        workspaceRoot,
      ),
    ).toHaveLength(1);
    expect(
      inspectPortalFile(
        portalFile,
        'import "../../../../node_modules/@ibb/db/server.js";',
        workspaceRoot,
      ),
    ).toHaveLength(1);
    expect(
      inspectPortalFile(
        portalFile,
        'const moduleName = "@ibb/db"; await import(moduleName);',
        workspaceRoot,
      ),
    ).toHaveLength(1);
    expect(
      inspectPortalFile(
        portalFile,
        'import database = require("@ibb/db");',
        workspaceRoot,
      ),
    ).toHaveLength(1);
  });

  it.each([
    [
      "createRequire aliases",
      'import { createRequire as makeLoader } from "node:module"; const load = makeLoader(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "CommonJS module loader imports",
      'const { createRequire: makeLoader } = require("module"); const load = makeLoader(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "process.getBuiltinModule",
      'const loader = process.getBuiltinModule("module");',
    ],
    [
      "aliased process.getBuiltinModule",
      'const getBuiltinModule = process.getBuiltinModule; getBuiltinModule("module");',
    ],
    [
      "module.require",
      'module.require("../../../../packages/db/src/server.js");',
    ],
    [
      "aliased require",
      'const load = require; load("../../../../packages/db/src/server.js");',
    ],
    ["eval loader access", 'eval("require")("@ibb/db/server");'],
    [
      "Function constructor loader access",
      'new Function("return require")()("@ibb/db/server");',
    ],
  ])("rejects Node module loader escape via %s", (_name, sourceText) => {
    expect(
      inspectPortalFile(portalFile, sourceText, workspaceRoot),
    ).toHaveLength(1);
  });

  it("rejects privileged dependencies in the portal manifest", () => {
    expect(
      inspectPortalManifest({
        dependencies: {
          "@ibb/domain": "workspace:*",
          "@ibb/db": "workspace:*",
        },
      }),
    ).toContain("@ibb/db");
    expect(
      inspectPortalManifest({
        peerDependencies: { "@ibb/auth": "workspace:*" },
      }),
    ).toContain("@ibb/auth");
  });

  it("allows the approved portal package set", () => {
    expect(
      inspectPortalManifest({
        dependencies: {
          "@ibb/config": "workspace:*",
          "@ibb/content-renderer": "workspace:*",
          "@ibb/domain": "workspace:*",
          "@ibb/observability": "workspace:*",
          "@ibb/ui": "workspace:*",
          "@ibb/validation": "workspace:*",
        },
      }),
    ).toEqual([]);
  });
});
