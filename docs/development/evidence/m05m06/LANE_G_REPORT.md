# Lane G report — Batch 2 independent review, probes and browser QA

Date: 2026-12-12. Base contract: `022c537` plus uncommitted orchestrator/lane
work. Window: exclusive DB + browser, one suite per process. No M07 activation,
no paid services, no real data. No commits made.

## Commands and outcomes

| Area                                 | Command                                                                                                                                                | Result                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| Harness lint                         | `pnpm exec eslint tests/m05m06-e2e tests/m05m06-e-support.ts tests/m05m06-e-sec.test.ts tests/m05m06-e-concurrency.test.ts scripts/run-m05m06-e2e.mjs` | exit 0, no findings            |
| SEC-03/05/08/09/10/11/12/17 matrices | `node scripts/with-local-env.mjs m01-test node --conditions=react-server node_modules/vitest/vitest.mjs run tests/m05m06-e-sec.test.ts`                | 12/12 passed (exit 0)          |
| SEC-06/07/16 concurrency             | `node scripts/with-local-env.mjs m01-test node --conditions=react-server node_modules/vitest/vitest.mjs run tests/m05m06-e-concurrency.test.ts`        | 5/5 passed (exit 0)            |
| M04 SEC-16 rerun                     | `node scripts/with-local-env.mjs m01-test node --conditions=react-server node_modules/vitest/vitest.mjs run tests/m04-e-concurrency-sec16.test.ts`     | 9/9 passed (exit 0)            |
| Browser E2E                          | `E2E_SKIP_BUILD=1 node scripts/run-m05m06-e2e.mjs` (packages/worker built on the preceding run)                                                        | 19 passed, 4 failed, 1 skipped |

Artifacts: `docs/development/evidence/m05m06/playwright-artifacts/` and
`playwright-report/` (generated, git-ignored), `docs/development/evidence/m05m06/PLAYWRIGHT_DEPENDENCY.md`.

## PASS

- **SEC-08/10:** SVG/oversize/unsafe declaration rejection; substituted-byte
  finalize rejection with no asset; infected upload never ready; portal_reader
  denied private media/taxonomy/classification; cms_runtime cannot mint ready
  assets or worker variants; worker_media denied approvals; worker_publisher
  read-only on eligibility objects.
- **SEC-09:** private/loopback metadata URL now rejected (422); SEC-09 no-fetch
  probe performs zero `fetch` calls; preview is variant-backed with
  `private, no-store`, `nosniff`, `Content-Disposition: attachment`.
- **SEC-03/11:** cross-staff asset/read/preview denial; owner read-only preview;
  archive revokes preview (410).
- **SEC-12:** alias prefix collision, redirect chain/cycle, and concurrent
  category-cycle rejection all pass.
- **SEC-06:** proposer≠approver merge, audit evidence, stale proposal rejection.
- **SEC-07:** lease double-claim processes exactly once; M04 freeze/schedule
  SEC-16 probes remain green.
- **SEC-16 evidence writer:** `recordGateBlockedIncident` writes redacted
  `publication.gate.blocked` audit plus `integrity.gate` outbox payload
  (`code`, `kind`, `blockers`), verified against real DB.
- **Browser:** sessions; owner read-only/denial; staff upload → worker ready →
  authorized preview with scope denial; rejected upload; cross-staff draft
  non-disclosure; unsafe upload 422; keyboard upload dialog; admin review/merge
  surfaces; M07 public endpoints remain 404.
- **Spec:** studio page now passes both pickers; editor posts
  `{references:{media,taxonomy}}`; media/taxonomy pickers select from live rows.

## FAIL — v3 seal write privilege (owning lane: F / 014)

Both v3 studio flows fail with HTTP 500 `INTERNAL_ERROR` on save. PostgreSQL log
(`.e2e/postgres.log`) shows:

```
ERROR: permission denied for table article_revisions
STATEMENT: update "private_core"."article_revisions" set "integrity_version" = $1,
  "sealed_at" = now(), "sealed_digest" = $2, "attribution_manifest" = $3,
  "media_manifest" = $4, "taxonomy_manifest" = $5 ...
```

Root cause: `005-m04-seal-and-ancestry.sql:331-336` grants `cms_runtime` UPDATE
only on `integrity_version, sealed_at, sealed_digest, attribution_manifest`.
`014-m06-seal-extension.sql:24-26` adds `media_manifest` / `taxonomy_manifest`
but never grants UPDATE on those columns. v3 sealing is therefore impossible
through the service identity.

Failed browser cases (desktop + mobile): `staff creates, seals references and
submits a draft through the studio API`; `staff attaches and classifies through
the wired studio pickers, saves, previews and submits`. Because save never
completes, approval, schedule/publish-blocked, and the v3 gate-mismatch evidence
path could not be exercised end-to-end in the browser.

## Findings / residual

1. **P0 — 014 field grants:** add `GRANT UPDATE (media_manifest,
taxonomy_manifest) ON private_core.article_revisions TO cms_runtime` (and
   verify the seal trigger still bounds it). Owning lane: F/014.
2. **Reference-only save no-op:** `service.ts` no-op detection compares content
   - authors only; reference-only changes are silently discarded (`saveRevision`
     sameContent branch). Needs an owning-lane fix before "class-only change → new
     revision" is true through the UI.
3. **Not exercised (blocked by #1):** admin approval → schedule/publish-blocked;
   v3 manifest mismatch via real publication. Gate evidence writer and M04
   SEC-16 are verified independently.
4. **Desktop keyboard test** intentionally skipped on mobile project; keyboard
   upload-dialog path passes on desktop.

M12 is not claimed.
