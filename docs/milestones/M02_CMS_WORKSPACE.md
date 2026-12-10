# M02 — CMS workspace
Status: AUTHORIZED for local synthetic implementation; see ../decisions/M02_AUTHORIZATION.md. P0. Owner: development team. Dependencies: M01.
## Tasks
CMS-01 accessible responsive shell/sidebar and active role indicator; CMS-02 scoped dashboard, command palette and quick actions; CMS-03 assignment list/board/calendar and notification UI with safe placeholders until services ready.
## Exit and acceptance
Keyboard navigation, active-role changes refresh permissions, no hidden unauthorized data in payload; task completion never publishes; no fake operational metrics. Browser tests mobile and desktop.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.