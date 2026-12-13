# M05 — Media Management
Status: IN PROGRESS on feature/batch-02-media-taxonomy (Batch 2). P0. Owner: development team. Dependencies: M01/M03.
## Tasks
MED-01 scoped signed upload and quarantine finalize; MED-02 isolated scanner and Sharp reencode with limits; MED-03 attribution/license/alt/metadata; MED-04 immutable variants and dependency protection; MED-05 media library UI and archive.
## Exit and acceptance
Reject malicious/oversized/unsupported media, no raw public original, strip GPS, verify checksums, prevent deletion of referenced asset, private preview authorized; SEC-08/09. Provider contract tests after approval.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.