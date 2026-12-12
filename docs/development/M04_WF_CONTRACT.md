# M04 Wave 1 shared contract — normative for lanes A–E

Base: `30f15cb` (Wave 0 gate PASS). Source: M04 kickoff §7–§18.
`requireSealedRevision` is mandatory on EVERY approval and publication
eligibility path (Lane B implements, C/D consume — no local re-implementation).

## 1. Migrations (forward-only, pre-numbered, one owner each)

- **006 (Lane A)**: `assignments` (id, article_id FK, assignee_user_id,
  assigner_user_id, deadline timestamptz NULL, priority text, state
  `open|done|revoked`, brief text, version bigint, created/updated),
  `reviews` (id, article_id FK, revision_id FK, reviewer_user_id,
  decision `submitted|commented|changes_requested|rejected`,
  body text, created_at). CHECK on `revision_workflow.review_state`
  IN (`draft,in_review,changes_requested,approved,rejected`); Lane A first
  verifies whether 003 already constrains `review_state` and drops/amends
  only by explicit constraint name. Assignment revocation writes an audit
  event (asserted in wf02 suite).
- **007 (Lane B)**: `approvals` (id, article_id FK, revision_id FK,
  sealed_digest text NOT NULL, policy_version text NOT NULL,
  stage `standard|high1|high2|breaking2` NOT NULL, approver_user_id NOT NULL,
  grant_id uuid NOT NULL, decision `approved`, decided_at, facts_verified bool
  default false, UNIQUE(article_id, stage, approver_user_id));
  append-only enforced by immutability trigger (no UPDATE/DELETE for any
  runtime role), like `publication_events`.
  Stored `policy_version` must equal current `m04-approval/1` or the approval
  is invalid (stale-policy denial tested).
- **008 (Lane C)**: `publication_schedules` (id, article_id FK UNIQUE WHERE
  state=`active`, revision_id FK, sealed_digest NOT NULL, requester_user_id,
  grant_id, policy_version, run_at timestamptz, idempotency_key UNIQUE,
  state `active|cancelled|executed|blocked|failed`, lease_owner text NULL,
  lease_expires_at timestamptz NULL, attempt_count int default 0,
  last_error text NULL, created/updated)
  - `worker_publisher` GRANTs for lease claim (UPDATE on exactly
    `state`, `lease_owner`, `lease_expires_at`, `attempt_count`, `last_error`)
  - SELECT on revalidation-read tables (articles, revisions, workflow,
    contributors, authors, profiles, approvals, schedules, freeze controls,
    `users`, `role_grants`) — requester/approver identity + live-grant checks;
    no write to private user/auth tables — Lane C defines these; execution
    allowed iff server `now() >= embargo_at` (equality passes),
    `emergency_controls` (scope_key PK, frozen bool, freeze_epoch bigint,
    frozen_by_user_id, frozen_at, reason),
    `emergency_unfreeze_approvals` (scope_key, freeze_epoch, approver_user_id,
    approver_role, decided_at; PK(scope_key, freeze_epoch, approver_user_id)).
- **009 (Lane D)**: `publication_events` (id, article_id FK, revision_id FK,
  sealed_digest, from_state, to_state, actor_user_id, grant_id,
  idempotency_key UNIQUE, created_at; append-only, no UPDATE/DELETE for
  cms_runtime), `corrections` (id, article_id FK, revision_id FK new,
  supersedes_revision_id FK, reason, notice_text, actor_user_id, created_at),
  `withdrawals` (id, article_id FK, revision_id FK, reason, notice_text,
  actor_user_id, withdrawn_at),
  `synthetic_projection` (article_id PK, revision_id, sealed_digest,
  payload jsonb, updated_at; cms_runtime INSERT/UPDATE scoped to this table
  ONLY — never real projection tables),
  `outbox` (id, aggregate_type, aggregate_id, event_type, payload jsonb,
  idempotency_key UNIQUE, claimed_by NULL, claimed_until NULL, attempts,
  created_at). Publish GRANTs (Lane D defines both): `cms_runtime` gets
  INSERT on publication_events/corrections/withdrawals/outbox + UPDATE on
  articles pointer/state columns (manual publish path); `worker_publisher`
  gets lease-column UPDATEs (008) + the same publish writes (scheduled path);
  explicit per-identity denial matrix asserted in wf05 suite.
  Migration 009 ALSO removes the M03 draft-only blockers by explicit
  constraint name (verify in 003 first): the `publication_state='draft'`
  enforcement and the `published_revision_id IS NULL` enforcement, so
  `publishArticle` can commit. `publication_state` thereafter uses
  (`draft,scheduled,published,withdrawn`) with service-owned transitions.
  Portal isolation: apps/portal MUST NOT gain reads on any of
  these; demo-isolation checks must stay green.
- **010 (Lane C correction)**: forward-only fix for 007's
  `UNIQUE(article_id, stage, approver_user_id)`, which blocked the same
  Admin from approving a later revision. Drop that index and replace it
  with revision-scoped `UNIQUE(article_id, revision_id, stage,
approver_user_id)` (`approvals_revision_stage_approver_uq`). 007's
  trigger still enforces one actor per revision across stages. 001–009
  are untouched.

Loader pattern follows `m04-migrations.ts` (advisory locks 72819406–10,
same-txn verify-then-DDL where integrity-relevant). Each lane adds its
loader + drizzle tables + `server.ts` export. 001–005 never touched.
Migration apply order in tests: 001→…→010.

## 2. Service modules (disjoint files; service.ts is FROZEN — no lane edits it)

- `packages/auth/src/approval-guard.ts` (Lane B OWNS):
  `requireSealedRevision(db, revisionId)` → `{ revision, manifest, digest }`
  or throws `APPROVAL_INELIGIBLE` (unsealed / tamper / unknown version /
  digest mismatch — reuse Wave 0 verify, never bypass);
  `computeApprovalDigest(...)` (re-export of v2, no fork);
  `isMaterialContributor(userId, manifest)`.
- `packages/auth/src/workflow-assignments.ts` (Lane A): assign/list/revoke,
  scoped assignment board/calendar queries; assignment validity =
  live grant + open state; revocation removes access where no other relation.
- `packages/auth/src/workflow-reviews.ts` (Lane A): submit-for-review
  (DRAFT→IN_REVIEW, only working revision), feedback, changes-requested,
  reject-with-reason, resubmit (any edit creates new revision via saveRevision;
  new working revision resets to DRAFT; approvals bound to older revisions go
  stale automatically since approval binds exact revision_id+digest).
- `packages/auth/src/workflow-approvals.ts` (Lane B): eligibility
  (risk policy `m04-approval/1` below), record approval, stage completion.
  Approvals are never updated or deleted: an approval bound to a non-working
  revision is considered superseded by exact-revision binding (computed as
  `approval.revision_id != articles.working_revision_id`); eligibility is
  computed, not stored.
- `packages/auth/src/workflow-schedules.ts` (Lane C): create/cancel/list,
  `runDueSchedules(now, workerIdentity)` (lease claim via outbox-style claim
  columns, bounded attempts, revalidation cascade §4, never Staff cookie).
- `packages/auth/src/workflow-freeze.ts` (Lane C): freeze (scoped Owner/Admin,
  immediate), request-unfreeze + independent confirm (distinct actor,
  Owner+Admin quorum per RBAC, exact scope+epoch), `isFrozen(scope)` fail-closed
  (missing row = frozen).
- `packages/auth/src/workflow-publish.ts` (Lane D): `publishArticle`
  (transactional revalidation cascade §4 → projection + pointer + event +
  audit + outbox, idempotent replay safe, conflicting payload → 409),
  `withdrawArticle`, `requestCorrection` (new revision via saveRevision first,
  then correction record; high-risk corrections need high-risk approvals).
- Assignment seam: Lane A replaces the Wave 0 empty `listAssignmentsForArticle`
  with the real query (same signature; F8 scoped to actor org/desk).

## 3. Risk policy `m04-approval/1` (code constant, Lane B)

- Derive: `sponsored` (articleType or flags) → FAIL CLOSED (no M10 commercial
  eligibility). `breaking` or `high-risk` flag → HIGH (2 distinct approvals,
  second with factsVerified=true). Else STANDARD (1 approval).
- Universal guards: approver holds live `article.approve.*` grant in scope;
  the Owner role ALONE (active Owner grant, no eligible admin/staff grant)
  cannot approve — explicit server rule + test (Lane B); approver ≠ any
  manifest contributor/author (immutable user_id, survives
  role-switch — SEC-06); no self-approval; no duplicate identity across
  stages on the same revision (uniqueness is revision-scoped: the same
  Admin may approve a later, eligible revision); revision must pass
  `requireSealedRevision`; grant live at decision
  time; risk flags server-derived (client `riskTier` ignored → downgrade
  rejected); understaffing blocks (no override).

## 4. Revalidation cascades (all server-side, live rows, current policy)

Schedule-create AND schedule-execution AND publish: revision eligible
(sealed + digest match) → approvals complete for policy → approver/requester
grants live → embargo passed (server `now()`) → freeze clear under txn lock →
media/taxonomy: BLOCKED (explicit blocker until M07; synthetic fixtures only
pass inside Lane D tests via isolated adapters, never a prod bypass flag).

## 5. Lock ordering (extends Wave 0: articles→users→sessions→grants)

articles → article_revisions → revision_workflow → assignments → reviews →
approvals → publication_schedules → publication_events/corrections/withdrawals
→ emergency_controls → outbox → audit. Row locks in this order; single
canonical order per txn; worker lease claims use `FOR UPDATE SKIP LOCKED`
within the same order.

## 6. Routes (disjoint paths, CMS same-origin /api/v1, envelopes + If-Match +

Idempotency-Key + CSRF/Origin + safe errors)

- A: `articles/[id]/assignments/...`, `articles/[id]/submit`, `articles/[id]/reviews/...`
- B: `articles/[id]/approvals/...`
- C: `articles/[id]/schedule/...`, `system/freeze/...`
- D: `articles/[id]/publish`, `articles/[id]/withdrawals/...`, `articles/[id]/corrections/...`

## 7. Tests (disjoint files, real PG, sequential DB suites)

- A: `tests/m04-wf01-state.test.ts`, `tests/m04-wf02-assign.test.ts`
- B: `tests/m04-wf03-approval.test.ts` (SEC-06 matrix: role-switch, self,
  duplicate, stale, stale-policy-version, cross-desk, Owner-grant denial,
  revoked, downgrade, understaffed) PLUS positive paths (standard 1-approval
  acceptance; high 2-distinct + factsVerified acceptance).
- C: `tests/m04-wf04-schedule-freeze.test.ts` (SEC-07: premature, embargo
  boundary `now-1s` deny + equality pass, frozen/revoked/
  stale/duplicate/single-worker bounded retry/freeze-race/stale-unfreeze)
- D: `tests/m04-wf05-publish.test.ts` (idempotent replay, conflicting payload,
  rollback atomicity incl. outbox atomicity, per-identity grant matrix
  [manual publish executes as `cms_runtime` (scoped event/outbox/projection
  writes + pointer/state update); scheduled execution executes as
  `worker_publisher` (lease columns + same publish writes); explicit denials
  for Staff cookie, portal, and cross-identity writes], portal denial),
  `tests/m04-wf06-correct.test.ts` (correction/withdrawal audit assertions)
- E: concurrency (freeze-vs-publish race, concurrent publication worker-vs-
  manual, concurrent lease claim across distinct identities; barriers +
  rejection handlers attached first) +
  SEC-16 synthetic slice: detection point = publish/schedule revalidation
  comparing stored `synthetic_projection.sealed_digest` vs live manifest;
  unexpected change → fail closed, block publish, emit redacted
  `projection.integrity` audit + outbox integrity event; controlled-change
  test mutates the fixture through the test-only path and asserts denial.
- M04-00 suites must stay green (any migration/test-setup change re-runs them).

## 8. CMS UI (designer, Lane D-ui; disjoint: apps/cms editorial screens only)

Staff own/assigned workspace + assignment detail + submit + feedback +
resubmit; Admin scoped queue + assign + exact-revision preview/diff +
checklist + approve/request-changes/reject + stage visibility + schedule/
embargo controls + clearly-labeled local simulation status + withdrawal/
correction; Owner governance-only + metadata + restricted freeze containment.
Bahasa Indonesia; disabled reasons; responsive/keyboard/focus/status messages;
existing CSP; “Simulasi lokal — bukan status publik” wherever synthetic.
No fake live/published status. No dependency on production apps.

## 9. Hard boundaries

No M05+; no prod deploy; no paid services; no real data; portal/worker/CMS
separation kept; MFA/session/D024/no-union intact; demo isolation green;
synthetic-only publication until M07; PR stays draft unmerged.
