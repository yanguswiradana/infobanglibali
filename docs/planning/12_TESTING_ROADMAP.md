# Testing and development roadmap
Decision: milestone-based delivery, security from day one. P0 scope is professional core news portal/CMS; P1 regional expansion and advanced tools; P2 AI assistant/reader accounts and optional features. No launch date or effort commitment before staffing and estimates.
| Milestone | Deliverable | Exit gate |
|---|---|---|
| M00 | monorepo, CI, dev/staging foundations, threat model | lint/type/test/build, secret scan, environments documented |
| M01 | auth/RBAC/role switch | MFA, deny-by-default, actor audit, escalation tests |
| M02 | adaptive CMS workspace | role-scoped navigation/tasks, accessible shell |
| M03 | article studio | typed editor, autosave, conflict/revision tests |
| M04 | workflow | independent approvals, schedule/embargo/freeze tests |
| M05 | media | quarantine, scan, variants, reference protection |
| M06 | taxonomy | hierarchy, aliases, redirects, published isolation |
| M07 | publishing/homepage/nav | atomic snapshots, preview, rollback, cache tests |
| M08 | public portal and legal | responsive articles/sections, identity, correction/privacy flows |
| M09 | search/SEO | relevance corpus, sitemap/schema, performance tests |
| M10 | ads | controlled creatives, disclosure, expiry |
| M11 | analytics/social/administration | privacy gates, settings, integrations, monitoring |
| M12 | integrity monitoring | independent scan, alerts, freeze/restore drill |
| M13 | QA/hardening | E2E, accessibility, load, DAST, threat model review |
| M14 | deployment/handover | backup restore, rollback, client UAT and sign-off |
Dependencies: M03 needs M01/M02; M04 needs M03; M07 needs M04/M05/M06; security controls implemented throughout, not deferred to M12. P1 after launch: regional destination profiles, events, UMKM, citizen reporting, updates, encyclopedia, richer multimedia, optional AI suggestions. P2 after validation: semantic/AI assistant, reader accounts, newsletter, push and personalization.
Testing: Vitest unit/domain transitions; integration real PostgreSQL and storage test doubles plus staging provider contracts; Playwright E2E with distinct actors and mobile; accessibility automated + manual; malicious uploads/URLs, CSRF/XSS/IDOR, role-switch/revocation, published-only leakage, concurrency and idempotency; load test agreed representative traffic; CI CodeQL/Dependabot/Gitleaks and staging OWASP ZAP candidate. No claim tools enabled yet. Each milestone branch/PR, acceptance criteria, test evidence, security review, docs and progress update. Launch gate: client UAT, verified company/legal/brand, restore drill, no unresolved critical/high issues unless explicitly accepted by accountable owner, monitoring/incident ownership and rollback ready.