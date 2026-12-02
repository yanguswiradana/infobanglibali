# M14 — Deployment and handover
Status: NOT STARTED. P0. Owner: development team. Dependencies: M13 plus client gates.
## Tasks
REL-01 verify client UAT, legal and brand; REL-02 approved release/migrations/rollback; REL-03 training, runbooks and operational ownership; REL-04 explicit launch authorization.
## Exit and acceptance
Verified backup restore, monitored release, rollback path, contact roster, accepted scope, privacy and ad policies, client sign-off. No production action without explicit authorization. SEC-20.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.