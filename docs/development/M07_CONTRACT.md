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
- Forward-only migrations 015–018 (below). Never rewrite 001–014. Only the
  orchestrator integrates shared migration registration and shared
  article-service changes. Advisory locks continue the sequence
  (015→72819415, 016→72819416, 017→72819417, 018→72819418).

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

## 4. SEC-16 payload integrity (Amendment 3)

- The canonical public payload is built by a single pure builder
  (`@ibb/domain`,unit-tested): exact served fields — title, summary, content
  blocks, resolved media refs (asset/version/variant/checksum only; never
  storage keys), taxonomy slugs, embargo, section binding. Transport metadata
  (`publishedAt`) is OUTSIDE the digest so schedule-claim and republish
  re-verification are byte-identical. Keys are code-unit ordered and the
  bytes NFC-normalized (locale-independent). `payload_digest =
  sha256(canonicalPublicPayloadJson(payload))`, stored at publish and
  independently re-verified at (a) schedule claim, (b) publish execute,
  (c) projection write, (d) serve time (canonical column re-hash) — each
  recomputed from LIVE rows, never trusted from input. Independent of
  `sealed_digest` (different input, different purpose).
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

## 5. Projection isolation (Amendment 2)

- `portal_reader` has ZERO access to `private_core` and `ops` (no USAGE,
  no SELECT, no EXECUTE) — enforced by grants + `tests/database-privileges`
  probes covering 015–018 relations and the new guard functions (Lane G
  acceptance item; the M07 test command runs green before it). Reads come
  EXCLUSIVELY from approved `public_read` relations (§2).
- Portal app still imports neither `@ibb/auth` nor `@ibb/db` (boundary
  test). Public reads never touch S3 buckets directly; media bytes flow
  only through the variant gateway (§6).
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
  wiring stays behind explicit stubs, never live paths. CDN delivery is out
  of scope: no purge/invalidation hook exists yet, so a CDN MUST NOT sit in
  front of the gateway before a purge path lands (accepted residual risk,
  pre-launch blocker).

## 7. Privileges (least privilege, 015–018)

- `portal_reader`: `USAGE public_read` + `SELECT` on the three §2 relations
  only. Denied everything else (existing denies stand).
- `cms_runtime`: scoped writes on curation/navigation/preview-grant tables
  + projection writes ONLY through the publish command interface (direct
  writes are guarded by the §2 trigger, never bypass it);
  `REVOKE DELETE,TRUNCATE` on curation/navigation/preview/breaking tables;
  no new reads on private media jobs/intents.
- `worker_publisher`: SELECT curation/schedule/projection rows + narrow
  projection INSERT/UPDATE (no DELETE) inside the publish transaction;
  no user/grant/secret writes, no media writes.
- `PUBLIC`: `REVOKE ALL` on every new table/function. New validator/guard
  functions: `REVOKE ALL FROM PUBLIC`, explicit EXECUTE only.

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
  payloadDigest, payloadPolicyVersion, title, summary, articleType,
  riskFlags, embargoAt, publishedAt, media: [...], taxonomy: {...},
  section }` — the ONLY shape the portal consumes.
- Canonical payload builder lives in `@ibb/domain` (pure, unit-tested,
  version-stamped `public-payload/1`); the CMS preview, the publisher, and
  the E2E suite consume the same builder — no drift.
- Studio/CMS DTOs keep Batch-2 shapes; M07 adds classification/preview/
  curation DTOs with `If-Match` versioning and `Idempotency-Key` on
  publish/schedule/activate/purge paths (existing envelope rules).

## 10. Lane scopes (disjoint writes; orchestrator integrates shared files)

- A — projection + eligibility + gate wiring (015 DDL usage, M07 entry +
  payload gates, publish-cascade wiring, worker_publisher paths).
- B — shell + section registry (015 registry rows, typed sections UI in CMS
  + portal render; antislop DURING).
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

- `test:m07` (new): payload builder unit + canonical vectors; v3-only entry
  matrix (v1/v2 rejected, tampered payload rejected, legacy-needs-new-v3
  path); projection isolation probes (portal denied private/ops); concurrency
  (lease exactly-once, freeze-vs-publish, stale-unfreeze); breaking/rollback/
  purge; anti-judol fixtures (unicode, hidden anchors, injected metadata,
  unsafe redirect/advertiser, post-publish tamper, legitimate report).
- Regression: `test:m04` + `test:m05` + `test:m06` + `test:database` stay
  green (M04/Batch-2 paths untouched); real-browser E2E incl. M07 flows.
- `format:check`, `lint` (0 errors), `typecheck`, boundaries, builds,
  audit, gitleaks, semgrep; new `batch-07-publication.yml` hosted CI;
  exact-SHA green; PR draft + unmerged until acceptance.
