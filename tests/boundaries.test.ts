import path from "node:path";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  checkWorkspace,
  inspectPortalFile,
  inspectPortalManifest,
  toPortablePath,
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

function fixtureWorkspace(
  outerSource: string,
  innerSource: string,
  innerDependencies = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), "ibb-boundary-"));
  for (const [folder, name, dependencies, source] of [
    [
      "apps/portal",
      "@ibb/portal",
      { "@ibb/outer": "workspace:*" },
      "export {}",
    ],
    ["packages/outer", "@ibb/outer", {}, outerSource],
    ["packages/inner", "@ibb/inner", innerDependencies, innerSource],
    ["packages/db", "@ibb/db", {}, "export {}"],
  ] as const) {
    const directory = path.join(root, folder);
    mkdirSync(path.join(directory, "src"), { recursive: true });
    writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ name, dependencies }),
    );
    writeFileSync(path.join(directory, "src", "index.ts"), source);
  }
  try {
    return checkWorkspace(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("portal package boundary", () => {
  it("allows safe transitive workspace packages", () => {
    expect(
      fixtureWorkspace(
        'export { value } from "@ibb/inner";',
        "export const value = 1;",
      ),
    ).toEqual([]);
  });

  it("rejects privileged transitive workspace dependencies", () => {
    const errors = fixtureWorkspace(
      'export { value } from "@ibb/inner";',
      "export {}",
      { "@ibb/db": "workspace:*" },
    );
    expect(errors).toContain(
      "packages/inner/package.json declares forbidden dependency @ibb/db",
    );
  });

  it("rejects privileged npm aliases in reachable packages", () => {
    const errors = fixtureWorkspace(
      'export { value } from "@ibb/inner";',
      "export {}",
      { "@ibb/renamed": "npm:@ibb/db@0.0.0" },
    );
    expect(errors).toContain(
      "packages/inner/package.json declares forbidden dependency @ibb/renamed aliases @ibb/db",
    );
  });

  it("follows shared package re-exports without manifest declarations", () => {
    const errors = fixtureWorkspace(
      'export { value } from "@ibb/inner";',
      'export { value } from "@ibb/db/server";',
    );
    expect(
      errors.some((error) =>
        error.includes(
          "packages/inner/src/index.ts imports privileged module @ibb/db/server",
        ),
      ),
    ).toBe(true);
  });

  it("rejects privileged aliases inside reachable shared packages", () => {
    const errors = fixtureWorkspace(
      'export { value } from "@/../../db/src/server.js";',
      "export {}",
    );
    expect(
      errors.some((error) =>
        error.includes("packages/outer/src/index.ts imports privileged module"),
      ),
    ).toBe(true);
  });

  it("follows relative source imports into other shared packages", () => {
    const errors = fixtureWorkspace(
      'export { value } from "../../inner/src/index.js";',
      'export { value } from "../../db/src/server.js";',
    );
    expect(
      errors.some((error) =>
        error.includes("packages/inner/src/index.ts imports privileged module"),
      ),
    ).toBe(true);
  });
  it("checks the actual portal workspace", () => {
    expect(checkWorkspace(workspaceRoot)).toEqual([]);
  });

  it("normalizes native path separators to portable forward slashes", () => {
    const nativePath = ["packages", "inner", "src", "index.ts"].join(path.sep);
    expect(toPortablePath(nativePath)).toBe("packages/inner/src/index.ts");
    expect(toPortablePath("packages/inner/src/index.ts")).toBe(
      "packages/inner/src/index.ts",
    );
  });

  it("reports boundary violations with portable path separators", () => {
    const manifestErrors = fixtureWorkspace(
      'export { value } from "@ibb/inner";',
      "export {}",
      { "@ibb/db": "workspace:*" },
    );
    const sourceErrors = fixtureWorkspace(
      'export { value } from "@ibb/inner";',
      'export { value } from "@ibb/db/server";',
    );
    const errors = [...manifestErrors, ...sourceErrors];
    expect(errors.length).toBeGreaterThan(0);
    for (const error of errors) {
      expect(error).not.toContain("\\");
    }
    expect(manifestErrors).toContain(
      "packages/inner/package.json declares forbidden dependency @ibb/db",
    );
    expect(
      sourceErrors.some((error) =>
        error.includes(
          "packages/inner/src/index.ts imports privileged module @ibb/db/server",
        ),
      ),
    ).toBe(true);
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

  it("allows direct process.env configuration access", () => {
    expect(
      inspectPortalFile(
        portalFile,
        "const publicOrigin = process.env.NEXT_PUBLIC_SITE_URL;",
        workspaceRoot,
      ),
    ).toEqual([]);
  });

  it("allows direct static global object properties", () => {
    expect(
      inspectPortalFile(
        portalFile,
        "const currentUrl = globalThis.location.href;",
        workspaceRoot,
      ),
    ).toEqual([]);
  });

  it("allows safe static Object utilities", () => {
    expect(
      inspectPortalFile(
        portalFile,
        "const keys = Object.keys({ visible: true });",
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

  it.each([
    "module",
    "node:module",
    "process",
    "node:process",
    "vm",
    "node:vm",
    "child_process",
    "node:child_process",
    "worker_threads",
    "node:worker_threads",
    "inspector",
    "node:inspector",
    "node:inspector/promises",
    "repl",
    "node:repl",
    "cluster",
    "node:cluster",
  ])("rejects privileged runtime module import %s", (specifier) => {
    expect(
      inspectPortalFile(
        portalFile,
        `import runtime from "${specifier}"; runtime;`,
        workspaceRoot,
      ),
    ).toHaveLength(1);
  });

  it.each([
    "data:text/javascript,export default 1",
    "file:///workspace/apps/portal/private.js",
    "https://example.invalid/portal-module.js",
  ])("rejects external executable module URL %s", (specifier) => {
    expect(
      inspectPortalFile(
        portalFile,
        `await import("${specifier}");`,
        workspaceRoot,
      ),
    ).toHaveLength(1);
  });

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
      "aliased process object",
      'const runtime = process; const loader = runtime.getBuiltinModule("module");',
    ],
    [
      "globalThis process object",
      'const loader = globalThis.process.getBuiltinModule("module");',
    ],
    [
      "computed globalThis process object",
      'const loader = globalThis["process"].getBuiltinModule("module");',
    ],
    [
      "computed process and loader names",
      'const runtime = globalThis["pro" + "cess"]; const { ["getBuiltin" + "Module"]: getBuiltins } = runtime; const load = getBuiltins("module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "computed global Function loader",
      'const runtime = globalThis["Function"]("return process")(); const key = ["getBuiltin", "Module"].join(""); const load = runtime[key]("module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "computed global eval loader",
      'const runtime = globalThis["eval"]("process"); const key = ["getBuiltin", "Module"].join(""); const load = runtime[key]("module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "aliased node:process loader",
      'import runtime from "node:process"; const key = ["getBuiltin", "Module"].join(""); const load = runtime[key]("module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "global object alias",
      'const root = globalThis; const runtime = root.process; runtime.getBuiltinModule("module");',
    ],
    [
      "globalThis self alias",
      'const root = globalThis["globalThis"]; const key = ["pro", "cess"].join(""); const runtime = root[key]; const loaderKey = ["getBuiltin", "Module"].join(""); const load = runtime[loaderKey]("module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "globalThis valueOf alias",
      'const root = globalThis.valueOf(); const runtime = root.process; runtime.getBuiltinModule("module");',
    ],
    [
      "reflective Function and process loader",
      'const functionCtor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Object), "constructor").value; const runtime = functionCtor("return process")(); const getBuiltins = Object.getOwnPropertyDescriptor(runtime, "getBuiltinModule").value; const load = getBuiltins.call(runtime, "module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "computed reflective Function and process loader",
      'const get = ["getOwn", "PropertyDescriptor"].join(""); const getProto = ["getPrototype", "Of"].join(""); const ctorKey = ["construc", "tor"].join(""); const functionCtor = Object[get](Object[getProto](Object), ctorKey).value; const runtime = functionCtor("return process")(); const getBuiltins = Object[get](runtime, ["getBuiltin", "Module"].join("")).value; const load = getBuiltins.call(runtime, "module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "Object prototype Function loader",
      'const constructorKey = ["construc", "tor"].join(""); const functionCtor = Object.__proto__[constructorKey]; const runtime = functionCtor("return process")(); const loaderKey = ["getBuiltin", "Module"].join(""); const load = runtime[loaderKey]("module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "computed Object prototype Function loader",
      'const prototypeKey = ["pro", "totype"].join(""); const constructorKey = ["construc", "tor"].join(""); const functionCtor = Object[prototypeKey][constructorKey]; const runtime = functionCtor("return process")();',
    ],
    ["dynamic global object property", "const runtime = window[globalKey];"],
    [
      "aliased process.getBuiltinModule",
      'const getBuiltinModule = process.getBuiltinModule; getBuiltinModule("module");',
    ],
    [
      "destructured process.getBuiltinModule",
      'const { getBuiltinModule } = process; const { createRequire } = getBuiltinModule("module"); const load = createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "aliased destructured process.getBuiltinModule",
      'const { getBuiltinModule: getBuiltins } = process; const load = getBuiltins("module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "computed destructured process.getBuiltinModule",
      'const { ["getBuiltinModule"]: getBuiltins } = process; const load = getBuiltins("module").createRequire(import.meta.url); load("../../../../packages/db/src/server.js");',
    ],
    [
      "computed process.getBuiltinModule",
      'const load = process["getBuiltinModule"]("module"); load("../../../../packages/db/src/server.js");',
    ],
    [
      "Reflect.get loader access",
      'const getBuiltinModule = Reflect.get(process, "getBuiltinModule"); const load = getBuiltinModule("module"); load("../../../../packages/db/src/server.js");',
    ],
    [
      "module.require",
      'module.require("../../../../packages/db/src/server.js");',
    ],
    [
      "computed module.require alias",
      'const key = "require"; module[key]("../../../../packages/db/src/server.js");',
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
