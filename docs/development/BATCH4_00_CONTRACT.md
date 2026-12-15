# Batch 4-00 Shared Contract & Evidence Matrix (`00-00`)

- **Branch**: `feature/batch-4-public-portal-search-seo`
- **Pinned Baseline (`main`)**: `24699ee9e4592a22944459a427d7d02a715920d8` (tree `0b33af73ea415274b02d5e7166570c7101338237`, PR #16 CI-only bootstrap merged; product baseline M07 PR #15 `597b5c4fdc29345be21785657807f1bdb57f3188`).
- **Scope**: Batch 4-00 entry gates (`00-00`–`00-14`) only. **M08 (`PORT-01`–`PORT-05`) and M09 (`SEO-01`–`SEO-04`) remain blocked** until all 15 Batch 4-00 tasks pass and receive separate downstream owner authorization.
- **Environment**: Local-only with disposable PostgreSQL, S3Mock, and synthetic data. Zero hosted runner minutes.

---

## 1. Centrally Allocated Forward-Only Migrations & Lock Order

Existing migrations `001`–`019` are immutable. Batch 4-00 adds forward-only idempotent migrations registered in `packages/db/src/migration-chain.ts` (`applyMigrationsToLatest`):

1. `020-b4-00-layout-approval.sql` (advisory lock `72819420`, `core_owner` / `projection_owner`):
   - Adds `private_core.layout_approvals` (or versioned approval state on `public_read.homepage_sections` + `private_core.layout_revisions`) binding `section_key`, `version`, `navigation_digest`, `layout_digest`, `requested_by`, `approved_by` (distinct actor from `requested_by`, live `layout.approve` / `layout.edit` grant), `approved_at`, `activated_at`, `activated_by`.
   - `cms_runtime` scoped `SELECT, INSERT, UPDATE`; `REVOKE DELETE, TRUNCATE`; `REVOKE ALL FROM PUBLIC`.
2. `021-b4-00-incident-and-comparator.sql` (advisory lock `72819421`, `projection_owner` / `ops_owner`):
   - Hardens `public_read.serve_incidents` & `public_read.report_serve_incident` with bounded detail (`<= 256` chars, redacted), deterministic deduplication window + per-minute rate/volume cap, and durable persistence independent of aborted publish transactions.
   - Adds `ops.approved_render_manifests` (owned by `ops_owner`; **no write/insert/update/delete grant to `cms_runtime` or `worker_publisher`**; `SELECT` only to `integrity_reader`) and `ops.comparator_incidents` (append-only; `integrity_reader` `EXECUTE` on narrow `ops.record_comparator_incident(...)` `SECURITY DEFINER` function; `REVOKE ALL FROM PUBLIC`).
   - Grants `integrity_reader` `USAGE` on `public_read` + `SELECT` on `public_read.published_articles`, `public_read.homepage_sections`, `public_read.serve_incidents` (never `private_core`, never writes to `public_read`).
3. `022-b4-00-breaking-expiry.sql` (advisory lock `72819422`, `core_owner`):
   - Adds `expires_at` (`timestamptz`) and `rolled_back_at`, `rolled_back_by`, `rollback_to_revision_id` to `private_core.publication_breaking` (preserving existing rows).

**Lock Order (extends M07 §8)**:
`article_revisions → publication_schedules → publication_events/corrections/withdrawals → published_articles/published_media (015) → layout_revisions/curation/navigation (016/020) → preview/breaking (018/022) → emergency_controls → outbox → audit → serve_incidents/comparator_incidents (019/021)`.

---

## 2. Frozen Interfaces & Invariants

### A. Layout Approval & Activation (`00-01`, `00-10`)
- Normal CMS routes for sections/curation/navigation:
  - Existing: `/api/v1/curation/queues`, `/api/v1/curation/navigation` (`packages/auth/src/curation.ts`).
  - Added/wired: `/api/v1/curation/sections` (draft update, submit/approve by distinct actor with live grant, activate with live recheck of activating actor's grant & scope, independent approver eligibility & currency, and exact `version` + `layout_digest` + `navigation_digest`).
- `navigation_entries` retains internal-path-only (`^/[a-z0-9/_.-]*$`), one-hop redirect rule, and cycle check (max depth 32). Off-site, scheme-relative (`//`), and unsafe targets are rejected.

### B. Independent Comparator & Bounded Durable Incident Reporting (`00-02`, `00-04`)
- **Manifest custody**: `ops.approved_render_manifests` is held outside `cms_runtime` and `worker_publisher` control (no write/update/delete grants to CMS or projection writers).
- **Comparator (`integrity_reader`)**: fetches allowlisted bounded local public URLs (`/api/v1/public/sections`, `/api/v1/public/sections/:key/articles`, `/api/v1/public/articles/:id`, and portal `/`), bounded timeout (`<= 5000ms`), explicit exclusions for dynamic `publishedAt` / `fetchedAt` / `requestId` fields. Compares rendered order, visibility, placements, labels, internal links, and SEO metadata against the manifest. Emits a distinct redacted comparator receipt (`ops.record_comparator_incident`) on mismatch and triggers fail-closed serving when configured.
- **Serve/Publish Incident Reporter (`00-04`)**:
  - `portal_reader` holds `EXECUTE` only on `public_read.report_serve_incident` (no table DML on `serve_incidents` or any other table).
  - Bounded fields: `article_id` (uuid), `code` (allowlisted `SERVE_*` / `PUBLISH_*` enum), `expected_digest` / `actual_digest` (64-hex or `none`), `detail` (`<= 256` chars, redacted — zero article body, private evidence, SQL, tokens, or secrets).
  - Deduplication & cap: suppresses identical `(article_id, code, expected_digest, actual_digest)` within a 60s window and caps per-minute inserts.
  - **Durability**: called on an independent pool/autonomous connection outside any publish transaction that may roll back, so the first actionable receipt survives publish rollback and process restart.
  - **Fail-closed sink**: if the incident sink is unavailable or rejects writes when required (`STRICT_INCIDENT_SINK=1` or fail-closed mode), public serving returns 404/503 fail-closed and publication blocks with a bounded redacted error (`INCIDENT_SINK_UNAVAILABLE`).

### C. Projection Isolation & Media Delivery (`00-03`, `00-05`)
- `portal_reader` has `USAGE public_read`, `SELECT` on `published_articles`, `published_media`, `homepage_sections` (plus pre-existing M00 `approved_items`/`approved_manifest`), and `EXECUTE` on `public_read.report_serve_incident`. Zero access to `private_core`, `ops`, `audit`, or any DML.
- Missing `PORTAL_READER_DATABASE_URL` fails closed (`PUBLIC_READ_NOT_CONFIGURED`).
- Media delivery (`GET /api/v1/public/media/[asset]/[variant]`): verifies owning `published_articles` row (`withdrawn_at IS NULL`, `payload_canonical` sha256 == `payload_digest`, `payload.media` contains matching `(assetId, variant, checksum)`), `media_variants.state = 'ready'`, `published_media` binding, and `verifyVariantChecksum(body, checksum)`. Shared derivatives remain servable while at least one valid published binding exists; withdrawing the last valid binding removes access. Headers: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`.

### D. Canonical Row Integrity & Feed Field Authority (`00-06`, `00-07`)
- **Publish-time integrity (`00-06`)**: `syncPublicProjectionInTransaction` (scheduled publication & rollback) and `verifyLivePublicPayload` fail closed (`409 PROJECTION_INTEGRITY_FAILED` / `PAYLOAD_DIGEST_MISMATCH`) if an existing `published_articles` row is inconsistent, recording a durable redacted receipt via `00-04` outside the aborted transaction without silent overwrite. Explicit authorized manual republish (`publishArticleToPublic`) also records the durable `PUBLISH_PRIOR_PROJECTION_TAMPER` receipt before healing the projection (preserving `M07_CONTRACT.md` §4 and `tests/m07-public-publish.test.ts` heal semantics).
- **Feed Field-by-Field Authority Map (`00-07`)**:
  - `articleId`, `revisionId`, `sealedDigest`, `section`: verified from `payload_canonical` (sha256 == `payload_digest`, parsed via `parseCanonicalPublicPayload`) and matched against row columns (`article_id`, `revision_id`, `sealed_digest`). Convenience `payload` JSONB is **never trusted** for serving or membership.
  - `eligibility` (`withdrawn_at IS NULL`, `embargoAt <= now`, `breaking` not expired): authoritative `published_articles.withdrawn_at`, `payload_canonical.embargoAt`, and `publication_breaking` state.
  - `manual` order & `hybrid` precedence: authoritative `curation_queues.mode` + `homepage_sections.manual_picks` order.
  - `publishedAt` (transport metadata outside canonical digest): verified against `published_articles.published_at` / `publication_events` lifecycle authority; never trusted from convenience JSONB alone.
  - **Deterministic tie-breaking & cursor pagination**: `ORDER BY published_at DESC, article_id DESC`; keyset cursor `(publishedAt, articleId)` validated strictly; bounded candidate scan ensures invalid/tampered candidates cannot displace eligible results.

### E. Unified Lifecycle, Protected Preview, Breaking Expiry & Rollback (`00-08`, `00-09`, `00-11`, `00-12`)
- **Manual + Scheduled convergence (`00-08`)**: `runDueSchedules` (`packages/auth/src/workflow-schedules.ts`) converges on the M07 `public_read.published_articles` projection path (v3-only `requireV3ForPublication`, independent approval currency, embargo/freeze, `verifyLivePublicPayload`, atomic projection + `articles.publication_state = 'published'` + outbox + audit).
- **Withdrawal, Correction, Republish & Purge (`00-09`)**: same-key/same-scope idempotent replay returns recorded outcome without re-publishing; divergent key reuse conflicts (`409`); stale/repeated purge scoped to `(articleId, supersedesRevisionId)` cannot withdraw a newer replacement revision or still-eligible shared media.
- **Protected Preview (`00-11`)**: `GET /api/v1/articles/[id]/preview` supports authenticated CMS session + token redemption (`redeemGrant` via header/query token, stored as sha256 `token_hash`, bound to exact `revisionId` and `sealedDigest`, atomic single-use, hard expiry `<= 15 min`, revoked on withdrawal/supersession). Preview pages, APIs, media, and errors return `Cache-Control: private, no-store` and `X-Robots-Tag: noindex, nofollow`. Tokens are never written to retained URL/access/app/audit/error logs.
- **Breaking Expiry & Audited Rollback (`00-12`)**: `publication_breaking.expires_at` enforced using server clock (`now >= expires_at` excludes breaking badge/pin across feeds and views); `rollbackPublicArticle` restores only an explicitly eligible approved v3 revision with audit + outbox + revision-scoped purge and cache reconciliation (`no-store` preserved).

---

## 3. Lane & Reviewer Ownership + Command Matrix (`00-01`–`00-14`)

- **O** (Orchestrator): `00-00`, `020`–`022` migrations, `migration-chain.ts`, lock order, shared DTOs.
- **L** (Layout/CMS): `00-01`, `00-10` (`packages/auth/src/curation.ts`, `apps/cms/src/app/api/v1/curation/sections/**`, `apps/cms/src/app/(workspace)/bagian/**`).
- **P** (Projection/Media/Feed): `00-03`, `00-05`, `00-06`, `00-07` (`packages/auth/src/public-delivery.ts`, `packages/auth/src/workflow-publication.ts`).
- **I** (Comparator/Incident): `00-02`, `00-04` (`packages/auth/src/serve-incidents.ts`, `packages/auth/src/render-comparator.ts`).
- **W** (Lifecycle/Preview/Breaking): `00-08`, `00-09`, `00-11`, `00-12` (`packages/auth/src/workflow-schedules.ts`, `packages/auth/src/preview-grants.ts`, `packages/auth/src/publication-breaking.ts`, `apps/cms/src/app/api/v1/articles/[id]/preview/route.ts`).
- **Q** (Independent Verification): `00-13`, `00-14` (independent review session/check, full `verify:fast`, `verify:local`, `test:m01`–`test:m07`, `test:database`, `test:e2e:m05m06`, `test:e2e:m07`, `test:demo*`, `pnpm audit --audit-level high`, Gitleaks, Semgrep, and new Batch 4-00 negative/positive suite `tests/b4-00-*.test.ts`).
