# M10 — Advertising
Status: NOT STARTED. P0. Owner: development team. Dependencies: M05/M07/M08.
## Tasks
ADS-01 advertiser/campaign/slot registry; ADS-02 approved media and HTTPS destinations, distinct independent commercial and editorial safety approvals bound to campaign revision; ADS-03 responsive reserved slots and sponsored disclosure; ADS-04 expiry, pause, aggregate impressions/clicks.
## Exit and acceptance
Reject prohibited or unsafe destinations and arbitrary scripts; expired/paused creatives absent; paid content visibly labeled; commercial campaign assignees (`admin` or `staff` with explicit commercial module assignment) cannot publish editorial content or activate an unapproved campaign without separate commercial (`owner` or designated commercial approver) and independent editorial safety (`admin`) approvals. SEC-14. Client ad policy/rates pending.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.