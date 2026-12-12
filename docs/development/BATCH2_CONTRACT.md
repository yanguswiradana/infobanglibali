# Batch 2-00 shared contract — normative for all lanes

Base: `349401e`. Source: Batch 2 kickoff §3–§4 + M05/M06 digests.
001–010 accepted, never rewritten. Only the orchestrator integrates shared
migration registration and shared article-service changes.

## 1. Migrations (forward-only, centrally allocated, one owner each)

- **011 (Lane A)**: `media_assets` (id, owner_user_id, desk_scope_key,
  kind, state `pending|quarantined|scanning|processing|ready|rejected|
failed|archived`, checksum, byte_size, mime_guessed, width/height NULL,
  license, credit, alt_text, caption, source_note, retention, version int
  default 1, created/updated), `media_upload_intents` (id, key UNIQUE,
  expected_bytes, expected_format, expected_checksum, owner_user_id,
  desk_scope_key, expires_at, state `open|finalized|expired|cancelled`,
  created), `media_processing_jobs` (id, asset_id FK, state, lease_owner
  NULL, lease_expires_at NULL, attempt_count default 0, last_error NULL,
  idempotency_key UNIQUE, created/updated; named to avoid the M00
  `ops.media_jobs` table, which is never altered; expired `processing`
  leases are reclaimable by claim queries), `worker_media` role
  creation (only if absent — verify first; fail loudly if the deployer
  lacks CREATEROLE instead of creating passwordless LOGIN roles)
  - scoped grants (intents/jobs/assets per tables above, including
    `worker_publisher` SELECT on `media_assets`, `media_variants` and
    `revision_media` for eligibility revalidation; no
    account/approval/publication rights).
    Lane A adds catalog/grant both-sign evidence for all 011 objects in its
    own suites (M00 SEC-10 test file stays untouched).
    Private preview route: `no-store`, sniff-safe content-type,
    `Content-Disposition: attachment` for originals, opaque asset IDs,
    cross-staff/desk denial, revoked after archive/withdrawal; private URLs
    never stored in browser storage. Media text fields (credit/alt/caption/
    source_note) are plain-text (reject markup/unsafe URLs; no keyword
    blocklists per SEC-17 — markup/URL safety only); source URLs are never
    fetched.
- **012 (Lane D)**: `categories` (id, parent_id FK NULL, slug UNIQUE
  normalized (case-insensitive unique index), name, state
  `active|archived`, version int default 1),
  `regions` (id, parent_id FK NULL, admin_code UNIQUE, slug UNIQUE, name,
  state, version), `tags` (id, slug UNIQUE normalized, name, state,
  version), `tag_aliases` (namespace, alias UNIQUE per namespace
  case-insensitive,
  tag_id FK; alias-namespace cycles rejected — an alias may not equal or
  prefix-resolve to another alias in the same namespace),
  `redirects` (namespace, old_path UNIQUE, target_kind, target_id, status;
  safe by construction — internal IDs only, never URLs; chains resolved
  to depth 1 at write time, no cycles), CHECKs: no self-parent; hierarchy
  depth ≤ 4 (categories ≤ 2 levels + root); cycle rejection is
  service-enforced under row locks for categories AND regions AND tags
  (DB trigger where expressible, else service + tests). Term text fields
  (names/slugs/aliases) are plain-text (reject markup/unsafe URLs;
  no keyword blocklists per SEC-17); metadata URLs are never fetched.
- **013 (Lane D)**: `revision_categories` (revision_id, category_id,
  is_primary; PK(revision, category); partial UNIQUE(revision) WHERE
  is_primary), `revision_regions` (same shape),
  Lane D adds catalog/grant both-sign evidence for all 012/013 objects in
  its own suite (M00 SEC-10 file untouched). Classification memberships
  are replaceable while their revision is unsealed (service + trigger
  allow DELETE/INSERT pre-seal) and frozen at seal; 011
  `revision_media` follows the same rule (Lane A aligns).
  `revision_tags` (revision_id, tag_id PK; max-10 enforced by service +
  trigger count check), FKs RESTRICT on referenced terms (no destructive
  referenced delete; archive instead).
- **014 (Lane F)**: v3 seal columns on `article_revisions`:
  `media_manifest JSONB NULL`, `taxonomy_manifest JSONB NULL`
  (+ shape checks); default `integrity_version` stays `v2` (new eligible
  revisions seal as `v3`; service-owned); seal trigger compares v3
  manifests vs live rows on seal; attribution/lineage triggers unchanged.
  014 ALSO owns DB enforcement that sealed revisions accept no new
  memberships: triggers on `revision_media` + `revision_categories` /
  `revision_regions` / `revision_tags` consulting
  `article_revisions.sealed_at` (014 may add triggers to other lanes'
  tables — declared dependency). Lane F adds catalog/grant both-sign
  evidence for 014 objects in its own suite.
- Loaders follow the `m04-*` pattern (advisory locks 72819411–14,
  same-txn verify-then-DDL where integrity-relevant). Each lane adds its
  loader + drizzle schema + `server.ts` export (append-only lines).
  Test apply order: 001→014.

## 2. v3 seal (decision: explicit versioned binding, no reinterpretation)

`sealedDigestV3 = sha256(stableStringify({v:3, contentHash,
authors:[ordered], contributors:[sorted], schemaVersion,
media:[{asset, version, variant, checksum, license, credit, alt}],
taxonomy:[{kind, term, version, slug}]}))`.
Manifests embed approval-relevant snapshots (IDs + human-readable fields);
verification compares live rows field-for-field: media row (asset version,
variant checksum, license/credit/alt), terms (existence + version + slug).
Any approval-relevant change (rename, rights edit, re-version) invalidates
the binding → new revision required; historical rows keep v1/v2 paths.
Media/taxonomy memberships are created BEFORE the one-way seal in the same
creation txn; seal verifies manifest == live rows (like F2).
Lane F delivers `packages/auth/src/seal-v3.ts` (pure builders/verifiers +
`SealV3Deps` interface); ORCHESTRATOR wires it into
`createArticle`/`saveRevision` + read paths. `service.ts`,
`approval-guard.ts`, `workflow-*.ts` are FROZEN for lanes.

## 3. Eligibility gates (PublicationGate shape, M07 stays blocked)

Lane F delivers `packages/auth/src/publication-gates.ts`:
`mediaGate`/`taxonomyGate` apply to v3 revisions (legacy v1/v2 keep their
M04 paths — gates must not fail closed on non-v3 seals):
`mediaGate` (asset exists + ready + rights complete + variant immutable +
variant `state === 'ready'` (never a caller-supplied flag) +
checksum match + refs bound) and `taxonomyGate` (classification complete:
exactly 1 primary category, ≤3 secondary, primary region when required,
≤10 tags; terms exist + eligible lifecycle; binding valid).
ORCHESTRATOR swaps them into the publish AND schedule-execution cascade
(revalidation at execution covers post-approval drift, not just publish);
the terminal M07 public-activation block stays (synthetic projection only,
portal never reads it). No prod-bypass flags; synthetic adapters test-only.
`taxonomy.merge`/`merge.publish` additionally require proposer≠approver
plus step-up authentication (Lane D implements + tests).

## 4. Service modules (disjoint new files)

- A: `packages/auth/src/media-assets.ts` (intent/finalize/metadata/archive/
  attach validation) + `packages/storage-s3/` NEW package (S3-compatible
  abstraction over S3Mock; buckets quarantine/originals/variants;
  unpredictable keys; no public URLs for quarantine/originals; document
  S3Mock-vs-R2 verification gaps).
- B: `packages/auth/src/media-worker.ts` (claim/process lifecycle,
  lease/retry, scanner interface, Sharp pipeline) + `apps/worker/src/
media-worker.ts` job wiring (Lane B owns both worker files).
  Sharp 0.35.6 must be validated first (Apache-2.0, Node≥20.9, release
  age ≥7d, no advisories, libc/arch/format/limit behavior, worker
  isolation); lockfile 0.35.5-transitive is NOT approval. SVG rejected;
  launch allowlist per PRD; GPS/EXIF stripped; checksums from processed
  bytes; scanner-down/test-scanner fail closed.
- D: `packages/auth/src/taxonomy.ts` (terms CRUD, hierarchy moves under
  locks, aliases, suggestions, merge with impact preview + exact
  source/target/version binding, archive, classification set/get with
  count/primary enforcement). Merge/merge.publish are CONDITIONAL Admin
  ops (explicit authorization + scope + version binding; Owner cannot).
- F: `packages/auth/src/seal-v3.ts` + `publication-gates.ts` (interfaces
  stable for orchestrator wiring) + studio editor integration
  (typed media refs + classification in Tiptap flow, atomic save,
  diff inclusion, no private URLs in browser storage).

## 5. Lock ordering (extends M04)

articles → article_revisions → revision_workflow → assignments → reviews →
approvals → media_assets → media_variants → revision_media → categories →
regions → tags → revision_categories → revision_regions → revision_tags →
publication_schedules (freeze-vs-attach and lease double-claim serialize
here: schedule-claim before freeze check, row locks in this order) →
publication_events/corrections/withdrawals →
emergency_controls → outbox → audit. Row locks in this order.

## 6. Routes (disjoint paths; same envelopes/guards as M04)

- A: `api/v1/media/uploads*`, `api/v1/media/[id]*` (+ finalize, archive,
  authorized private preview).
- D: `api/v1/taxonomy/**` (terms, suggestions, merge proposals, merge,
  aliases, archive). Discover exact API_CONTRACT paths first; do not invent.
- Idempotency-Key on upload finalize; If-Match on mutations; bounded
  quotas/rates on intents.

## 7. UI (designers; disjoint screens)

- C (media): library grid/list + search/filters + upload dialog + progress
  - quarantine/processing states + preview (authorized) + metadata/rights
    edit + archive feedback + studio media picker component (`MediaPicker`,
    props-only, no service imports).
- E (taxonomy): category/region trees + tag list + suggestions + forms +
  moves + merge preview + aliases + archive + studio classification picker
  (`TaxonomyPicker`, props-only).
- F consumes both pickers in the studio editor; no fixture data; Bahasa
  Indonesia; real empty/loading/denied/unavailable states.

## 8. Privileges (least-privilege, tested both signs)

cms_runtime: scoped media/taxonomy domain writes per lane grants (never
broad). worker_media: bounded job claim + processing writes + private
bucket access ONLY; no account/approval/publication rights.
worker_publisher: unchanged + revalidation reads of media/taxonomy
eligibility (no media writes). portal_reader: NOTHING new (no private
media, no draft memberships, no quarantine). Audit append-only, redacted
(no signed URLs/bytes/credentials).

## 9. Tests (disjoint files, real PG + S3Mock, sequential DB suites)

- A: `tests/m05-media-intent.test.ts`, `tests/m05-media-refs.test.ts`
- B: `tests/m05-media-worker.test.ts` (lifecycle, leases, malicious/
  malformed/SVG/polyglot, limits, GPS strip, substitution race,
  scanner-down fail-closed)
- D: `tests/m06-taxonomy.test.ts` (identity, cycles, moves, aliases,
  redirects, merges, classification counts, concurrency)
- E: UI tests only (no DB suites)
- F: `tests/m05m06-seal.test.ts` (v3 binding, late-insert denial,
  manifest mismatch, legacy v1/v2 preserved, attribution/class-only
  changes → new revision, stale approval after edit)
- G: `tests/m05m06-e-*.test.ts` (SEC-08/09/12 matrices, concurrency incl.
  freeze-vs-attach + lease double-claim, schedule-execution drift after
  approval, M04 SEC-16 projection probes re-run + v3 mismatch emitting the
  same redacted audit/outbox evidence, M07 blocker, isolation) + real
  browser E2E: staff upload→process→attach→classify→save→preview→submit;
  admin media/taxonomy/merge/approval incl. stale conflict; owner
  read-only + denials; cross-staff denial; rejected upload; invalid
  classification; public activation blocked; desktop 1920 + mobile 390
  viewports; keyboard-only paths; artifacts retained under
  docs/development/evidence/m05m06/; no demo-app dependency.
- M01–M04 suites stay green (full-chain beforeAll where the code under
  test assumes newer schema/grants).

## 10. Hard boundaries

No M07 (no projection/public derivatives/layouts/nav/cache); no prod R2;
no paid services; no real data; portal/worker/CMS separation kept;
D024 intact; demo isolation green. Bangli fixtures synthetic-labeled;
official admin dataset requires separate verification before prod import.
