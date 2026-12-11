# M03 implementation and acceptance — Article Studio

Branch `feature/m03-article-studio` from merged main `1b8436899a650207bb24fdce18bc5b292be8be93` (M02 closeout, PR #10 merged). Authorization: `docs/decisions/M03_AUTHORIZATION.md` (ART-01–ART-05 only). D024 authoritative; historical six-role text ignored per contract recon.

## ART-01 — immutable revision model (done)

- `infra/postgres/migrations/003-m03-article-studio.sql` (additive; 001/002 untouched): `editorial_profiles` (unique slug, optional user link), `articles` (unique slug format-checked, owner, desk scope, deferrable `working_revision_id`, `version`, draft-only guard `publication_state='draft' AND published_revision_id IS NULL`), `article_revisions` (`UNIQUE(article_id, revision_no)`, canonical JSONB, title/summary/SEO/type/`risk_flags`/embargo/hash/creator, `created_at` only), `revision_workflow` (mutable `review_state='draft'` + version + policy, separate from immutable snapshot), `revision_contributors` (unique per revision+user), `revision_authors` (unique per revision+profile and per revision+order).
- DB-enforced invariants (`enforce_article_revision_invariants`, `SECURITY INVOKER`, locked `search_path`): no UPDATE/DELETE on revisions/contributors/authors, immutable `article_id` binding, working pointer must belong to the same article.
- Least privilege verified live on disposable PostgreSQL 18.7: `cms_runtime` gets SELECT/INSERT/UPDATE on `articles`, `revision_workflow`, `editorial_profiles`; SELECT/INSERT only on revisions/contributors/authors; DELETE revoked everywhere; all six revoked from PUBLIC. `portal_reader` and `worker_publisher` denied; `cms_runtime` DDL denied. Verified via `relacl` inspection plus 12-test DB privilege suite and M03 negative SQL tests.
- Migration rerun-safe (idempotent constraints) and applied through `applyM03ArticleMigration` (advisory lock `72819403`) alongside M01.

## ART-01B/C — article service and HTTP API (done)

- `packages/auth/src/service.ts` (+`createArticle`, `saveRevision`, `listArticles`, `getArticle`, `getRevision`, `listRevisions`, `getPreview`, `diffRevisions`): post-lock authorization with `lockAndAuthorizeInTx` (global order articles → users → sessions → grants), fresh timestamps, no permission union; Owner gets `PERMISSION_DENIED` on mutation and metadata-only reads (content excluded by role gate); Admin desk grants constrained by `deskScopeKey`; staff limited to own/desk scope (no fabricated assignment); Owner active grant with explicit target grants still cannot mutate (no `article.*` in owner set).
- Concurrency: `If-Match` + `expectedVersion` + `baseRevisionId`; stale writes return 409 (`VERSION_CONFLICT`/`STALE_REVISION`) without partial writes; concurrent same-base saves resolve to exactly one winner (`Promise.allSettled` in tests, M01 F01 lesson applied). No-op saves detected by canonical hash + metadata equality and return the current revision without inserts. Contributor lineage = base contributors ∪ creator (immutable `user_id`, survives role switches); authors must be existing contributors (foreign attribution rejected 403); creation auto-provisions the creator profile.
- HTTP (`apps/cms/src/app/api/v1/articles/**`): POST create (201), GET list (cursor `createdAt+id`, bounded limit, `own|desk|all`), GET one, POST `:id/revisions` (If-Match required and equal to body), GET history (cursor by revisionNo), GET single revision, GET preview (`private, no-store` + `X-Robots-Tag: noindex, nofollow`), GET diff (bounded 200 changes, added/removed/modified). Standard envelope, Indonesian-safe error codes, no stack traces, no raw SQL errors, mass assignment neutralized (explicit field mapping server-side; strict schemas reject unknown keys at the route layer with 422).
- Deferred: assignment persistence (M04), taxonomy/media binding (M05/M06), publication fields (stay NULL by CHECK), approval/scheduling/publish APIs (M04), Owner oversight DTO (owner sees only metadata; denied otherwise).

## ART-02 — typed editor (done)

- Canonical schema `cms-blocks/1` (`@ibb/domain` + zod in `@ibb/validation`): paragraph, heading 1–3, bullet/ordered lists (nested to depth 3), blockquote-of-paragraphs, bold/italic/link runs; unknown nodes/marks/attributes rejected; conservative caps (100 blocks, 200 nodes, depth 3, 50k chars, 2k attr/URL); `http(s)`-only URLs after control-character screening; no keyword censorship (SEC-17: legitimate gambling journalism validates and saves).
- Tiptap pins `@tiptap/*@3.35.1` exact (published 2026-11-27, ≥7-day minimumReleaseAge satisfied, MIT, React 19 peer, no advisories; lockfile passes `trustPolicy`/`no-downgrade`). Minimal extension set mirroring the schema: document/paragraph/text/heading/bold/italic/bullet/ordered/list-item/blockquote/link/history/hard-break. No unsafe embeds, no image/table extensions (M05/M06 own those), no collaboration/cloud.
- Bidirectional mapping (`apps/cms/src/lib/article-content.ts`): Tiptap JSON → canonical (unknown dropped with subtree, headings clamped, links re-validated, nested list text preserved) and back for editing. 5 round-trip/sanitization unit tests.
- Studio UI (`apps/cms/src/app/(workspace)/berita/**`): scoped list with cursor paging, create form (slug/desk/title client+server validated), editor with labeled toolbar (toggle buttons with `aria-pressed`), metadata inspector (title/summary/type/SEO/embargo/risk/authors read-only), no `dangerouslySetInnerHTML` anywhere in CMS or renderer (verified by grep).

## ART-03 — autosave, concurrency, recovery (done)

- Autosave debounce 2000 ms after last edit; status idle/dirty/saving/saved/error/conflict announced via `role="status"` (Indonesian); saved only after server confirmation (with time + revision); failed saves keep edits and offer retry; an earlier autosave bug (beforeunload cleanup killing the pending timer) was found and fixed in this branch.
- Conflict UI: server version shown, explicit choices (reload from server / rebase local edits onto server version and re-save); no silent loss, no force overwrite (409 only). Verified live with two concurrent sessions (second saver sees conflict, local text preserved, rebase → saved as new revision).
- Recovery: in-memory only; `beforeunload` guard while dirty; reload reopens the last committed revision (verified: failed save → retry after DB outage → reload shows committed text). LocalStorage/IndexedDB persistence deliberately absent (no unencrypted draft bodies at rest); documented limitation.
- Owner switching during editing revalidates per-request through M01 session/epoch checks; revocation races fail closed (tested).

## ART-04 — protected preview and history (done)

- Preview renders the exact permitted revision via the shared renderer, server-side session + object-scope check per request, `private, no-store`, no public tokens, no portal route. Cross-article references 404 without disclosure.
- History lists revision number, timestamp, title and per-revision preview; ordering newest-first with cursor paging; content excluded from list payloads.
- Structured diff compares title/summary/SEO/type/risk/embargo plus per-index block changes (`blocks[i]`, added/removed/modified), capped at 200 entries, rendered with text labels (Ditambah/Dihapus/Diubah), not color alone.

## ART-05 — renderer and integrity (done)

- `@ibb/content-renderer` (shared, portal-ready): allowlisted React elements, text escaped by construction, links re-validated with `rel="noopener noreferrer"` + `_blank`, unknown nodes render `null`, recursion depth-guarded; `articlePlainText` helper for non-HTML contexts.
- URL policy centralized in `@ibb/domain.isAllowedArticleUrl` (scheme allowlist, control/whitespace rejection, hostname required); no server-side fetching, previews or redirects (SEC-09: verified no `fetch` of arbitrary URLs in CMS/server code paths).
- Canonical hash: SHA-256 over `canonicalSnapshotJson` (sorted keys; covers schema version, content, title/summary/SEO/type/risk/embargo; excludes volatile IDs/timestamps). Server-computed only; client hashes never trusted; stable ordering/nested/Unicode verified by unit tests; stored per revision, compared for no-op detection, and returned for future M04 exact-revision approval.
- Anti-judol posture: typed schema + URL policy + allowlisted renderer + immutable revisions + authorization + audit, without keyword blocking (SEC-05/SEC-09/SEC-17 covered below).

## Verification evidence

- Unit: `test:m03` — schema 10/10 (valid, unknown nodes/marks/attrs, nesting, payload caps, unsafe/obfuscated links, script-in-text inertness, version rejection, hash stability/change detection, metadata/slug/desk, legitimate gambling journalism), mapping 5/5 (round-trip, clamp, drop, hard-break), renderer 3/3 (allowlist, fail-closed unknown/version, plain text).
- Real PostgreSQL: `tests/m03-article-service.test.ts` 10/10 (create+revision1+lineage, owner denial/oversight, optimistic concurrency+no-op+durable denied audit, concurrent-winner, cross-article/cross-desk denial, trigger immutability, author injection denial, portal/worker/DDL denial, mass-assignment neutralization, revocation race 401, cursor paging, preview+diff) and `tests/m03-article-api.test.ts` 3/3 (authN/CSRF, full HTTP journey incl. If-Match mismatch/stale/preview headers/diff, owner/cross-article denial), each in isolated sequential runs against disposable PG 18.7 (`test:m03` green, exit 0).
- Browser E2E (synthetic accounts, three+ sessions, desktop 1440/1280/1024/768/390/320): login+MFA per role, Berita nav scoping (owner excluded), create form validation, typing/formatting/toolbar/link allow+deny, malicious `<script>`/`<img onerror>`/`javascript:` payload inert in preview (0 script/img nodes, no fetch), explicit + autosave with visible state, conflict two-session flow with both resolutions, history/diff/preview per revision, cross-desk and Owner denial pages, logout/back-navigation to login, no horizontal overflow, reduced-motion honored (no motion to reduce), console free of app errors. Screenshots indexed in `docs/development/evidence/m03-studio/`.
- Regression gates on this branch: `pnpm test` 101/101, `test:m01` 20/20 (incl. RA-F01 trigger-catalog update for the 4 new M03 triggers), `test:m02` incl. updated Berita expectation, `test:database` 12/12, `test:demo` 25/25 + isolation/headers/artifacts, full `typecheck`, all four `build`s (CMS routes include new `/berita*` and `/api/v1/articles*`), `audit` (1 pre-existing low), Gitleaks 0 findings, Semgrep `p/default` 0 findings. Hosted M03 workflow added (`.github/workflows/m03-article-studio.yml`, pinned SHAs mirrored from M01); CI verification pending push.
- SEC-05 (script/HTML/unsafe URL in blocks): rejected at schema + inert at render; verified by unit, integration and live paste tests. SEC-09 (private IP/media URL fetch): no server fetch exists; verified by code inspection + no outbound requests in tests. SEC-17 (legitimate gambling journalism): synthetic crime-report content saves and renders; no keyword lists anywhere in the stack.

## Hardening lanes R01–R06 (accelerated closeout — 2026-12-10)

Four parallel lanes with disjoint file ownership, reconciled at integration; no M04 implementation.

- Lane A (revision integrity/attribution/ancestry/no-op): fixed duplicate `authorProfileIds` 500/422 paths (dedupe before validation), author-only changes now create a revision instead of being swallowed as no-op (author set compared, order preserved), `embargoAt` normalized to UTC instant before hashing/comparison (killed redundant autosave revisions), profile provisioning moved off the no-op path, base-revision ancestry regression test added.
- Lane B (staff scope matrix, new `tests/m03-article-scope.test.ts`, 9 tests): staff own read/edit/history/preview, cross-owner denial, cross-desk denial, unassigned-scope empty, desk/org admin matrix, owner metadata-only, unauthenticated 401 on all routes, malformed IDs/cursors, route identity forwarding. No route/service holes found — enforcement already in service.
- Lane C (bounded input/structural validation): control characters now rejected in all metadata fields (PostgreSQL-safe), counters capped at 2³¹−1, cursors tightened (article base64url ≤160 chars charset-locked, revision `^[1-9][0-9]*$` ≤10 chars), validator double-counting of text length and depth-budget consumption by string leaves fixed, client Tiptap mapping now emits bounded output (run/block/node budgets, depth cap).
- Lane D (independent security review, read-only): PASS on integrity/URL policy/renderer/session regression; one BLOCKER found and fixed in-cycle — `createArticle` accepted `user_id IS NULL` profiles as authors while `saveRevision` denied them (aligned to deny; no migration, house profiles remain possible but unattributed).
- Orchestrator follow-ups from Lane C notes: `parseJsonBody` hard body cap (1 MiB declared, post-parse guard), `decodeCursor` now requires UUID `id` + ISO `createdAt`, revision cursor rejects trailing junk (`^[1-9][0-9]*$`).
- M01 `RA-F01` trigger catalog scoped to M01-owned tables (exactness preserved across schema growth); M03 catalog covered by its own service test.

## Deferred and residual

- M04: approvals, transitions, assignment persistence/queue, scheduling, publish/outbox, corrections. M05: uploads/processing. M06: taxonomy/regions/tags binding (desk keys free-form `desk:<slug>` until then; slug collisions across desks possible by design, uniqueness is global). M07: public projection (no public draft route exists; verified portal cannot read private tables).
- Attribution editing UI (add/remove authors post-creation) is API-ready but UI shows read-only authors; authors default to base lineage on edit.
- Embed/table/image blocks deferred to M05/M06 (schema rejects them today with 422).
- Recovery is in-memory; no offline draft persistence; AT/screen-reader and physical-device checks remain documented follow-ups.
- No exports, no AI writing, no analytics on drafts; audit carries action/actor/target/outcome only.

## Files and rollback

New: `infra/.../003-*.sql`, `packages/db/{m03-migrations,articles}`, `packages/domain/articles.ts`, `packages/validation/articles.ts`, `packages/content-renderer/render.tsx`, CMS `berita/**` pages + editor + `article-content.ts`, 5 M03 test files, CI workflow, evidence set. Modified: auth service (article surface), CMS nav/workspace/API layer (new article routes), Demo/CMS/M02 tests for catalog updates, `MASTER_BACKLOG`, this report + security review. Rollback: revert the M03 commits (additive migration never ran in production; disposable DBs only).
