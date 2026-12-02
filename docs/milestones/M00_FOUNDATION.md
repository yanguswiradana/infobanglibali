# M00 — Foundation
Status: NOT STARTED. P0. Owner: development team. Dependencies: Approved scope/architecture and explicit start.
## Tasks
FND-01 verify versions/licenses/providers with dated official sources; FND-02 establish pnpm apps/portal,cms,worker and package exports/import boundaries; FND-03 disposable PostgreSQL/storage emulator and env templates; FND-04 CI lint/type/unit/build, dependency/secret/SAST checks where supported; FND-05 separate DB roles and test public deny private/write, document dev/staging/prod.
## Exit and acceptance
No feature implementation. No production credentials or deployment. Demonstrate separate build targets, frozen lockfile, reproducible local setup, CI evidence and SEC-10/19; record provider blockers.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.