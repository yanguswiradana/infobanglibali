# M07-00 shared contract — Publication & Layout (normative)

Batch: `feature/m07-publication-layout` from `origin/main@f93d5f8`.
Authorization: `docs/decisions/M07_AUTHORIZATION.md`. Master prompt:
`docs/development/M07_MASTER_PROMPT.md` (plan). Milestone:
`docs/milestones/M07_PUBLISHING_HOMEPAGE.md` (PUB-01–PUB-05).
Official amendments (§8) override older defer semantics on the M07 path only;
M04/Batch-2 paths are unchanged.

## 1. Identity and lifecycle

- Publication acts only through the established identities: CMS runtime
  (`cms_runtime`, live grants), scheduler worker (`worker_publisher`, lease
  identity `worker_publisher:<name>`), and public reads (`portal_reader`).
  No new runtime identity unless the contract is amended.
- Article lifecycle is unchanged (draft → in_review → approved → published;
  schedules/embargo/freeze per M04). M07 adds only the public-projection
  leg: eligible sealed revision → canonical public payload → projection
  write → portal read. Withdrawal/correction keep M04 semantics and must
  reconcile the projection (delete/stale-mark + purge signal).
- Forward-only migrations 015–019 (below). Never rewrite 001–014. Only the
  orchestrator integrates shared migration registration and shared
  article-service changes. Advisory locks continue the sequence
  (015→72819415, 016→72819416, 017→72819417, 018→72819418, 019→72819419).

## 2. Centrally allocated migrations (orchestrator-owned)

- `015-m07-public-projection.sql` — `public_read` relations (NOT
  `private_core`): `published_articles` (article_id PK, revision_id,
  sealed_digest, `payload_digest`, `payload_policy_version`,
  `payload_canonical` (byte source of truth for the digest), payload jsonb,
  published_at, withdrawn_at; guarded by an
  `enforce_published_revision_eligible` trigger: v3-only, digest/binding
  match, digest required, payload carries the sealed revision), `published_media`
  (live-bound ready-variant refs with a binding guard trigger; no quarantine
  keys), `homepage_sections` (typed fixed-shell registry). `portal_reader`
  gets `USAGE public_read` + `SELECT` on exactly these three new relations
  (plus the pre-existing M00 `approved_items`/`approved_manifest` fixture
  grants, untouched); `REVOKE ALL` from `PUBLIC`.
- `016-m07-curation.sql` — `private_core` curation writes:
  `curation_queues` (desk-scoped, manual/automatic/hybrid mode, version),
  `navigation_entries` (internal paths only, one-hop redirect rule reused
  from taxonomy: IDs, never external URLs). `cms_runtime` scoped
  SELECT/INSERT/UPDATE; `REVOKE DELETE,TRUNCATE`; `worker_publisher`
  SELECT-only.
- `017-m07-payload-integrity.sql` — SEC-16 binding columns on the
  projection side: `payload_digest` (sha256 of the canonical public
  payload, stored at publish), `payload_policy_version` (anti-judol rule
  version used at publish rescan), `payload_canonical` (byte source of
  truth for the digest — jsonb key order is not preserved). Verification
  is layered: the service binds and re-verifies (publish + schedule-claim
  helper + serve-time canonical re-hash); the DB trigger enforces
  digest-presence, binding match, and media binding validity. No new
  runtime writes beyond the projection writer.
- `018-m07-preview-breaking.sql` — `preview_grants` (single-use exhangeable
  token hash, revision binding, expiry ≤15 min, revocation on
  withdraw/supersede) + breaking/rollback journal
  (`publication_breaking`: supersedes chain, purge receipts). Least
  privilege per §7; tokens never logged in clear.
- `019-m07-serve-integrity.sql` — serve-time incident log (F01 closeout):
  append-only `public_read.serve_incidents` (article id, code, expected /
  actual digests, redacted detail — never content) + SECURITY DEFINER
  `report_serve_incident` owned by projection_owner. Readers hold EXECUTE
  only, never table writes. The read path reports tamper best-effort and
  always fails closed to the indistinguishable 404.
- Triggers: projection writes allowed only from sealed v3 revisions
  (trigger asserts `integrity_version='v3'` + digest equality with the
  live revision row); direct SQL writes outside the service fail closed.
  Re-runs are idempotent (`IF NOT EXISTS`/`DROP+CREATE` pairs that never
  conflict with populated data); no statement may fail on populated v3 or
  repeat-approval data (migration regression suite proves it).

## 3. v3-only M07 entry (Amendment 1)

- The M07 publication path enforces `integrity_version === 'v3'` at entry
  via a new `requireV3ForPublication` guard called before the M07 publish
  transaction (manual path) and before scheduled public sync (Lane E
  follow-up reuses the same guard; M04 schedule execution itself is
  unchanged). v1/v2 revisions are rejected with `LEGACY_REVISION_INELIGIBLE`
  never deferred: the M04 gates' `defer→ok` behavior is preserved for M04
  paths but is NOT the M07 path.
- Legacy content enters publication only as a NEW v3 revision (sticky
  lineage carries bindings forward) plus a FRESH independent approval on
  that revision (`evaluateApprovalState` currency on the new revision;
  old approvals never transfer).
- `assertClassificationComplete` (primary category + primary region for
  news + limits) and the media/taxonomy gates run on the v3 revision at
  schedule time AND at publish-execute time (revalidation, not cached).

## 4. SEC-16 payload integrity (Amendment 3, F01/F02 closeout)

- The canonical public payload is built by a single pure builder
  (`@ibb/domain`, unit-tested), version-stamped `public-payload/2`: exact
  served fields — title, summary, SEO title/description, canonical slug +
  internal URL path (`/artikel/<slug>`), content blocks, ordered public
  author attribution (profile public names only, author_order preserved,
  never private contributor identities), resolved media refs
  (asset/version/variant/checksum only; never storage keys), taxonomy slugs,
  embargo, and the approved layout binding
  (`layout: { sectionKey, sectionVersion, navigationDigest }`). Transport
  metadata (`publishedAt`) is OUTSIDE the digest so schedule-claim and
  republish re-verification are byte-identical. Keys are code-unit ordered
  and the bytes NFC-normalized (locale-independent). `payload_digest =
sha256(canonicalPublicPayloadJson(payload))`, stored at publish and
  independently re-verified at (a) schedule claim, (b) publish execute,
  (c) projection write, (d) serve time (canonical column re-hash) — each
  recomputed from LIVE rows, never trusted from input. Independent of
  `sealed_digest` (different input, different purpose). `public-payload/1`
  is superseded: readers fail closed on it rather than silently
  reinterpreting it (no persisted production rows exist to migrate).
- Serve-time binding (F01): the ONLY served bytes are parsed from the
  verified `payload_canonical` column — the `payload` jsonb column is a
  write-path convenience copy and is never trusted. Verification is
  hash-of-canonical == stored digest, strict schema parse (exact v2 shape,
  `urlPath` bound to slug, layout section key bound to top-level section),
  and row binding (article/revision/sealedDigest match). Any failure fails
  closed to the indistinguishable 404 AND records a redacted incident
  (`SERVE_*` codes) through the narrow 019 reporter. Homepage feeds apply
  the same boundary per article (digest + parse + bound-section match);
  the media gateway additionally re-verifies the owning article's digest
  before any byte is considered servable.
- Approval-relevant metadata and layout are pinned at publish: SEO,
  slug/urlPath, authors, section version, and the navigation snapshot
  digest are part of the digest input. Later live edits never rewrite served
  bytes (A-semantics: delivery serves the approved bound snapshot). Stale
  schedule claims fail closed (`PAYLOAD_DIGEST_MISMATCH` via live
  recompute); a fresh publish re-binds. Layout edits are independently
  versioned and never touch article approvals. Media-rights drift breaks
  the v3 seal first (`APPROVAL_INELIGIBLE` at entry) — defense in depth
  above the payload binding.
- Payload-only tamper (direct projection edit, out-of-band media/term
  change) fails closed: digest mismatch → publish/schedule blocked,
  `projection.integrity` audit + `integrity.gate` outbox event with
  `{code, revisionId, expectedDigest, actualDigest}` (redacted, no content
  dump), incident pointer for responders. No silent repair.
- Anti-judol rescan at publish uses the CURRENT policy version and stamps
  `payload_policy_version`: re-run `canonicalDocSchema`,
  `isAllowedArticleUrl` on every link, media-grade text checks
  (`hasInvisibleOrBidi` for body text + riskFlags — a bare "Data: …" must
  never block; full `isPlainMediaText` for titles/metadata/media text),
  `hasOnlySafeEmbeddedUrls` on body text, hidden-text and link-pattern
  checks, and suspicious-change-vs-sealed-manifest comparison. Blockers
  quarantine the revision for reviewers (`CLASSIFICATION`/policy blocker
  codes); keyword alone never blocks (SEC-17; existing suites must stay
  green).

## 5. Projection isolation (Amendment 2, F03 closeout)

- `portal_reader` has ZERO access to `private_core` and `ops` (no USAGE,
  no SELECT, no EXECUTE) — enforced by grants + `tests/database-privileges`
  probes covering 015–019 relations and the new guard functions (Lane G
  acceptance item; the M07 test command runs green before it). Reads come
  EXCLUSIVELY from approved `public_read` relations (§2).
- CMS public routes run their projection reads EXCLUSIVELY as
  `portal_reader` (separate `publicDb` pool from `PORTAL_READER_DATABASE_URL`;
  missing config fails closed at boot). Documented exception: the media
  gateway keeps the scoped `cms_runtime` identity for its single private
  `media_variants` readiness lookup — and re-verifies the owning article's
  stored digest first, so tampered articles poison no bytes.
- Portal app still imports neither `@ibb/auth` nor `@ibb/db` (boundary
  test; `@ibb/domain` validators are public-safe). The portal homepage is
  `force-dynamic` and fetches the CMS public feed over HTTP
  (`CMS_PUBLIC_BASE_URL`, `no-store`); without the base URL it renders the
  honest empty state, never fixture content. Public reads never touch S3
  buckets directly; media bytes flow only through the variant gateway (§6).
- Draft preview is a separate authenticated path (PUB-04): short-lived
  `preview_grants`, no-store/no-cache, revoked on withdraw or supersede;
  preview URLs never indexed, never cached, never logged with content.

## 6. Safe media delivery

- Public delivery serves ONLY `ready` processed variants referenced by the
  published payload (asset/version/variant/checksum match), resolved
  server-side from `published_media`; no `quarantine_key`, no originals, no
  direct bucket access. `attachment`, `nosniff`, MIME allowlist (preview
  header policy reused).
- Media bindings are article-scoped with live checksum match (trigger
  enforced); per-revision exactness is enforced upstream by the approval
  gate, the media/taxonomy gates, and the sealed manifest comparison at
  publish time — the projection never binds an unapproved revision.
- Variant immutability (011) and the v3 seal stay the binding root: a
  rights/term drift after publish is a gate/integrity failure, not a silent
  swap. R2 remains unauthorized for live traffic (S3Mock only); promotion
  wiring stays behind explicit stubs, never live paths.
- Containment (F04): every public response carries `no-store` (articles,
  sections, feeds, variants, and their 404s — the CMS edge config already
  forces `private, no-store` app-wide; the routes set explicit `no-store`
  so the property holds even if the edge config changes) and every public
  route is `force-dynamic` — until reliable cache invalidation and purge
  reconciliation are proven. Withdrawn content and purged media 404 on the
  very next request; republish/rollback preserve exact revision
  eligibility. Preview stays private and no-store (article preview via the
  authenticated JSON envelope; media preview carries explicit
  `private, no-store`). No CDN and no live R2 sit in front of public
  delivery (pre-launch rule, E2E-proven).

## 7. Privileges (least privilege, 015–019)

- `portal_reader`: `USAGE public_read` + `SELECT` on the approved
  `public_read` relations only (+ `EXECUTE` on the narrow
  `report_serve_incident` function, never table writes). Denied everything
  else (existing denies stand).
- `cms_runtime`: scoped writes on curation/navigation/preview-grant tables
  - projection writes ONLY through the publish command interface (direct
    writes are guarded by the §2 trigger, never bypass it);
    `REVOKE DELETE,TRUNCATE` on curation/navigation/preview/breaking tables;
    no new reads on private media jobs/intents.
- `worker_publisher`: SELECT curation/schedule/projection rows + narrow
  projection INSERT/UPDATE (no DELETE) inside the publish transaction;
  no user/grant/secret writes, no media writes.
- `PUBLIC`: `REVOKE ALL` on every new table/function. New validator/guard
  functions: `REVOKE ALL FROM PUBLIC`, explicit EXECUTE only
  (`report_serve_incident`: `portal_reader, cms_runtime`).
- CMS runtime shape: `db` (cms_runtime) for all authenticated paths plus
  `publicDb`/`publicPool` (portal_reader) for the unauthenticated public
  routes; the feed route additionally uses `db` for exactly one narrow
  private lookup (curation queue mode — mode string only, queue content
  never leaves the resolver). Operators must set
  `PORTAL_READER_DATABASE_URL` wherever `CMS_RUNTIME_DATABASE_URL` is set
  (local `.env.local` generates both; E2E harnesses pass both); boot fails
  closed with `PUBLIC_READ_NOT_CONFIGURED` otherwise.

## 8. Publication gates (M07 wiring)

- Keep every M04/Batch-2 gate; ADD the M07 entry gate (`requireV3ForPublication`),
  the payload gate (`PAYLOAD_DIGEST_STALE/MISMATCH`), the policy gate
  (`POLICY_RESCAN_BLOCKED` + quarantine), and the projection gate
  (`PROJECTION_STALE`, `MEDIA_NOT_PUBLISHED`, `PREVIEW_REVOKED`).
- Gate order inside the publish transaction: v3 entry → approvals complete
  (fresh, current) → classification complete → media gate → taxonomy gate →
  policy rescan → payload bind → SEC-16 projection check → freeze check →
  atomic projection write + events + outbox + audit. Blockers are stable
  codes (no content in errors); every block writes redacted audit + outbox.
- Lock ordering (extends Batch 2 §140-148): `... → publication_schedules →
publication_events/corrections/withdrawals → published_* (015) →
curation/navigation (016) → preview/breaking (018) → emergency_controls →
outbox → audit`, row locks in this order; schedule-claim before freeze
  check; `FOR UPDATE SKIP LOCKED` within order.
- Authorization reuse (accepted): M07 publish/withdraw use the existing
  `article.publish` / `article.withdraw` permissions (same trusted
  actor set as M04). Public exposure is additionally gated by the v3-only
  entry, fresh independent approval, live eligibility gates, and the
  publish-time policy rescan — a separate `article.publish.public`
  permission is NOT introduced in M07; revisit if roles diverge.

## 9. DTOs and canonical payload

- `PublishedArticleDto { articleId, revisionId, revisionNo, sealedDigest,
payloadDigest, payloadPolicyVersion, title, summary, seo { title,
description }, slug, urlPath, authors [{ name, slug, position }],
articleType, riskFlags, embargoAt, publishedAt, media: [...], taxonomy:
{...}, section, layout { sectionKey, sectionVersion, navigationDigest } }` —
  the ONLY shape the portal consumes.
- `SectionFeedDto { sectionKey, title, version, mode, articles[] }` —
  approval-state-first feed assembly (manual picks / taxonomy matches per
  desk queue mode, hybrid default; withdrawn, tampered, unbound, and
  cross-section rows excluded with redacted incidents for stored tamper).
- Canonical payload builder lives in `@ibb/domain` (pure, unit-tested,
  version-stamped `public-payload/2`; strict `parseCanonicalPublicPayload`
  shared by service and portal-safe consumers); the CMS preview, the
  publisher, and the E2E suite consume the same builder — no drift.
- Studio/CMS DTOs keep Batch-2 shapes; M07 adds classification/preview/
  curation DTOs with `If-Match` versioning and `Idempotency-Key` on
  publish/schedule/activate/purge paths (existing envelope rules).

## 10. Lane scopes (disjoint writes; orchestrator integrates shared files)

- A — projection + eligibility + gate wiring (015 DDL usage, M07 entry +
  payload gates, publish-cascade wiring, worker_publisher paths).
- B — shell + section registry (015 registry rows, typed sections UI in CMS
  - portal render; antislop DURING).
- C — curation + navigation (016 DDL usage, curation UI, nav writes,
  redirect one-hop enforcement).
- D — protected preview + approval UX (018 preview grants, no-store preview
  routes, submit/review UX, SEC-11 invalidation).
- E — breaking/rollback/cache (018 journal, expiry enforcement, atomic
  publish, purge + reconciliation, lease concurrency).
- F — safe media delivery (variant gateway routes, header policy, R2 stubs).
- G — continuous independent review + E2E (SEC-05/11/16/17 probes, judol
  fixtures per CONTENT_INTEGRITY, real-browser E2E, final report).
- Orchestrator-owned (lanes read-only, DB hold): `packages/auth/src/service.ts`
  (publish entry + v3 wiring), approval/publish guards + wiring,
  workflow-publish/schedules, migration-chain registration, route
  pass-through. Lanes never edit these; orchestrator reconciles.

## 11. Verification (gate)

- `test:m07` (new): payload builder unit + canonical vectors (v2 bindings,
  parser accept/reject matrix); v3-only entry matrix (v1/v2 rejected,
  tampered payload rejected, legacy-needs-new-v3 path);
  serve-integrity negatives (jsonb-tamper no-effect, canonical-tamper 404 +
  redacted incident, missing/shape/binding fail-closed, article-level media
  eligibility, portal_reader private-denial, manual/automatic/hybrid feeds,
  withdrawal containment, rollback eligibility); binding/invalidation
  (no-silent-alteration, stale-claim rejection, re-publish recovery);
  projection isolation probes (portal denied private/ops); concurrency
  (lease exactly-once, freeze-vs-publish, stale-unfreeze); breaking/rollback/
  purge; anti-judol fixtures (unicode, hidden anchors, injected metadata,
  unsafe redirect/advertiser, post-publish tamper, legitimate report).
- Regression: `test:m04` + `test:m05` + `test:m06` + `test:database` stay
  green (M04/Batch-2 paths untouched); real-browser E2E incl. M07 flows and
  the populated portal homepage journey (publish → portal visible →
  withdraw → absent → republish → purge → media unavailable, all `no-store`).
- `format:check`, `lint` (0 errors), `typecheck`, boundaries, builds,
  audit, gitleaks, semgrep; new `batch-07-publication.yml` hosted CI;
  exact-SHA green; PR draft + unmerged until acceptance.
