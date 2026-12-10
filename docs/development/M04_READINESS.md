# M04 technical readiness — Editorial Workflow (no implementation)

Status: planning input for a future separately-authorized milestone. This note records only what M03 already provides and what M04 will need. No M04 behavior is implemented here.

## Stable M03 contracts M04 can build on

- `private_core.articles`: `working_revision_id` (deferrable FK), `version` optimistic counter, `publication_state='draft'` CHECK, `published_revision_id` NULL-guarded. M04 will need a migration to relax the draft-only guard and populate published pointers — never rewrite 001–003.
- `private_core.article_revisions`: immutable snapshots with `revision_no`, `base_revision_id` lineage, `content_hash` (SHA-256 over canonical JSON), `creator_user_id`. Suitable as approval targets (`approvals.revision_id`) and hash re-verification inputs.
- `private_core.revision_workflow`: mutable `review_state` (currently locked to `'draft'`) + `policy_version`. M04 transitions (`IN_REVIEW → APPROVED/REJECTED`) extend the state set and policy versions; new states require a migration (CHECK change) plus service transitions.
- `private_core.revision_contributors` / `revision_authors`: immutable actor attribution by `user_id`; usable for independent-approver checks ("approver must differ from contributors") and review-queue routing.
- Audit actions already emitted: `article.create`, `article.revision.create` (allowed + durable denied). M04 adds `WF-*` actions; no changes needed to M03 emitters.
- API surface: article/revision CRUD, preview, diff, history are stable; M04 adds submission/review/approval/schedule/publish endpoints. `If-Match` + `baseRevisionId` concurrency pattern should be reused for review mutations.

## Deferred dependencies inventory (M04 must resolve, not M03)

- Assignment persistence (assignee model, review queue) — M04 WF-02. Until then, `assigned` scope stays empty by design.
- Approval records with per-stage/actor uniqueness (`reviews, approvals` tables per DATABASE_DESIGN) — M04 WF-03, including distinct-Admin and high-risk second-approval rules.
- Scheduling/embargo execution (`publication_schedules`, idempotency, lease) — M04 WF-04; M03 `embargo_at` is inert metadata.
- Publish transaction + outbox + projection updates + freeze/epoch gates (`publication_events`, `emergency_controls`) — M04 WF-05/WF-06; M03 cannot publish by schema constraint.
- Media references (M05) and taxonomy binding (M06) attach to revisions; M04 review checklists should treat unresolved refs as blocking once those modules exist.
- Corrections/withdrawal (M04 WF-06) operate on published revisions, out of M03 scope.

## Integration risks to watch

- Relaxing the draft-only CHECK must preserve existing drafts and the immutability triggers; use expand-contract migrations with dual-state reads during rollout.
- `version`/`revision_no` counters must remain the single concurrency source when approval and scheduling writers join; keep lock order articles → users → sessions → grants and extend it explicitly.
- Audit volume grows with review events; keep redacted diffs free of bodies and source identities (M03 precedent).
- No M04 code, routes, tables, or grants are introduced by this note.
