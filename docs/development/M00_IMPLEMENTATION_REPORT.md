# M00 implementation and review remediation report

**Approved main baseline:** `a62c167583b5c3dcea6a86a572cdd78b3923f998`  
**Branch:** `feature/m00-foundation`  
**Draft review:** [PR #6](https://github.com/yanguswiradana/infobanglibali/pull/6)  
**Remediation code commit:** `9896c6da3d5a8357e7d1f9064de41cdf533f1f03`  
**Verified:** 2026-12-02 (UTC)

M00 establishes three independently buildable applications (`apps/portal`, `apps/cms`, `apps/worker`), shared TypeScript packages, disposable PostgreSQL 18.7 and S3Mock, eight runtime database identities, a separate migration identity (nine application identities total), and least-privilege CI. The portal reads only the published projection. No product workflow, authentication, production deployment, paid provider, or client data is included. FND-01 through FND-05 are implemented for the approved M00 scope; M00 closure still requires independent review and owner merge.

## Independent review findings

| Finding | Resolution | Evidence and remaining limit |
| --- | --- | --- |
| M00-R01, high: transitive package boundary | The checker walks workspace dependencies and source imports/re-exports reachable from the portal, including package aliases and relative paths. It rejects privileged package dependencies and source references in reachable shared packages. | `pnpm test` passed 82 tests, including new transitive dependency, re-export, alias, and indirect source fixtures. Static checking is a guard, not a security sandbox; runtime and database identities remain separate. |
| M00-R02, medium: local credential isolation | The local environment wrapper now requires a named capability scope. Portal, CMS, each worker capability, migration, smoke, and database test receive explicit allowlists. Inherited database credentials are removed. Only the exact M00 database privilege suite command can request the local administrative URL. | Scope tests verify every allowlist and the admin restriction; `pnpm local:smoke` and `pnpm test:database` passed. Disposable PostgreSQL bootstrap still uses its local admin password inside the Compose PostgreSQL service. |
| M00-R03, medium: database evidence | Evidence collection asserts required catalog fields and denial results before writing the redacted artifact. Probe and pool cleanup failures now fail the suite. | `pnpm test:database` passed 12/12 against PostgreSQL 18.7. The evidence JSON contains 202 denied operations with SQLSTATE `42501` and one successful idempotent migration rerun. |
| M00-R04, low: environment files | Git ignores common `.env` variants, key/certificate files, and credential/secret JSON names; `.env.example` remains the safe tracked template. | `git check-ignore -v` confirmed local environment and credential examples are ignored; the generated `.env.local` remains ignored and mode `0600`. |
| M00-R05, low: dependency exception | The exact `cross-spawn@7.1.0` release-age exception remains narrow. Its official publication and patched advisory were verified, with a 2026-12-06 UTC review date and removal criteria recorded in `DEPENDENCY_VALIDATION.md`. | [Release](https://github.com/moxystudio/node-cross-spawn/releases/tag/v7.1.0), [registry](https://registry.npmjs.org/cross-spawn), [advisory](https://github.com/advisories/GHSA-ghv9-86vm-4v8m). `pnpm audit --audit-level high` passed with no known vulnerabilities. |

## Verification commands and results

| Command | Actual result |
| --- | --- |
| `pnpm format:check` | Passed. |
| `pnpm lint` | Passed. |
| `pnpm typecheck` | Passed; local Node 26.13.1 emitted an engine warning because the repository pins 26.14.0. |
| `pnpm test` | Passed, 82 unit and boundary tests. |
| `pnpm local:health` | Passed; disposable PostgreSQL and S3Mock healthy. |
| `pnpm local:smoke` | Passed using the `smoke` credential scope. |
| `pnpm test:database` | Passed, 12 PostgreSQL integration tests; redacted catalog and SQLSTATE evidence refreshed in `docs/development/evidence/M00_DATABASE_EVIDENCE.json`. Initial sandboxed attempt failed with loopback `EPERM`; rerun with permitted local service access passed. |
| `pnpm --filter @ibb/worker... build` | Passed on local Node 26.13.1. |
| `pnpm --filter @ibb/portal... build`, `pnpm --filter @ibb/cms... build` | Local Node 26.13.1 failed with Next.js TypeScript `--showConfig` parsing. Each build passed separately on pinned `node:26.14.0-bookworm-slim` using `node node_modules/next/dist/bin/next build`. Hosted CI uses pinned 26.14.0. |
| `pnpm audit --audit-level high` | Passed; no known vulnerabilities. |
| Pinned Gitleaks 8.30.1 `git --redact --no-banner --exit-code 1 .` | Passed; 130 commits scanned, no leaks found. |
| Pinned Semgrep CE 1.183.0 `semgrep scan --config p/default --error --metrics off` | Passed; 252 rules, 144 tracked files, zero findings. |
| `git diff --check` and `git diff --cached --check` | Passed. |

Pinned application build commands used `docker run --rm --volume /home/arcx/workspace/projects/infobanglibali:/workspace --workdir /workspace/apps/portal node:26.14.0-bookworm-slim node node_modules/next/dist/bin/next build` and the same command with `apps/cms`. The worker command above ran directly. Scanner commands used the pinned image digests in `.github/workflows/m00-foundation.yml` with the arguments shown in the table.

The PostgreSQL test suite validates positive and denied operations through real role connections, role inheritance and `SET ROLE`, default and newly created object privileges, sequences, functions, DDL, capability isolation, append-only audit, analytics ingest, and migration/runtime separation. The redacted catalog artifact is generated only after all required fields pass assertions.

## Hosted CI

The remediation code commit passed [PR run 46861081633](https://github.com/yanguswiradana/infobanglibali/actions/runs/46861081633) and [push run 46861071157](https://github.com/yanguswiradana/infobanglibali/actions/runs/46861071157), both at exact SHA `9896c6da3d5a8357e7d1f9064de41cdf533f1f03`. The workflow uses frozen lockfile installation, formatting, lint, types, unit and PostgreSQL integration tests, package boundary checks, independent builds, dependency audit, Gitleaks, and Semgrep CE. The final PR head after this report update is verified separately in the PR checks and handoff.

## Local setup, rollback, and M01 handoff

Use the exact pinned runtime and package manager in `DEPENDENCY_VALIDATION.md`, then follow `DEVELOPMENT_GUIDE.md`: `pnpm install --frozen-lockfile --strict-peer-dependencies`, `pnpm local:setup`, `pnpm local:up`, `pnpm local:health`, `pnpm local:smoke`, and `pnpm test:database`. `pnpm local:down` removes only the disposable M00 containers and data. To roll back the branch without changing main, close draft PR #6 and discard the feature branch after retaining this report and evidence; do not run a production database migration. No production or paid service was touched.

CodeQL upload remains unavailable for this private personal repository without an additional entitlement. Product browser E2E, production performance, deployed DAST, full product ASVS, and provider contracts are deferred because M00 has no corresponding product or deployed surface. The next milestone may validate Better Auth, active roles, MFA, and the approved RBAC contract, but this branch does not implement M01.
