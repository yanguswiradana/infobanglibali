# M01 — Auth/RBAC
Status: NOT STARTED. P0. Owner: development team. Dependencies: M00.
## Tasks
AUTH-01 invitation and account lifecycle; AUTH-02 MFA/recovery and secure sessions; AUTH-03 explicit grant registry and scope; AUTH-04 active role switch, step-up, rotation and epoch; AUTH-05 server DAL guards and actor audit.
## Exit and acceptance
Distinct test identities; lower roles fixed, higher authorized switch without logout and return from lower active role using account-level switch eligibility, no permission union, deny forged/revoked grants and cross-object reads. SEC-01–04; no shared accounts or prod secrets.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.