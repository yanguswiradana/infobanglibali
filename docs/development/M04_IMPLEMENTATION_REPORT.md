# M04 implementation report — Editorial Workflow (Wave 0 + Wave 1)

Branch: `feature/m04-editorial-workflow`. Base: `3b55f538641a2f37565266750c17efdf45eebb9b`.
Contracts: `docs/development/M04_00_CONTRACT.md`, `docs/development/M04_WF_CONTRACT.md`
(rounds 1–2). Gate M04-00: `docs/development/M04_00_IMPLEMENTATION_REPORT.md`.

## Wave 0 (M04-00, PASS)

Migration 005: seal columns + one-way seal trigger + attribution-seal check +
tightened lineage (rev1⟺NULL base, no self-ref, base sealed/same-article/
rev_no−1) + sealed working pointer; v1 inserts forbidden post-migration.
Service: in-txn seal (`v2`, DB `now()`, manifest + digest), v1/v2/unknown
version switch, `sealed_at` required on every read path (SEAL_INCOMPLETE),
staff own-or-assigned, raw bounds before Zod, credentialed-URL rejection.
M03 suites adapted (full 001→009 chain; desk-match semantic → R0-4 denial;
worker SELECT allowed for revalidation).

## Wave 1 (WF-01..WF-06)

- **006 (Lane A)**: assignments + reviews tables, review_state whitelist
  (003 CHECK dropped by explicit name), append-only review trigger;
  transition registry (DRAFT→IN_REVIEW→CHANGES_REQUESTED/APPROVED/REJECTED,
  `approved` written on stage completion), submit/feedback/changes/reject/
  resubmit, scoped board/calendar/queue (assigned joins live assignments),
  revocation audit.
- **007 (Lane B)**: approvals table (exact revision + digest + policy +
  stage + immutable approver + grant), append-only trigger, UNIQUE
  (article, stage, approver); `approval-guard.ts` (`requireSealedRevision`,
  digest, material-contributor check); policy `m04-approval/1`
  (standard 1 / high 2 + factsVerified / breaking 2 / sponsored fail-closed);
  SEC-06 matrix + positive paths; Owner-grant denial; stale-policy denial.
- **008 (Lane C)**: schedules (partial-unique active, idempotency, lease
  columns, enumerated worker grants), emergency controls + unfreeze quorum
  (Owner+Admin, epoch-bound, anti-replay); `runDueSchedules` claims and
  calls the transactional publish in-claim; SEC-07 matrix; embargo
  `now() >= embargo_at`; revalidation cascade incl. SEC-16 projection check
  and pre-commit freeze recheck under schedules→freeze lock order.
- **009 (Lane D)**: drops M03 draft-only blockers by explicit constraint
  name; publication_state (draft,scheduled,published,withdrawn);
  publication_events/corrections/withdrawals (append-only) +
  synthetic_projection + outbox; per-identity grant matrix (cms_runtime
  manual / worker_publisher scheduled); transactional publish
  (revalidate→projection/pointer/event/audit/outbox, idempotent replay,
  conflicting-payload 409, rollback + outbox atomicity, session
  revalidation, desk-scope freeze); withdrawal/correction domain.
- **UI (Lane D-ui)**: `/editorial` role shells in Bahasa Indonesia,
  disabled-with-reason, synthetic labels, no live status.

## Verification (consolidated, settled tree, fresh DB from zero)

DB (one file per process, `with-local-env m01-test`, all exit 0):
m03-service 22, m03-scope 12, m03-api 3, m03-integrity 4,
m04-00-seal 9, m04-00-integrity 14, m04-00-authz 13,
wf01 7, wf02 7, wf03 20, wf04 16, wf05 8, wf06 3, e-concurrency-sec16 9.
Non-DB: 10 files / 154 tests; M01 audit 13, DB privileges 12.
Demo/header/artifact/isolation exit 0. Lint exit 0 (0 errors).
Prettier: 90 remaining repo-wide vs 100 on untouched main (environmental
CRLF; zero new violations from Wave 1). Typecheck exit 0. Builds
(db/auth/cms/worker) exit 0. Audit-high exit 0 (1 pre-existing low).
Semgrep exit 0, no findings. Gitleaks: unavailable locally — deferred to
hosted CI per gate instruction.
Independent review (Lane E): R0-1..R0-6 PASS; Wave 1 findings 1–4 + 6
residuals all fixed in-cycle and re-probed 9/9 PASS (WF-01..WF-06,
SEC-06/07/16 all PASS).
Browser E2E (agent-browser, Chromium, real dev server + provisioned QA):
anonymous /editorial → 307 to /masuk; admin backup-code login 200;
tinjauan renders queue + exact-revision preview/diff + checklist +
disabled reasons + locked denpasar row; ruang-kerja + tata-kelola as admin
render `Akses dibatasi`; mobile 390px captured; console zero errors.
Evidence: `docs/development/evidence/m04-editorial/`.

## Residual / deferred (not blockers, owned)

- SEC-16 payload-only drift undetected (seal/digest comparison only).
- 007 UNIQUE (article, stage, approver) blocks same-Admin repeat approval
  on later revisions (note for corrections needing same approver).
- TOTP-code UI path exercised only to 401 with a stale provisioned secret;
  successful login verified via backup-code path; TOTP crypto covered by
  M01 suites.
- Pre-existing: `cms_runtime` table-level UPDATE on `articles` (F9);
  post-lock session revalidation on review/approval reads; contributor-UUID
  redaction.

## Rollback

Revert branch commits before any merge (PR stays draft). 001–005 untouched;
006–009 exist only on this branch. No production data touched.
