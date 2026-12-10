import { describe, expect, it } from "vitest";
import {
  assertAuthorizedScopeCommand,
  scopeVariables,
  selectLocalEnvironment,
} from "../scripts/local-env-scope.mjs";
import {
  quoteWindowsArgument,
  resolveSpawnPlan,
} from "../scripts/with-local-env.mjs";

const local = Object.fromEntries(
  [...new Set(Object.values(scopeVariables).flat())].map((key) => [
    key,
    `synthetic-${key}`,
  ]),
);
const inherited = {
  PATH: "/usr/bin",
  DATABASE_URL: "inherited-database",
  CMS_RUNTIME_DATABASE_URL: "inherited-cms",
  POSTGRES_PASSWORD: "inherited-admin",
  PGPASSWORD: "inherited-pg",
};

describe("local credential scopes", () => {
  it("limits administrative credentials to the privilege suite command", () => {
    expect(() =>
      assertAuthorizedScopeCommand("database-test", "node", [
        "node_modules/vitest/vitest.mjs",
        "run",
        "tests/database-privileges.test.ts",
      ]),
    ).not.toThrow();
    expect(() =>
      assertAuthorizedScopeCommand("database-test", "node", [
        "apps/portal/server.js",
      ]),
    ).toThrow("Administrative local credentials");
  });
  it.each(Object.entries(scopeVariables))(
    "passes only %s credentials",
    (scope, allowed) => {
      const environment = selectLocalEnvironment(scope, inherited, local);
      expect(environment.PATH).toBe("/usr/bin");
      for (const key of Object.keys(local)) {
        expect(key in environment).toBe(allowed.includes(key));
      }
      expect(environment).not.toHaveProperty("DATABASE_URL");
      expect(environment).not.toHaveProperty("POSTGRES_PASSWORD");
      expect(environment).not.toHaveProperty("PGPASSWORD");
    },
  );

  it("keeps administrative access in the database test scope only", () => {
    expect(
      selectLocalEnvironment("database-test", inherited, local),
    ).toHaveProperty("ADMIN_DATABASE_URL");
    for (const scope of Object.keys(scopeVariables).filter(
      (name) => name !== "database-test",
    )) {
      expect(
        selectLocalEnvironment(scope, inherited, local),
      ).not.toHaveProperty("ADMIN_DATABASE_URL");
    }
  });

  it("rejects unknown scopes and missing scoped credentials", () => {
    expect(() => selectLocalEnvironment("all", inherited, local)).toThrow(
      "Unknown local credential scope",
    );
    expect(() => selectLocalEnvironment("portal", inherited, {})).toThrow(
      "Missing local PORTAL_READER_DATABASE_URL",
    );
  });
});

describe("windows command-line quoting", () => {
  it("leaves arguments without whitespace or quotes untouched", () => {
    expect(quoteWindowsArgument("pnpm")).toBe("pnpm");
    expect(quoteWindowsArgument("--filter=@repo/cms")).toBe(
      "--filter=@repo/cms",
    );
    expect(quoteWindowsArgument("C:\\path\\")).toBe("C:\\path\\");
  });

  it("quotes arguments containing whitespace", () => {
    expect(quoteWindowsArgument("my pkg")).toBe('"my pkg"');
    expect(quoteWindowsArgument("a\tb")).toBe('"a\tb"');
  });

  it("escapes embedded quotes", () => {
    expect(quoteWindowsArgument('a"b')).toBe('"a\\"b"');
    expect(quoteWindowsArgument('say "hi"')).toBe('"say \\"hi\\""');
  });

  it("escapes backslashes that precede a quote", () => {
    expect(quoteWindowsArgument('a\\"b')).toBe('"a\\\\\\"b"');
  });

  it("doubles trailing backslashes inside quoted arguments", () => {
    expect(quoteWindowsArgument("C:\\a b\\\\")).toBe('"C:\\a b\\\\\\\\"');
  });

  it("quotes the empty argument", () => {
    expect(quoteWindowsArgument("")).toBe('""');
  });
});

describe("cross-platform spawn planning", () => {
  const windows = {
    platform: "win32",
    environment: {
      PATH: "",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    },
    cwd: "C:\\repo",
    fileExists: () => false,
  };

  it("keeps POSIX spawning direct and untouched", () => {
    expect(
      resolveSpawnPlan("pnpm", ["--version"], { platform: "linux" }),
    ).toEqual({
      file: "pnpm",
      args: ["--version"],
      windowsVerbatimArguments: false,
      shell: false,
    });
    expect(
      resolveSpawnPlan("pnpm.cmd", ["run", "build"], { platform: "darwin" }),
    ).toEqual({
      file: "pnpm.cmd",
      args: ["run", "build"],
      windowsVerbatimArguments: false,
      shell: false,
    });
  });

  it("spawns non-batch Windows commands directly", () => {
    expect(resolveSpawnPlan("node", ["app.js"], windows)).toEqual({
      file: "node",
      args: ["app.js"],
      windowsVerbatimArguments: false,
      shell: false,
    });
    expect(resolveSpawnPlan("C:\\tools\\node.exe", [], windows)).toEqual({
      file: "C:\\tools\\node.exe",
      args: [],
      windowsVerbatimArguments: false,
      shell: false,
    });
  });

  it("routes direct .cmd and .bat targets through the command interpreter", () => {
    expect(
      resolveSpawnPlan("C:\\tools\\pnpm.cmd", ["--version"], windows),
    ).toEqual({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '"C:\\tools\\pnpm.cmd --version"'],
      windowsVerbatimArguments: true,
      shell: false,
    });
    expect(resolveSpawnPlan("build.BAT", [], windows).args[3]).toBe(
      '"build.BAT"',
    );
  });

  it("routes extensionless Windows commands resolved to batch shims via PATH and PATHEXT", () => {
    const resolve = resolveSpawnPlan("pnpm", ["run", "my script"], {
      ...windows,
      environment: {
        ...windows.environment,
        PATH: "C:\\missing;C:\\tools",
      },
      fileExists: (candidate: string) =>
        candidate.toLowerCase() === "c:\\tools\\pnpm.cmd",
    });
    expect(resolve).toEqual({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '"C:\\tools\\pnpm.CMD run "my script""'],
      windowsVerbatimArguments: true,
      shell: false,
    });
  });

  it("keeps extensionless Windows commands direct when PATH resolves to an executable", () => {
    const resolve = resolveSpawnPlan("node", ["app.js"], {
      ...windows,
      environment: { ...windows.environment, PATH: "C:\\tools" },
      fileExists: (candidate: string) =>
        candidate.toLowerCase() === "c:\\tools\\node.exe",
    });
    expect(resolve).toEqual({
      file: "node",
      args: ["app.js"],
      windowsVerbatimArguments: false,
      shell: false,
    });
  });

  it("falls back to cmd.exe when ComSpec is unavailable", () => {
    expect(
      resolveSpawnPlan("build.cmd", [], {
        ...windows,
        environment: { PATH: "", PATHEXT: ".CMD" },
      }).file,
    ).toBe("cmd.exe");
  });

  it("quotes spaced batch targets and arguments for the interpreter", () => {
    const inner = '"C:\\Program Files\\pnpm.cmd" run "my script"';
    expect(
      resolveSpawnPlan(
        "C:\\Program Files\\pnpm.cmd",
        ["run", "my script"],
        windows,
      ).args[3],
    ).toBe(`"${inner}"`);
  });
});
