# M04 security review — Editorial Workflow

Reviewer: Lane E (independent, read-only + probe-owned). Scope: Wave 0 seal/
authz/resource + Wave 1 WF-01..WF-06, guard, schedules, publish, freeze,
UI shells. D024/MFA/RBAC/CSP/DB-isolation/immutability held throughout (no
auth-grant, session, MFA, policy or CSP files touched by implementation
lanes; portal reads no new tables; demo-isolation green).

## Findings and disposition

| # | Severity | Finding | Disposition |
|---|---|---|---|
| F1 | MEDIUM | Unsealed/v1 rows servable (R0-3) | FIXED: v1 inserts forbidden; `sealed_at` required on all read paths; re-probed |
| F2 | MEDIUM | Seal accepted manifest contradicting live attribution | FIXED: seal compares manifest vs live rows, 23514 on mismatch; re-probed |
| F3 | MED-MED/LOW | Ancestry allowed forks/skips | FIXED: base must be rev_no−1 latest sealed; re-probed |
| F4 | LOW | Seal used app clock | FIXED: DB `now()` |
| F5 | LOW | Unknown version fell back to legacy | FIXED: explicit v1/v2 switch, deny otherwise |
| F6 | LOW | Unbounded route field errors | FIXED: bounded helper + byte-size fallback |
| W1 | BLOCKER | Scheduled execution never published | FIXED: in-claim transactional publish; journey tested; re-probed |
| W2 | HIGH | Scheduled SEC-16 gate absent | FIXED: projection check in revalidation; re-probed |
| W3 | HIGH | Freeze-vs-publish race lost freeze | FIXED: forShare/recheck pre-commit both paths; re-probed |
| W4 | HIGH | Desk Admin could freeze org scope | FIXED: org-scope requires org/Owner grant; re-probed |
| W5 | MEDIUM | Desk freeze ignored on manual publish | FIXED: desk default scope; re-probed |
| W6 | MEDIUM | Lease-takeover deadlock + commit-after-lost-lease | FIXED: row lock, lock order, throw-and-rollback; re-probed |
| A1 | LOW | Assigned queue filtered by owner | FIXED: live-assignment join |
| A2 | LOW | Dead `approved` state | FIXED: written on stage completion |
| A3 | LOW | Replay checked version before idempotency | FIXED: idempotency first |
| — | ADV/INFO | F7–F10 Wave 0 advisories; payload-drift limit; 007 approver-uniqueness note | CARRIED as documented residual, not blockers |

## Critical matrix (final)

SEC-06 PASS (role-switch/self/duplicate/stale/revoked/downgrade/understaffed
+ Owner/contributor cases, wf03 20/20). SEC-07 PASS (premature/embargo/
revoked/stale/duplicate/lease/freeze-race/stale-unfreeze + desk/org freeze,
wf04 16/16 + 9/9 concurrency probes). SEC-16 PASS (manual + scheduled
fail-closed + redacted audit + outbox, wf05/06 + probes). Same-desk denial,
revocation, standard/high approvals, Owner denial, stale approval, tampered
digest, embargo boundary, idempotent replay + conflicting payload,
rollback + outbox atomicity, correction/withdrawal audit, portal denial,
worker privilege isolation (distinct identities) — all PASS with exact
file:line evidence in Lane E reports and suites.

No unresolved blocking defect remains. Nothing was labeled non-blocking on
CI greenness alone; every finding above was fixed and re-probed.
