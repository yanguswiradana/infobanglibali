# M04 — Editorial Workflow
Status: NOT STARTED. P0. Owner: development team. Dependencies: M03.
## Tasks
WF-01 explicit transition registry and separate publication/revision state; WF-02 assignments, review queue and feedback; WF-03 revision-bound independent approval for standard/high-risk/breaking/sponsored; WF-04 scheduling, embargo and revalidation; WF-05 transactional publish domain, outbox and durable minimal freeze/epoch controls; WF-06 corrections/withdrawal.
## Exit and acceptance
Use synthetic projection fixture until M07 integrates eligible taxonomy/media. No public enablement. Freeze must be immediately available to a scoped authorized actor; unfreeze requires independent approval. Both must be audited and available through a restricted operational path before publish; M11 supplies full UI. Same actor cannot approve via role switch; schedule rechecks grants/freeze/embargo; idempotent publish; correction/retraction auditable. SEC-06/07/16.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.