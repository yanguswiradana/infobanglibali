# M11 — Administration, analytics and integrations
Status: NOT STARTED. P0. Owner: development team. Dependencies: M01/M07–M10.
## Tasks
OPS-01 typed settings and released feature flags; OPS-02 accessible branding presets; OPS-03 in-app/email notifications and outbox; OPS-04 privacy-aware basic analytics; OPS-05 integration status and redacted health; OPS-06 independent CMS maintenance/freeze and approved recovery.
## Exit and acceptance
Unknown keys denied, secrets inaccessible, consent gates optional tracking, email failure does not undo publish, CMS maintenance does not unnecessarily disable portal. SEC-15/07. No unapproved provider commitments.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.