# Lane G report — Batch 2 independent review, probes and browser QA

Date: 2026-12-12. Final confirmation window. Tree: `ffbc4ef` plus Lane F's 014
selector-grant and v3 approval-trigger overrides (working tree). Exclusive DB +
browser. Lane G did not commit. No M07 activation, no paid services, no real
data.

## Final verdict

| Area                                   | Verdict  | Evidence                                                                                                                                             |
| -------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| v3 seal save (desktop + mobile)        | **PASS** | Targeted `--grep studio`: 4/4 passed; saved revision `v3` with media/category/region/tag manifests                                                   |
| Reference-only change / no-op handling | **PASS** | Unchecked one tag with unchanged content; new revision number; no silent no-op                                                                       |
| v3 approval recording                  | **PASS** | Approval `201`, stage `standard`, `recordedStages=["standard"]`, `approvalComplete=true`                                                             |
| Gate-block evidence after approval     | **PASS** | Asset moved out of `ready`; publish `409 MEDIA_BLOCKED` (`MEDIA_NOT_READY`); test asserts `publication.gate.blocked` audit + `integrity.gate` outbox |
| Full browser matrix                    | **PASS** | 23 passed, 1 skipped (desktop-only keyboard test), 0 failed; process exit 0                                                                          |
| SEC matrices                           | **PASS** | `m05m06-e-sec.test.ts`: 12/12, exit 0                                                                                                                |
| Concurrency + evidence                 | **PASS** | `m05m06-e-concurrency.test.ts`: 5/5, exit 0                                                                                                          |
| M04 SEC-16 rerun                       | **PASS** | `m04-e-concurrency-sec16.test.ts`: 9/9, exit 0                                                                                                       |
| Lint                                   | **PASS** | ESLint exit 0                                                                                                                                        |

## Exact commands

- `E2E_SKIP_BUILD=1 node scripts/run-m05m06-e2e.mjs --grep "studio"` →
  **4 passed** (desktop + mobile; both the API seam and the wired picker flows).
- `E2E_SKIP_BUILD=1 node scripts/run-m05m06-e2e.mjs` → **23 passed, 1 skipped,
  0 failed**, exit 0.
- `node scripts/with-local-env.mjs m01-test node --conditions=react-server node_modules/vitest/vitest.mjs run tests/m05m06-e-sec.test.ts` → 12/12, exit 0.
- Same runner for `tests/m05m06-e-concurrency.test.ts` → 5/5, exit 0; and
  `tests/m04-e-concurrency-sec16.test.ts` → 9/9, exit 0.
- `pnpm exec eslint tests/m05m06-e2e tests/m05m06-e-support.ts tests/m05m06-e-sec.test.ts tests/m05m06-e-concurrency.test.ts scripts/run-m05m06-e2e.mjs` → exit 0.

## Coverage confirmed in the final browser run

- Staff upload → worker ready → attach/classify via pickers → save v3 →
  reference-only edit creates a new revision → preview → submit.
- Admin approval records against the sealed v3 digest; publish is blocked when
  live eligibility drifts, with audit/outbox evidence.
- Owner read-only and cross-staff denials; rejected upload; unsafe upload 422;
  keyboard upload dialog; admin review/merge surfaces; M07 public endpoints 404.
- Desktop 1920×1080 and mobile 390×844 Chromium.

## Residual (non-blocking)

- Mobile keyboard path is intentionally skipped; the desktop keyboard upload
  path passes.
- M07 is verified as unavailable (404), not as an activated portal.

No remaining blocker or owning-lane fix identified for the tested matrix.
M12 is not claimed.
