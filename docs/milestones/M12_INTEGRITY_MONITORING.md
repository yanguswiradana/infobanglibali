# M12 — Content integrity monitoring
Status: NOT STARTED. P0. Owner: development team. Dependencies: M04/M07–M11.
## Tasks
INT-01 approved snapshot manifest; INT-02 independent external public monitor; INT-03 redacted audit sink and alerts; INT-04 freeze/withdraw/purge/verified restore exercise.
## Exit and acceptance
Simulated unauthorized change detected, alert includes evidence, legitimate reporting not censored by keywords; recovery independently approved; measure detection latency and false positives. SEC-16–18.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.