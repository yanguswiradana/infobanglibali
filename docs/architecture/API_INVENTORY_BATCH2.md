# API Inventory — Batch 2 (M05 Media + M06 Taxonomy)

Implemented CMS same-origin routes under `apps/cms/src/app/api/v1/`,
mapped to `docs/architecture/API_CONTRACT.md` §2 planned rows.
Envelope/If-Match/Idempotency-Key/CSRF/auth/audit rules follow the
contract; this file records only what Batch 2 actually implemented.

## M05 media (`MED-01`–`MED-05`)

Contract row: `POST /media/uploads`, `POST /media/uploads/:id/finalize`,
`PATCH /media/:id` (upload intent / finalize / metadata);
`GET /media`, `POST /media/:id/archive` (scoped list / archive).

| Method and CMS path                        | Purpose                                                                                                  | Key contract binding                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `POST /api/v1/media/uploads`               | Create scoped upload intent (unpredictable key, expiry, quota/rate)                                      | `media.upload`; Idempotency not required here — intent creation is idempotent by key |
| `POST /api/v1/media/uploads/[id]/finalize` | Verify bytes (size/checksum/magic), move out of quarantine, open processing job                          | `media.upload`; **Idempotency-Key required**                                         |
| `GET /api/v1/media`                        | Scoped asset list (state/kind/desk filters, bounded)                                                     | `media.read` (Owner read-only; Admin scope; Staff own/assigned)                      |
| `GET /api/v1/media/[id]`                   | Asset detail + rights metadata                                                                           | `media.read`, same scope                                                             |
| `PATCH /api/v1/media/[id]`                 | Metadata/rights edit (typed fields; bumps asset version → re-binding)                                    | `media.edit`, `If-Match`                                                             |
| `GET /api/v1/media/[id]/variants`          | Immutable variant refs (id, version, checksum, state) for picker binding                                 | `media.read`, same scope                                                             |
| `POST /api/v1/media/[id]/archive`          | Archive with dependency feedback (no destructive delete while referenced)                                | `media.archive` (Admin)                                                              |
| `GET /api/v1/media/[id]/preview`           | Authorized processed-variant bytes only (no-store, sniff-safe, attachment; 410/409 on revoked/not-ready) | `media.read` re-checked per request                                                  |

## M06 taxonomy (`TAX-01`–`TAX-04`)

Contract row: `GET/POST/PATCH /taxonomy/:kind*` (terms, suggestions,
merge proposals, merge, publish).

| Method and CMS path                                                                                                    | Purpose                                                                                                                                                          | Key contract binding                                                              |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `GET/POST /api/v1/taxonomy/[kind]`                                                                                     | List/search (+kind `categories`,`regions`,`tags`); create term                                                                                                   | read: `taxonomy.read`; create: Admin `taxonomy.create`, `If-Match` on write paths |
| `GET/PATCH /api/v1/taxonomy/[kind]/[id]`                                                                               | Term detail / rename-admin-code edit (version bump)                                                                                                              | Admin `taxonomy.edit`                                                             |
| `POST /api/v1/taxonomy/[kind]/[id]/archive`                                                                            | Archive term (blocked when referenced)                                                                                                                           | Admin `taxonomy.edit`                                                             |
| `POST /api/v1/taxonomy/[kind]/[id]/move`                                                                               | Transactional hierarchy move (cycle-checked under row locks)                                                                                                     | Admin `taxonomy.edit`                                                             |
| `GET /api/v1/taxonomy/tags/[id]/aliases`, `POST/DELETE /api/v1/taxonomy/aliases`                                       | Namespace-scoped alias CRUD                                                                                                                                      | Admin `taxonomy.edit`                                                             |
| `GET/POST /api/v1/taxonomy/suggestions`, `PATCH /api/v1/taxonomy/suggestions/[id]`                                     | Staff suggestion workflow + Admin approve/reject                                                                                                                 | `taxonomy.suggest` (Admin/Staff); decision Admin                                  |
| `GET /api/v1/taxonomy/merge-proposals`, `POST /api/v1/taxonomy/merges`, `POST /api/v1/taxonomy/merge`                  | Propose merge with impact preview (source/target/version binding, proposer≠decider CHECK) / direct merge-terms apply path                                        | `taxonomy.merge` (conditional Admin + independent approval)                       |
| `GET /api/v1/taxonomy/merges`, `GET /api/v1/taxonomy/merges/[id]/preview`, `POST /api/v1/taxonomy/merges/[id]/publish` | Review queue, impact preview, apply merge (re-points junctions, writes redirect, retires source)                                                                 | `taxonomy.merge.publish` (conditional Admin + independent approval)               |
| `GET/POST /api/v1/taxonomy/redirects`                                                                                  | Internal redirect registry (IDs only, never external URLs)                                                                                                       | Admin read/manage                                                                 |
| `GET/PUT /api/v1/taxonomy/revisions/[revisionId]/classification`                                                       | Revision-scoped classification read/write (1 primary category, ≤3 secondary, primary region where required, ≤10 tags; pre-seal replaceable, post-seal immutable) | `article.edit` on the owning article (Staff own/assigned; Admin scope)            |

## Studio integration (shared, Lane F)

Articles revisions endpoint accepts optional `references: { media[], taxonomy }`
(validated by `revisionReferencesSchema`); omitted `references` preserves the
M03 v2 path. Reads return `references` snapshots for preview/diff. No raw
URLs, no HTML: typed IDs only.

## Explicitly NOT implemented (M07+)

Public activation endpoints, projection reads, public media derivative
activation, CDN/R2 promotion, search indexing, public redirect routing —
all remain absent by design; `portal_reader` gains no new access.
