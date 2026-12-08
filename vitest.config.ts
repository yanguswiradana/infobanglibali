import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "apps/cms/src"),
      "server-only": path.resolve(
        import.meta.dirname,
        "tests/stubs/server-only.ts",
      ),
    },
  },
  test: {
    include: ["tests/**/*.test.ts", "packages/**/*.test.ts"],
    server: {
      deps: {
        inline: ["@ibb/db", "@ibb/auth"],
      },
    },
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
