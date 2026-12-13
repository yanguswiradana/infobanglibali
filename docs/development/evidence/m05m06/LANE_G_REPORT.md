# Lane G report — Batch 2 independent review, probes and browser QA

Date: 2026-12-12. Final verification at pushed HEAD `b8d5c41` (tree clean except
ignored `.serena/` before the run). Exclusive DB + browser. Lane G made no
commit. No M07 activation, no paid services, no real data.

## Final verdict: PASS

| Item                              | Verdict  | Evidence                                                                                                             |
| --------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| SEC matrices                      | **PASS** | `tests/m05m06-e-sec.test.ts`: **12/12 passed**, exit 0                                                               |
| Concurrency + gate evidence       | **PASS** | `tests/m05m06-e-concurrency.test.ts`: **5/5 passed**, exit 0                                                         |
| M04 SEC-16 rerun                  | **PASS** | `tests/m04-e-concurrency-sec16.test.ts`: **9/9 passed**, exit 0                                                      |
| Full browser matrix               | **PASS** | **23 passed, 1 skipped, 0 failed**; verified process exit 0                                                          |
| v3 studio save (desktop + mobile) | **PASS** | saved revision `v3`; media 1, categories 1, tags 1; region selected                                                  |
| Reference-only no-op handling     | **PASS** | tag unchecked with unchanged content → new revision number                                                           |
| v3 approval recording             | **PASS** | `201`, stage `standard`, `recordedStages=["standard"]`, `approvalComplete=true`                                      |
| Post-approval gate block          | **PASS** | publish `409 MEDIA_BLOCKED` (`MEDIA_NOT_READY`); audit `publication.gate.blocked` + outbox `integrity.gate` asserted |
| Lint                              | **PASS** | ESLint exit 0                                                                                                        |

## Exact commands

- `node scripts/with-local-env.mjs m01-test node --conditions=react-server node_modules/vitest/vitest.mjs run tests/m05m06-e-sec.test.ts` → 12/12, exit 0.
- Same runner for `tests/m05m06-e-concurrency.test.ts` → 5/5, exit 0.
- Same runner for `tests/m04-e-concurrency-sec16.test.ts` → 9/9, exit 0.
- `node scripts/run-m05m06-e2e.mjs` (packages + worker built from final tree) → 23 passed / 1 skipped / 0 failed; re-verified exit 0 with `cmd /v:on` (`EXIT:0`).
- `pnpm exec eslint tests/m05m06-e2e tests/m05m06-e-support.ts tests/m05m06-e-sec.test.ts tests/m05m06-e-concurrency.test.ts scripts/run-m05m06-e2e.mjs` → exit 0.

## Prior findings re-confirmed fixed

1. **SEC-17 keyword blocklist:** no `GAMBLING`/`TERM_TEXT_REJECTED` in taxonomy
   validation (`rg` exit 1); “Judi Online” tag passes the SEC matrix.
2. **SEC-09 loopback/private rejection:** private/loopback/link-local checks
   present (`packages/domain/src/articles.ts:104-140`); metadata test returns
   422 and no server fetch.
3. **Gate audit/outbox evidence:** `workflow-publish.ts:448,465`; concurrency
   test asserts DB rows and browser flow asserts the real publish block.
4. **No-op reference handling:** `service.ts` `referencesUnchanged`; browser flow
   proves a reference-only edit creates a new revision.

## Coverage

Desktop 1920×1080 and mobile 390×844 Chromium: sessions; owner read-only/denial;
staff upload → worker ready → picker attach/classify → v3 save → reference-only
revision → preview → submit; admin approval on v3; publish blocked on live
eligibility drift with audit/outbox; cross-staff denial; infected/rejected and
unsafe uploads; keyboard upload dialog; admin review/merge surfaces; M07 public
endpoints 404.

## Residual (non-blocking)

- Mobile keyboard test intentionally skipped; desktop keyboard path passes.
- M07 is verified unavailable (404), not activated.

No remaining blocker or owning-lane fix for the tested matrix. M12 not claimed.
