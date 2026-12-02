# Development guide

Local M00 authorized for Codex CLI from merged remediation baseline per docs/decisions/M00_AUTHORIZATION.md. No later milestone authorized. Read AGENTS.md, docs/README.md, PRD, architecture, security, backlog and milestone. Use the pnpm workspace with `apps/portal`, `apps/cms`, `apps/worker` and shared packages per architecture. Local tools: Git, Node.js 26.14.0, pnpm 12.25.1, disposable PostgreSQL 18.7 and the S3-compatible S3Mock emulator; exact selections and source evidence are in [DEPENDENCY_VALIDATION.md](DEPENDENCY_VALIDATION.md). Synthetic fixtures only. Separate dev/staging/prod; never connect local scripts to production. `.env.example` contains names and dummy placeholders, not credentials.
Local setup uses Node 26.14.0 (see `.node-version`) and pnpm 12.25.1 (`packageManager`). Install Docker Compose v2 separately if it is not already available. From the repository root:

```sh
pnpm local:setup
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm local:up
pnpm local:health
pnpm local:smoke
```

`pnpm local:setup` creates random local-only credentials in ignored `.env.local` with mode `0600`; it never displays their values. Review the script before use. It leaves existing `.env.local` values untouched. Do not replace these with production credentials or real data. `pnpm local:up` starts only loopback-bound PostgreSQL and S3Mock containers. Run `pnpm local:down` to stop and remove the disposable containers and database state; setup can create fresh synthetic state again.

The credential wrapper requires a named scope: `node scripts/with-local-env.mjs <scope> <command>`. Available scopes are `portal`, `cms`, `worker-publisher`, `worker-media`, `worker-notification`, `analytics-ingest`, `audit-writer`, `integrity-reader`, `migration`, `database-test`, and `smoke`. Each receives only its own local connection URL. `database-test` alone receives the local administrative URL and all runtime URLs for privilege verification. PostgreSQL bootstrap reads `.env.local` through Docker Compose; the storage emulator receives no database credentials. Parent-process database credentials are removed before a scoped command starts.

`pnpm test` runs the portal workspace boundary scan against the actual app tree and unit tests for positive and negative import cases. The database privilege suite applies `infra/postgres/migrations/001-m00-privilege-probes.sql` twice through `db_migrator`; it is a synthetic owner-boundary migration for M00 only, not a product schema or production migration pipeline. Redacted statements and results are written to `docs/development/evidence/M00_DATABASE_EVIDENCE.json`.

Applicable M00 checks are `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:database`, `pnpm local:health`, `pnpm local:smoke`, independent `pnpm --filter @ibb/{portal,cms,worker}... build` commands, and `pnpm audit --audit-level high`. The `.github/workflows/m00-foundation.yml` workflow runs these on pushes and pull requests. Product browser E2E is deferred because M00 has no user flow; provider contract tests, production performance testing, DAST against a deployed service, and full product ASVS verification are also deferred to the milestones that create those surfaces. Record exact commands and actual outcomes; do not describe deferred or unrun checks as passed.
