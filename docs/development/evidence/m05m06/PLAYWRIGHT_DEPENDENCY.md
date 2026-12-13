# Playwright dependency evidence (Lane G, Batch 2)

Date: 2026-12-12. Authorized scope: `@playwright/test` devDependency, Chromium only,
repo-local browser E2E for M05/M06. No paid services, no external browser clouds.

## Selection

| Field         | Value                                                                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Package       | `@playwright/test`                                                                                                                                                                                                                         |
| Exact version | `1.65.2`                                                                                                                                                                                                                                   |
| License       | Apache-2.0 (`playwright`, `playwright-core` also Apache-2.0)                                                                                                                                                                               |
| Published     | 2026-12-01T17:55:19Z (11 days old at selection; satisfies `.npmrc` `min-release-age=7`)                                                                                                                                                    |
| Engines       | `node >=20` (repo runs Node 26.x)                                                                                                                                                                                                          |
| Registry      | `https://registry.npmjs.org/@playwright/test`                                                                                                                                                                                              |
| Advisories    | OSV query for `@playwright/test@1.65.2`, `playwright@1.65.2`, `playwright-core@1.65.2`: **no advisories**. `pnpm audit --audit-level high`: only the pre-existing low `minimatch` advisory via `typescript-eslint`; no Playwright finding. |

`1.66.0` was rejected: published 2026-12-10, younger than the 7-day release-age
policy. `1.65.2` is the newest stable satisfying all gates.

## Browser install

- Installed with `PLAYWRIGHT_BROWSERS_PATH=0 pnpm exec playwright install chromium`.
- Downloaded: Chromium 159.0.8154.6 (`chromium-1255`), headless shell
  (`chromium_headless_shell-1255`), Playwright `ffmpeg-1013`, `winldd-1007`.
- Location: `node_modules/.pnpm/playwright-core@1.65.2/.../.local-browsers`
  (repo-local via `PLAYWRIGHT_BROWSERS_PATH=0`; ignored by git under `node_modules/`).
- Firefox/WebKit were not installed and are not used.

## Lockfile

`pnpm-lock.yaml` pins `@playwright/test@1.65.2` with `playwright@1.65.2` and
`playwright-core@1.65.2`; no other runtime dependency was added. `pnpm install`
reported: "Lockfile passes supply-chain policies".

## Test-only boundaries

The E2E harness provisions disposable PostgreSQL and S3Mock containers, a
synthetic scanner, a local CMS dev server and a local media worker. All fixtures
are synthetic; no production credentials, real client data, paid services or
M07 public activation are involved. Session cookies are seeded for synthetic
actors only and are never written to tracked files.
