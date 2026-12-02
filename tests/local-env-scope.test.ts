import { describe, expect, it } from "vitest";
import {
  assertAuthorizedScopeCommand,
  scopeVariables,
  selectLocalEnvironment,
} from "../scripts/local-env-scope.mjs";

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
