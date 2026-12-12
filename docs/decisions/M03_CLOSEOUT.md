# M03 closeout — conditional acceptance

PR #11 merged `feature/m03-article-studio` head `53cd7b45be40cd3234599579a8373a1d5d67b18f` into main at `3b55f538641a2f37565266750c17efdf45eebb9b`
(merge commit recorded on origin/main, 2026-12-11). Hosted CI on the PR head was green
(M00 foundation, M01 Auth and RBAC, M03 Article Studio, Frontend prototype).

M03 delivered ART-01–ART-05 as a private draft-authoring milestone only: article model
with immutable revisions (`003`), revision-ancestry/newest-only hardening (`004`),
`createArticle`/`saveRevision` service with post-lock authorization, no-op detection and
hash binding, API routes, scope matrix, schema/mapping/renderer units, and browser E2E
evidence. See the M03 implementation and security reports for historical evidence.

D024 remains normative: owner, admin and staff, a single Owner, explicit Owner-only
switching, fixed Admin and Staff, no permission union, no self-approval.

Conditional acceptance — mandatory M04-00 entry gates (not deferred, not non-blocking):

- R0-1 Finalized revisions must be sealed, including the current newest revision; no
  late author/contributor insertion after finalization; no reopening.
- R0-2 Approval integrity binds content, ordered author attribution and contributor
  lineage (one digest or separately bound manifests, explicitly decided); approval must
  never reference an unsealed or unverifiable revision.
- R0-3 Persisted read-time integrity (editor init, retrieval, history, preview, diff,
  save base, review/approval) rejects invalid schema, unsupported versions and hash
  mismatches; corrupt snapshots are never served.
- R0-4 Staff access is own-or-assigned under the active grant; same-desk Staff without
  assignment is denied across listing, reading, editing, preview, history and diff.
- R0-5 Resource bounds (1 MiB body, depth/node limits, safe URL policy, no server fetch)
  apply before recursive validation.
- R0-6 M01–M03 focused regressions pass; independent review confirms the invariants.

Known residual carried into M04-00: `004` permits attribution INSERT while the target
is still `MAX(revision_no)`; the canonical content hash excludes attribution. Production
release requires separate approval.
