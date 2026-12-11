# M04-00 implementation report — Wave 0 gate

Branch: `feature/m04-editorial-workflow`. Base: `3b55f53`.
Gate contract: `docs/development/M04_00_CONTRACT.md`. M03 closeout: `docs/decisions/M03_CLOSEOUT.md`.

## What was built

- **005-m04-seal-and-ancestry.sql** (forward-only; 001–004 untouched):
  `integrity_version` (default `v2`; `v1` reserved for verified backfill),
  `sealed_at`, `sealed_digest`, `attribution_manifest` (+ shape checks);
  one-way seal-only UPDATE; attribution INSERT only while `sealed_at IS NULL`
  (newest AND superseded sealed revisions reject late membership); lineage
  `rev_no=1 ⟺ base NULL`, no self-ref, base sealed/same-article/`rev_no-1`;
  working pointer sealed same-article only; `cms_runtime` keeps INSERT +
  column-scoped UPDATE on the 4 seal columns (trigger-restricted).
- **packages/db/src/m04-migrations.ts**: `applyM04SealMigration` (advisory lock
  72819405, injected `verifyRevision`, REPEATABLE READ + DDL in one txn, aborts
  on any mismatch; refuses to seal without a verifier).
- **Service** (`packages/auth/src/service.ts`): seal-last in creation txn
  (`v2`, DB `now()`, manifest + `sealed_digest` before pointer move); single v2
  digest `sha256({v,contentHash,authors ordered,contributors sorted,
  schemaVersion})`; read-time verify on get/list/preview/diff/save-base
  (v1 sealed-only legacy path; unknown version denied; unsealed → SEAL_INCOMPLETE,
  all fail closed + redacted `article.revision.integrity` events, never served).
- **Authz**: Staff own-or-assigned (creator/contributor/author of working
  revision or live assignment via `listAssignmentsForArticle` seam, empty until
  WF-02) across list/read/edit/preview/history/diff; same-desk alone denied.
  Admin scope, Owner metadata-only oversight, no union preserved.
- **Resources**: 1 MiB cap kept; iterative raw depth/node preflight before
  recursive Zod; bounded errors; credentialed-URL rejection; no server fetch.

## Gate evidence (consolidated, settled tree, by orchestrator unless noted)

- m04-00-seal 9/9, m04-00-integrity 14/14, m04-00-authz-resource 13/13,
  m03-article-service 22/22, m03-article-scope 12/12, m03-article-api 3/3,
  m03-article-integrity 4/4 (all `with-local-env m01-test`, exit 0).
- Unit: schema/tiptap/renderer/boundaries/M01-domain/M02 123/123; M01 RBAC 1/1;
  M01 audit 13/13; database-privileges 12/12 (exit 0).
- Demo/header/artifact/isolation exit 0. Lint exit 0 (0 errors, 48 pre-existing
  warnings). Prettier: 9 Wave-0 files reformatted, check clean. Typecheck exit 0.
  CMS build exit 0. Audit (high) exit 0 (1 pre-existing low). Semgrep exit 0,
  no blocking findings. Gitleaks unavailable in this environment — skipped.
- Independent review: R0-1/2/4/5/6 PASS (R0-2 conditional on Wave 1 guard);
  R0-3 initially FAIL (F1 forged-v1 serve, F2 manifest-less seal, F3 forks),
  all remediated and re-probed (P1/P2/P9 rejected end-to-end) → R0-3 PASS.
  F4–F6 fixed; F7–F10 advisory/info carried to Wave 1.
- Browser E2E: skipped for Wave 0 (no UI changed; M03 studio evidence stands).
  Rationale recorded: no new screens/flows; denial paths are service-level and
  covered by DB suites with real runtime identities.

## Residual / Wave 1 input

- Approvable-revision guard (`requireSealedRevision`, bind
  `(articleId, revisionId, sealed_digest)`) — required before any approval.
- `listAssignmentsForArticle` must be actor/org/desk-scoped in WF-02.
- Open from M03 (not downgraded): post-lock session revalidation on review/
  approval reads; contributor-UUID redaction for non-privileged readers.
- Pre-existing: `cms_runtime` table-level UPDATE on `articles` (ownership now
  an access predicate; follow-up hardening warranted).

## Rollback

Revert this branch's commits before any merge; no merged migration to undo
(001–004 untouched, 005 exists only on this branch).
