# Security verification plan
Target ASVS Level 2 applicable controls; map exact current version/control IDs during M00 official-source review. This is test specification, not executed evidence.
| Test ID | Scenario | Expected | Milestone |
|---|---|---|---|
| SEC-01 | Login without MFA, brute force, expired session | deny/rate limit | M01 |
| SEC-02 | Switch to unauthorized tier/role/scope, fixed Admin/Staff account switching, Owner return from lower active grant, stale tab, revoked grant/eligibility, self-grant, second-Owner creation, first-Admin reuse after suspension, cross-desk confirmation, and approval replay | deny unauthorized; allow authorized Owner return after step-up; audit | M01 |
| SEC-03 | Access other Staff draft or unassigned complaint by ID | deny without disclosure | M01/M08 |
| SEC-04 | Forged CSRF/origin on mutation | deny | M01 |
| SEC-05 | Script/HTML/unsafe URL in rich blocks, SEO/menu | reject or render inert | M03/M07 |
| SEC-06 | Same actor changes role then approves own revision | deny | M04 |
| SEC-07 | Schedule before embargo, revoke approval, freeze, duplicate job | no early/duplicate publication | M04 |
| SEC-08 | Oversized, disguised, malformed, SVG/polyglot upload; processed draft derivative URL | quarantine/reject unsafe files; no public draft bytes | M05 |
| SEC-09 | Embed arbitrary private IP URL or redirect | no server fetch | M03/M05 |
| SEC-10 | Actual runtime identities: private/ops reads, schema usage, writes, DDL, sequence, unauthorized app function, inheritance/SET ROLE, default ACL/new objects and cross-capability access | approved operations succeed; all unauthorized operations denied at DB; catalog evidence per DATABASE_PRIVILEGES | M00/M08 |
| SEC-11 | Draft URL, preview cache, invalidation after withdrawal | no leak; bounded purge/reconcile | M07/M08 |
| SEC-12 | Slug alias cycle, open redirect, category cycle | reject | M06 |
| SEC-13 | SQL-like query, unbounded filter, unsafe highlights | parameterized/bounded/escaped | M09 |
| SEC-14 | Expired ads, arbitrary script, unsafe domain, missing or same-actor campaign approvals | absent/rejected | M10 |
| SEC-15 | Unknown setting, secret read, feature bypass | reject/no exposure | M11 |
| SEC-16 | Simulated unexpected public link/metadata | independent alert; verified recovery | M12 |
| SEC-17 | Legitimate gambling news | not rejected on keyword alone | M03/M12 |
| SEC-18 | Tampered audit, sensitive logs | restricted append/redacted export | M12 |
| SEC-19 | Dependency/secret scan, staged DAST | report and triage | M00/M13 |
| SEC-20 | Restore backup and deployment rollback | measured RPO/RTO; safe recovery | M13/M14 |
Use synthetic fixtures, isolated environments; never attack live unrelated sites. Run unit/integration and browser negative tests with distinct actor identities. CI record command, commit, outcome, artifact and skipped reason. Track risk, owner, remediation and retest; critical exploit default release blocker, other high findings require documented accountable risk acceptance. Security controls are not certified or tested yet.