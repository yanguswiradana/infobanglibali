# M07 — Publishing, homepage and navigation
Status: IN PROGRESS on feature/m07-publication-layout (M07 authorized). P0. Owner: development team. Dependencies: M04/M05/M06.
## Tasks
PUB-01 integrate public projection with exact revision and media eligibility; PUB-02 typed fixed-shell section registry; PUB-03 manual/automatic/hybrid curation and navigation; PUB-04 protected preview and independent approval; PUB-05 breaking expiry, audited rollback and cache reconciliation.
## Exit and acceptance
Only eligible published articles/media; draft preview no-store, no raw scripts, invalid refs safe fallback; expiry enforced server-side; atomic publish and urgent purge verified. SEC-05/10/11. No public production launch.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.