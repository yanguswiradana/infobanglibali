# Batch 2 security review — M05 + M06

Reviewer: Lane G (independent, continuous) + orchestrator consolidated
verification. D024/MFA/RBAC/CSP/DB-isolation/immutability held throughout.

## Findings and dispositions (all closed in-cycle unless noted)

| # | Severity | Finding | Disposition |
|---|---|---|---|
| G1 | BLOCKER | 011 `media_jobs` collided with M00 `ops.media_jobs` | Renamed `media_processing_jobs`; M00 untouched |
| G2 | HIGH | No SEC-16 coverage for new bindings | Assigned: M04 probes rerun + v3 mismatch audit/outbox evidence; all PASS |
| G3 | MEDIUM | Missing SEC-10 catalog/grant evidence | Lane A/D suites assert catalog + both-sign grants; M00 file untouched |
| G4 | MEDIUM | Preview underspecified (bytes leak risk) | no-store + sniff-safe + attachment + opaque IDs + cross-desk denial + revocation; verified |
| G5 | HIGH | Schedule-execution drift not gated | Gates re-check at execution; freeze-vs-publish + lease ordering; probed |
| G6 | MEDIUM | merge.publish lacked proposer≠approver | CHECK + step-up enforced + tested |
| G7 | MEDIUM | Keyword blocklist vs SEC-17 | Blocklist removed; plain-text/markup/URL policy only |
| G8 | MEDIUM | SEC-12 alias/redirect gaps | Case-insensitive uniqueness, prefix rejection, depth-1 redirects |
| W1 | HIGH | 014 gated v2-only seal path stale comment | Real gates wired; stale comments removed |
| W2 | HIGH | A/B schema-worker mismatch (P0) | Reconciled: variant columns, write-once checksums, reclaimable leases |
| W3 | HIGH | Worker could not read media for revalidation | worker_publisher SELECT grants; tested both signs |
| W4 | MEDIUM | Classification replace semantics | Pre-seal replaceable, post-seal frozen (DB + service) |
| W5 | HIGH | Sealed-membership writes lacked DB guard | 014 triggers consult sealed_at; tested |
| W6 | MEDIUM | Gate trusted caller-supplied immutable flag | Variant `state === 'ready'` read from live row |
| E2E-1 | HIGH | CMS could bypass scanning at DB layer | INSERT restricted to pending, ready-transition restricted, variants writes revoked for cms_runtime |
| E2E-2 | HIGH | Preview served quarantine bytes | Processed-variant-only serving; 410/409 otherwise |
| F1 | BLOCKER | v3 seal UPDATE 42501 (missing EXECUTE grant) | Idempotent grants added; verified fresh-DB |
| F2 | BLOCKER | 007 approvals trigger rejected v3 | 014 override accepts sealed v3, v2 intact; verified |
| F3 | BLOCKER | 014 missing UPDATE grant on new columns | Idempotent grant added; v3 seal verified end-to-end |
| F4 | MEDIUM | Gate failures had no audit/outbox evidence | `publication.gate.blocked` audit + `integrity.gate` outbox on every gate block |
| L1 | LOW | Test-only idempotencyKey literals tripped gitleaks | Runtime-built keys via `idemKey()`; no real secrets; allowlist documents scope |
| L2 | LOW | `.gitleaks.toml` addition | Narrow: generic-api-key × M04 test paths only; CI green |

## Critical matrix (final)

SEC-08 PASS (oversized/malformed/SVG/polyglot/exe rejected; no public
draft bytes; scanner-down fail-closed). SEC-09 PASS (loopback/private/
link-local/credentialed URLs rejected; no server fetch anywhere).
SEC-12 PASS (cycles, aliases, redirects, concurrent moves). SEC-03/05/06/
07/10/11/16/17 PASS incl. re-verified M04 SEC-16 (9/9) and v3 mismatch
evidence. SEC-07 lease/freeze races PASS. M07-blocked negative PASS.
Portal/worker/CMS credential separation verified both signs.

Nothing was labeled non-blocking on CI greenness alone. M12 (independent
monitor) is explicitly NOT claimed.
