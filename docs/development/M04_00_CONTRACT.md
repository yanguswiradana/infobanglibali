# M04-00 shared contract (Wave 0) — normative for all lanes

Status: DRAFT for implementation on `feature/m04-editorial-workflow`.
Source spec: M04 kickoff brief §3–§6; M03 closeout R0-1–R0-6.

## 1. Seal model (migration 005, forward-only; never touch 001–004)

`article_revisions` gains:

- `integrity_version TEXT NOT NULL DEFAULT 'v1'` — `v1` = legacy content-only
  hash; `v2` = content + attribution binding defined below.
- `sealed_at TIMESTAMPTZ NULL` — non-NULL means finalized. Sealed rows accept
  no further attribution writes and no reopening.
- `sealed_digest TEXT NULL` — the v2 digest computed at seal time (stable
  attribution snapshot). NULL only for legacy `v1` rows.
- `attribution_manifest JSONB NULL` — `{ authors: [<user_id> in order],
  contributors: [<user_id> sorted] }` frozen at seal time.

Backfill: pre-existing rows keep `integrity_version='v1'`, `sealed_at = now()`,
`sealed_digest = NULL`. They are NOT silently blessed: a pre-migration
verification step (Node, `verifyArticleRevisionIntegrity` over every row) must
pass before 005 applies; any mismatch aborts the gate. New revisions are `v2`
and sealed in-transaction at creation.

## 2. Trigger changes (005 replaces the 004 newest-only rule)

- Attribution INSERT (`revision_contributors`, `revision_authors`) allowed only
  while the target revision has `sealed_at IS NULL`. This preserves the
  legitimate creation transaction (revision → attribution → seal, all in one
  txn) and closes the late-membership window for both newest and superseded
  revisions. The 004 `MAX(revision_no)` check is superseded; keep the 004
  function name for the lineage part, add a new seal-check function.
- Lineage (kept + tightened): `base_revision_id` must share `article_id`
  (from 004) AND reference a sealed revision AND satisfy
  `base.revision_no < NEW.revision_no`; `NEW.base_revision_id IS DISTINCT FROM NEW.id`;
  `revision_no = 1 ⟺ base_revision_id IS NULL`.
- `articles.working_revision_id` may reference only a sealed revision of the
  same article (trigger on UPDATE OF working_revision_id + keep 003 scope check).
- Grants: `cms_runtime` keeps INSERT on attribution tables (seal is
  enforced by trigger, actor authz by service); column-level UPDATE on
  exactly the four seal columns (`integrity_version`, `sealed_at`,
  `sealed_digest`, `attribution_manifest`), trigger-restricted to the
  one-way seal transition, is the authorized least-privilege exception
  (the service must seal; 003 revoked blanket UPDATE). No other new
  privileges in Wave 0.

## 3. v2 digest (single-digest decision)

`sealedDigest = sha256(stableStringify({ v: 2, contentHash, authors: [...ordered],
contributors: [...sorted], schemaVersion }))`.
`contentHash` is the existing canonical content hash (unchanged inputs).
One digest binds content + lineage attribution; the manifest is stored
alongside for auditability. Approval (Wave 1) binds `sealed_digest`; an
approval must never reference a row with `sealed_at IS NULL` or a digest
mismatch.

## 4. Service rules

- `createArticle` / `saveRevision` seal the new revision last in the same txn:
  compute manifest + digest, set `sealed_at = now()`, `integrity_version='v2'`,
  then move `working_revision_id`. Previous revisions are already sealed.
- Attribution-only changes require a new revision (no UPDATE/DELETE path;
  003 immutability triggers stay). Author order from the request is preserved
  verbatim into the manifest.
- Read paths (editor init, get revision, history, preview, diff, save-base,
  and all future review/approval reads) verify: v1 → legacy content check;
  v2 → recompute content hash AND manifest from live attribution rows AND
  compare `sealed_digest`. Any mismatch → fail closed (`ARTICLE_CORRUPT`) +
  redacted `article.revision.integrity` audit event. Corrupt snapshots are
  never returned.
- Staff access = own-or-assigned under the active grant: allow if the user is
  creator, contributor, or author of the working revision, or holds a live
  assignment (assignment source: `listAssignmentsForArticle()` interface,
  empty until WF-02; desk match alone is insufficient). Applies to list, read,
  edit, preview, history, diff. Admin org/desk scope, Owner metadata-only
  oversight, explicit Owner lower-role grants, immutable actor identity and no
  permission union are preserved.
- Resource bounds run BEFORE recursive Zod: 1 MiB body cap (existing reader
  kept), structural depth/node limits on the raw JSON, bounded error output,
  credential-bearing URLs (`user:password@host`) rejected by the centralized
  safe-URL policy, no server-side fetching.

## 5. Test contracts (DB = real PostgreSQL, disposable, `cms_runtime` identity
for negative attempts)

- Late author/contributor INSERT as `cms_runtime` into sealed newest AND sealed
  superseded revisions → rejected by trigger.
- In-txn creation (revision + attribution + seal) succeeds.
- Tampered content / metadata / hash / attribution / membership → read denied.
- Bad ancestry (cross-article, self-ref, rev-1-with-base, base-unsealed,
  base-newer, working-pointer-unsealed) → rejected.
- Same-desk unrelated Staff denied on list/read/edit/preview/history/diff.
- Oversized (>1 MiB) and deeply nested payloads rejected without unbounded work;
  valid nested blocks pass; credentialed URLs rejected.
- M01–M03 focused suites stay green.

## 6. Lane ownership (disjoint writes)

- Lane DB: `infra/postgres/migrations/005-*`, `packages/db/src/*` (migration
  loader + `schema/articles.ts`), `tests/m04-00-seal.test.ts` (DB-boundary).
- Lane SVC: `packages/auth/src/service.ts` (seal flow, v2 verify, read-path
  checks, staff access), `packages/validation/*` + safe-URL policy,
  `tests/m04-00-*.test.ts` (service/resource/authz).
- Lane E (review): no implementation writes; reviews all Wave 0 diffs.
- Orchestrator: this contract, integration, full regression, reports, PR.
