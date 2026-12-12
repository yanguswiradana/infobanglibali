# M04 closeout — Editorial Workflow accepted

PR #12 merged `feature/m04-editorial-workflow` head
`8da61370d8578f605a550a50b4495c86c704e228` into main at
`349401e2c101ead60d840b214f51e366b0c20802` (merge commit recorded on
origin/main, 2026-12-12). Five hosted workflows green on the final head
(M00 incl. Gitleaks with zero leaks, M01, M03, M04 Editorial Workflow with
real `test:m04` execution, Frontend prototype).

Delivered: M04-00 seal/integrity gate (005 + v2 digest + own-or-assigned +
resource bounds); Wave 1 WF-01 state machine, WF-02 assignments/reviews,
WF-03 exact-revision approvals + `requireSealedRevision` guard + risk
policy `m04-approval/1`, WF-04 schedules/embargo + freeze/epoch quorum,
WF-05 transactional synthetic publication + outbox, WF-06 withdrawal/
correction; revision-scoped approval uniqueness (010); CMS editorial UI
wired to real services (staff/admin/owner); `test:m04` + hosted M04 CI.

Independent review (Lane E, continuous): all Wave 0 findings (F1–F6) and
Wave 1 blockers (scheduled publish, scheduled SEC-16, freeze race,
org-freeze authority, desk-freeze manual path, lease-takeover deadlock)
fixed in-cycle and re-probed PASS (WF-01..WF-06, SEC-06/07/16).
Closeout integration (F01–F03) verified with actual hosted execution.

D024 remains normative. No production activation (M07 gate intact);
synthetic-only publication; no paid services; no real client data.

Entry state for Batch 2: migrations 001–010 accepted, never rewrite;
`test:m04` + M04 workflow are the regression floor.
