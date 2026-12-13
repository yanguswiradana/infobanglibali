import nextPlugin from "@next/eslint-plugin-next";
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/.next/**",
      "**/dist/**",
      "**/coverage/**",
      "node_modules/**",
      "docs/development/evidence/m05m06/playwright-report/**",
      "docs/development/evidence/m05m06/playwright-artifacts/**",
    ],
  },
  js.configs.recommended,
  {
    languageOptions: {
      globals: {
        AbortSignal: "readonly",
        console: "readonly",
        fetch: "readonly",
        process: "readonly",
      },
    },
  },
  ...tseslint.configs.recommended,
  {
    files: ["apps/portal/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            "@ibb/auth",
            "@ibb/auth/*",
            "@ibb/db",
            "@ibb/db/*",
            "../../cms/*",
            "../../../cms/*",
          ],
        },
      ],
    },
  },
  {
    files: ["apps/**/*.{ts,tsx}"],
    plugins: { "@next/next": nextPlugin },
    settings: { next: { rootDir: ["apps/portal/", "apps/cms/"] } },
    rules: nextPlugin.configs.recommended.rules,
  },
);
