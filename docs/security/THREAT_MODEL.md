# Threat model
Scope portal, CMS, worker, database, object storage, edge, CI and independent monitor. Assets: account/session, unpublished articles and sources, published integrity, legal/complaint data, media rights, secrets, availability, audit and backup. Actors anonymous reader, bot, malicious advertiser, compromised staff, insider, compromised dependency/provider. Trust boundaries in architecture. Risk H/M/L initial qualitative, residual risk must be tested; security owner TBD.
| ID | Threat / boundary | Risk | Controls | Verification |
|---|---|---|---|---|
| T01 | Account takeover/session theft | H | MFA, step-up, secure cookies, revocation, rate limits | auth E2E |
| T02 | IDOR/role escalation / second Owner creation | H | default-deny, single-Owner DB/tx invariants, object scope, grant epoch | matrix & PG tests |
| T03 | Self-approval via switch | H | original actor/contributor check | transition tests |
| T04 | Stored XSS/SEO spam | H | typed blocks, safe renderer, URL policy, CSP, integrity | malicious fixtures |
| T05 | SQL injection | H | parameterized queries, no raw interpolation | integration tests |
| T06 | SSRF via embeds/import | H | no arbitrary fetch, fixed adapters, egress restriction | private IP/redirect tests |
| T07 | Malware/polyglot/oversized media | H | private quarantine, scan, reencode, limits | upload adversarial tests |
| T08 | Draft/source leak | H | separate DB roles/public projection, no-store preview | credential + cache tests |
| T09 | Unauthorized DB/asset change | H | least privilege, external audit/monitor, restore | tamper simulation |
| T10 | Cache poisoning/stale withdrawal | H | bounded keys/TTL, targeted purge and verification | edge tests |
| T11 | Supply chain/CI compromise | H | pinned deps, review, scoped token, secret scanning | CI review |
| T12 | DDoS/spam | H | WAF, limits, queue caps, bot controls | load tests |
| T13 | Malicious ad/redirect | H | typed creatives, approved destinations, expiry, kill switch | ad tests |
| T14 | Privacy leakage/logs | H | purpose access, redaction, retention | privacy tests |
| T15 | Loss of DB/backup | H | isolated backup/PITR, restore drill | recovery exercise |
| T16 | Duplicate/early publish | H | transactional state machine, embargo, idempotency | concurrency/time tests |
| T17 | Audit manipulation | H | append-only writer, independent sink | tamper/permission tests |
| T18 | Prompt injection (P1) | H | untrusted input, no tool action/autopublish, human review | AI red team |
Review at every milestone and material scope change. Risk acceptance accountable owner, compensating controls, expiry and retest. No unresolved critical/high launch findings without explicit documented acceptance; critical exploitable issues default release blocker. ASVS L2 target, not certification.