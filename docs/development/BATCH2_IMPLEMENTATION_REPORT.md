# Batch 2 implementation report — M05 Media + M06 Taxonomy

Branch: `feature/batch-02-content-ecosystem`. Base: `349401e` (M04 PR #12 merged).
Gate contract: `docs/development/BATCH2_CONTRACT.md` (rounds 1–3).
M04 closeout: `docs/decisions/M04_CLOSEOUT.md`; authorization: `BATCH2_AUTHORIZATION.md`.

## Batch 2-00 shared contract decisions

- Migrations centrally allocated: **011** media (Lane A), **012** terms +
  **013** classification junctions (Lane D), **014** v3 seal extension
  (Lane F). Advisory locks 72819411–14. 001–010 never rewritten.
- **v3 seal** (explicit versioned binding, no reinterpretation):
  `sha256({v:3, contentHash, authors[ordered], contributors[sorted],
  schemaVersion, media[{asset,version,variant,checksum,license,credit,alt}],
  taxonomy[{kind,term,version,slug}]})`. Manifests stored beside the
  digest; verification compares live rows field-for-field. Renames,
  rights edits, re-versioning invalidate the binding → new revision.
- **Approval-guard v3** path; **gates** (`createMediaGate` /
  `createTaxonomyGate`) wired into manual + scheduled publish AND
  approval recording (v1/v2 defer to M04). Terminal M07 block unchanged.
- **Lock order** extended through media/taxonomy tables; freeze-vs-publish
  and lease double-claim ordering explicit.
- **Privileges**: cms_runtime scoped writes; worker_media bounded job/media
  writes; worker_publisher revalidation reads incl. users/role_grants;
  portal_reader gains nothing. Audit append-only + redacted.

## M05 disposition — MEDIA MANAGEMENT READY FOR INDEPENDENT ACCEPTANCE

- MED-01: signed intents (unpredictable keys, expiry, quotas/rate limits
  under advisory locks, idempotent finalize, durable jobs), S3-compatible
  adapter over S3Mock (quarantine/originals/variants), cleanup never
  touches referenced media, no public URLs, no user-supplied remotes.
  S3Mock-vs-R2 gaps documented; no live R2.
- MED-02: worker_media claimed leases (expired reclaim, SKIP LOCKED,
  bounded retry), magic-byte allowlist (jpeg/png/webp; SVG etc. rejected),
  Sharp 0.35.6 (Apache-2.0, validated: age/advisories/libc/limits) isolated
  in apps/worker (never bundled into CMS), EXIF/GPS stripped, checksums
  from processed bytes, immutable variants, scanner-down fail-closed.
- MED-03: typed plain-text metadata, rights-completeness gate, versioned
  assets (metadata edits bump version → re-binding required), no URL fetch.
- MED-04: immutable variants (write-once checksum), revision_media bound to
  exact variant + checksum, pre-seal replaceable / post-seal frozen,
  no destructive delete (archive ≠ delete), authorized private preview
  (no-store, sniff-safe, attachment, revocation on archive/withdrawal).
- MED-05: service-backed library (grid/search/filters/upload/progress/
  quarantine states/authorized preview/metadata/attribution copy/archive
  with dependency feedback) + props-only studio MediaPicker; ID/EN UI.

## M06 disposition — TAXONOMY READY FOR INDEPENDENT ACCEPTANCE

- TAX-01: categories/regions with validated slugs (case-insensitive unique),
  depth bounds, no self-parent, transactional moves, Bangli/Kintamani/Susut/
  Tembuku synthetic fixtures (official dataset still required pre-prod).
- TAX-02: normalized tags/aliases (case-insensitive), suggestions + Admin
  moderation, duplicate detection, no AI tagging, no open UGC.
- TAX-03: merges with impact preview + exact source/target/version binding,
  proposer≠decider CHECK + step-up, internal-only redirects (depth-1,
  no cycles), archive (no destructive referenced delete), historical
  display rules.
- TAX-04: exactly 1 primary category, ≤3 secondary, primary region when
  required, ≤10 tags, no duplicates/unknown refs; pre-seal replaceable,
  post-seal frozen; changes invalidate approvals.
- Taxonomy UI: trees, search, forms, validated moves, merge preview,
  aliases, archive + TaxonomyPicker; Bahasa Indonesia; honest states.

## Studio + M04 eligibility integration

- `revision.references` (media + classification) validated (Zod +
  live-row checks + ownership/scope) and inserted atomically pre-seal;
  v3 seal binds them; read paths verify v3; no-op detection covers
  reference-only changes (incl. snapshot drift); approval + publish +
  scheduled-execution gates enforce eligibility with redacted
  `publication.gate.blocked` audit + `integrity.gate` outbox evidence.
- Studio editor: typed refs, pickers wired, completeness blockers,
  atomic save, structured diff, no private URLs in browser storage.
- SEC-16 payload drift (M04 residual) is unchanged in kind and still
  tracked for M07/M12; media/taxonomy bindings create no new untracked
  gap (manifest-vs-live verification + gate evidence, Lane G probed).

## Verification (consolidated, settled tree)

- `pnpm test:m04` (16 suites incl. WF-07 + E2E-journeys): all green on
  fresh disposable PG + S3Mock.
- m03 service/scope/api, m01 (auth-rbac/security-audit), privileges,
  unit suites, lint (0 errors), typecheck, builds, demo/header/artifact/
  isolation, audit-high, semgrep 0 findings, gitleaks 0 findings.
- Browser E2E (Playwright Chromium, desktop + mobile): full journey
  upload→process→ready→attach→classify→save(v3)→preview→submit→approve→
  schedule/publish-blocked, owner read-only, denials, invalid/unsafe
  inputs, keyboard paths, M07-blocked negative. Evidence under
  `docs/development/evidence/m05m06/`.
- Independent review (Lane G, continuous): contract gaps → fixed;
  P0/P1 findings → fixed in-cycle and re-probed; final matrix all PASS.

## Remaining limitations

- SEC-16 payload-only drift not detected (by design; M07/M12).
- Official administrative region dataset + verification report still
  required before production import.
- R2 production contract (IAM/bucket/signing/CORS/retention/backup)
  unverified — S3Mock only.
- Sharp native behavior beyond the validated matrix is untested.
- Physical-device and screen-reader verification remain documented
  residual QA (honest limitation).

## Rollback

Revert branch commits before any merge; 001–010 untouched; 011–014 exist
only on this branch. No production data involved.
