# Editorial State Machine — Three-Role Contract (M01-RA)

> **Active normative contract (D024 / M01-RA):** Aligned with the three production roles (`owner`, `admin`, `staff`). Revision/publication logic stays out of M01 and is implemented in M03/M04/M07.

## 1. Revision & Independent Approval Flows

- Revision states: `DRAFT -> IN_REVIEW -> CHANGES_REQUESTED -> new DRAFT`; `IN_REVIEW -> APPROVED` or `REJECTED`. Review state resides in `revision_workflow`, never inside immutable `article_revisions` snapshots; any edit creates a new revision and invalidates prior approvals.
- **Standard article:**
  1. `Staff` (own/assigned) or `Admin` creates draft and submits for review.
  2. An independent `Admin` reviews (`article.review`) and approves (`article.approve.standard`) the exact revision hash.
  3. Authorized `Admin` publishes or schedules (`article.publish` / `article.schedule`).
- **High-risk article:**
  1. `Staff` or `Admin` creates and submits the revision.
  2. First independent `Admin` reviews and approves.
  3. Distinct second independent `Admin` reviews and approves (`article.approve.high`).
  4. Both reviewers must be distinct immutable actors; neither may be a contributor to the revision.
- **Breaking / Sponsored:** Breaking follows rapid independent `Admin` review with verified minimum facts and mandatory follow-up. Sponsored requires commercial approval (`Owner` commercial scope or designated module approval), independent editorial safety approval (`Admin`), explicit sponsor disclosure, and zero arbitrary HTML/JS (`marketing` role eliminated; commercial actions require explicit module campaign assignment in `M10`).
- **Insufficient staffing guard:** Insufficient distinct independent `Admin` reviewers means publication remains blocked; no self-approval bypass is permitted for small newsroom staffing.

## 2. Contributor Identity & Role-Switching Invariance

- Contributor identity (`revision_contributors`) is bound to immutable `user_id`, independent of active grant or role switching.
- An active `Owner` has zero editorial create/edit/review/approve/publish permissions under the `owner` grant. Even if the sole `Owner` explicitly holds a `staff` or `admin` grant and switches roles, an `Owner` who contributed while acting as `Staff` cannot approve that same revision after switching to `Admin`. Any `Admin` who edits approval-relevant content becomes a contributor and cannot approve that revision.

## 3. Publication & Freeze Invariants

Publication (`NEVER_PUBLISHED -> PUBLISHED -> UNPUBLISHED/RETRACTED`, separate `publication_schedules`, `ARCHIVED` terminal inactive) locks article and freeze epoch inside one transaction, rechecks exact approved revision hash, contributor independence, live approver/requester grant validity against recorded grant IDs and current policy, embargo time, media/taxonomy eligibility, content integrity, and zero active freeze. Updates projection, pointer, publication event, audit, and outbox atomically using `Idempotency-Key`. Emergency withdrawal and corrections follow `RBAC_MATRIX.md` Admin editorial authority with dated public notice. Scheduled jobs run under dedicated `worker_publisher` DB identity, never a staff cookie.
