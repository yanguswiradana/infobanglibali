# M03 — Article Studio
Status: NOT STARTED. P0. Owner: development team. Dependencies: M01/M02.
## Tasks
ART-01 immutable revision model and author/contributor tracking; ART-02 typed Tiptap editor and schema; ART-03 autosave with optimistic concurrency, recovery and conflict UI; ART-04 protected preview and structured diff; ART-05 safe shared renderer and integrity guard.
## Exit and acceptance
Draft stays private, stale save returns conflict, malicious block/link rejected, legitimate gambling journalism not blocked by keyword alone. Unit schema tests, real DB revision tests, E2E editor/preview, SEC-05/09/17.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.