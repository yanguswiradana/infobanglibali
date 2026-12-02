# M13 — QA and security hardening
Status: NOT STARTED. P0. Owner: development team. Dependencies: M00–M12.
## Tasks
QA-01 full E2E regressions; QA-02 ASVS mapping and security test plan; QA-03 accessibility/performance/load; QA-04 backup restore, rollback and UAT readiness.
## Exit and acceptance
Record all commands/results and limitations; no unresolved critical issues; high findings require accountable documented exception; verify actual recovery targets and performance on agreed environment. SEC-01–20.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.